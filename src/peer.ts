/**
 * peer.ts — how shard processes hand URLs to each other.
 *
 * Each shard owns the domains the hash ring assigns to it. When a shard
 * discovers a link to a domain it doesn't own, it doesn't crawl it, it
 * HANDS IT OFF to the owner. The owner then runs it through its own
 * scope/budget/dedup/robots checks like any locally found link.
 *
 * The elegant consequence: because every domain has exactly one owner,
 *   - politeness state (token buckets, robots.txt) lives in one place → no
 *     cross-machine rate-limit coordination
 *   - URL dedup is also partitioned: only the owner ever needs to know
 *     whether a URL on its domains was seen → no shared seen-set
 * The ONLY thing shards exchange is "here are some URLs for you."
 *
 * Transport: batched JSON over HTTP, flushed every 200 ms (or at 500 URLs).
 * One request per URL at 10,000 URLs/s would cost more than the crawling.
 * In production you'd use a durable log (Kafka, Redis Streams) so handoffs
 * survive a crash; the interface would stay the same.
 *
 * ── Delivery: at-least-once + idempotent receiver ──────────────────────
 * A POST can time out AFTER the receiver processed it (its reply was slow
 * or lost). The sender must retry, or URLs would be lost; that's
 * "at-least-once" delivery, and it creates duplicates. Duplicate URLs are
 * harmless (the owner dedups them), but duplicate COUNTS break termination
 * detection: we hit exactly this, with received > sent forever and the
 * cluster never stopping. So:
 *   - every batch has a unique id ("<shard>:<seq>") and is retried INTACT
 *   - the receiver remembers ids it has applied; a repeat is acknowledged
 *     but not applied or counted again
 * Retries + idempotence = the effect of exactly-once.
 *
 * Counters (used by cluster.ts):
 *   sent     — URLs in batches a peer has CONFIRMED
 *   received — URLs in batches we applied (each batch at most once)
 */
import { createServer, type Server } from 'node:http';
import { fetch } from 'undici';
import { HashRing, shardName } from './shard.js';

const FLUSH_MS = 200;
const MAX_BATCH = 500;
const POST_TIMEOUT_MS = 15_000;
const MAX_QUEUED_PER_PEER = 200_000;  // URLs; if a peer is down this long, drop (and count) the overflow
const REMEMBERED_BATCH_IDS = 200_000; // how many applied batch ids we keep for dedup

interface Batch { id: string; items: Array<[string, number]> }

export interface PeerStatus {
  shard: number;
  idle: boolean;
  sent: number;
  received: number;
  buffered: number;
  [k: string]: unknown;
}

export class PeerLink {
  sent = 0;
  received = 0;
  dropped = 0;
  duplicatesIgnored = 0;

  /** URLs waiting to be put into a batch, per peer (Map dedups within the window). */
  private readonly forming = new Map<number, Map<string, number>>();
  /** Sealed batches per peer, sent strictly in order; the head is retried until confirmed. */
  private readonly queues = new Map<number, Batch[]>();
  private seq = 0;
  /** Running count of URLs in sealed batches per peer, so handoff() stays O(1). */
  private readonly queuedCount = new Map<number, number>();
  private readonly appliedIds = new Set<string>();
  private readonly ownerCache = new Map<string, number>();
  private readonly ring: HashRing;
  private server: Server | null = null;
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;

  constructor(
    readonly self: number,
    readonly shards: number,
    private readonly basePort: number,
    private readonly onReceive: (url: string, depth: number) => void,
    private readonly status: () => { idle: boolean; [k: string]: unknown },
  ) {
    this.ring = new HashRing(Array.from({ length: shards }, (_, i) => shardName(i)));
  }

  /** Memoized: the same domains come up constantly, and each lookup costs an MD5. */
  ownerOf(domain: string): number {
    let owner = this.ownerCache.get(domain);
    if (owner === undefined) {
      owner = Number(this.ring.ownerOf(domain).slice('shard-'.length));
      if (this.ownerCache.size > 1_000_000) this.ownerCache.clear(); // crude bound on memory
      this.ownerCache.set(domain, owner);
    }
    return owner;
  }

  owns(domain: string): boolean {
    return this.ownerOf(domain) === this.self;
  }

  /** Queue a URL for the shard that owns its domain. */
  handoff(url: string, domain: string, depth: number): void {
    const owner = this.ownerOf(domain);
    let box = this.forming.get(owner);
    if (!box) this.forming.set(owner, (box = new Map()));
    if (box.size + this.queuedUrls(owner) >= MAX_QUEUED_PER_PEER) {
      this.dropped++;
      return;
    }
    const prev = box.get(url);
    if (prev === undefined || depth < prev) box.set(url, depth);
  }

  /** URLs not yet confirmed by their owners (forming + sealed batches). */
  get pending(): number {
    let n = 0;
    for (const box of this.forming.values()) n += box.size;
    for (const peer of this.queues.keys()) n += this.queuedUrls(peer);
    return n;
  }

  private queuedUrls(peer: number): number {
    return this.queuedCount.get(peer) ?? 0;
  }

  private addQueued(peer: number, delta: number): void {
    this.queuedCount.set(peer, this.queuedUrls(peer) + delta);
  }

  start(): Promise<void> {
    this.server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/handoff') {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          try {
            const batch = JSON.parse(body) as Batch;
            if (this.appliedIds.has(batch.id)) {
              this.duplicatesIgnored += batch.items.length; // a retry of something we already applied
            } else {
              for (const [url, depth] of batch.items) this.onReceive(url, depth);
              this.received += batch.items.length;
              this.rememberId(batch.id);
            }
            res.end('ok');
          } catch {
            res.statusCode = 400;
            res.end('bad batch');
          }
        });
      } else if (req.url === '/status') {
        const s = this.status();
        const status: PeerStatus = {
          ...s, shard: this.self, idle: s.idle && this.pending === 0,
          sent: this.sent, received: this.received, buffered: this.pending,
          dropped: this.dropped, duplicatesIgnored: this.duplicatesIgnored,
        };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(status));
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    return new Promise((resolve) => this.server!.listen(this.basePort + this.self, '127.0.0.1', resolve));
  }

  private rememberId(id: string): void {
    this.appliedIds.add(id);
    // Sets iterate in insertion order, so the first entry is the oldest.
    if (this.appliedIds.size > REMEMBERED_BATCH_IDS) {
      this.appliedIds.delete(this.appliedIds.values().next().value!);
    }
  }

  /** Seal forming URLs into batches, then send each peer's queue in order. */
  private async flush(): Promise<void> {
    if (this.flushing) return; // one flush at a time
    this.flushing = true;
    try {
      for (const [peer, box] of this.forming) {
        if (!box.size) continue;
        const q = this.queues.get(peer) ?? [];
        let items: Array<[string, number]> = [];
        for (const entry of box) {
          items.push(entry);
          if (items.length === MAX_BATCH) {
            q.push({ id: `${this.self}:${this.seq++}`, items });
            items = [];
          }
        }
        if (items.length) q.push({ id: `${this.self}:${this.seq++}`, items });
        this.addQueued(peer, box.size);
        box.clear();
        this.queues.set(peer, q);
      }

      await Promise.all([...this.queues.entries()].map(async ([peer, q]) => {
        while (q.length) {
          const batch = q[0];
          try {
            const res = await fetch(`http://127.0.0.1:${this.basePort + peer}/handoff`, {
              method: 'POST',
              body: JSON.stringify(batch),
              headers: { 'content-type': 'application/json' },
              signal: AbortSignal.timeout(POST_TIMEOUT_MS),
            });
            await res.body?.cancel();
            if (!res.ok) throw new Error(`peer ${peer}: ${res.status}`);
            q.shift();
            this.addQueued(peer, -batch.items.length);
            this.sent += batch.items.length;
          } catch {
            // Not up yet, busy, or the reply was lost. Keep the SAME batch (same id)
            // at the head and retry next tick; the receiver ignores it if already applied.
            break;
          }
        }
      }));
    } finally {
      this.flushing = false;
    }
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}
