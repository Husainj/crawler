/**
 * frontier.ts — the set of URLs we know about but haven't crawled yet.
 *
 * The naive frontier is one big priority queue. That breaks on politeness:
 * if the top 10,000 URLs are all on wikipedia.org, workers keep popping URLs
 * they aren't allowed to fetch yet, and every other domain starves.
 *
 * So we use the classic design from the Mercator crawler (AltaVista, 1999):
 *
 *   queues   : Map<domain, Heap<CrawlTask>>    per-domain priority queues
 *   ready    : max-heap of domains that may be fetched NOW, by score
 *   waiting  : min-heap of domains that may be fetched LATER, by time
 *
 *   A domain is in at most one of ready/waiting at a time (tracked by
 *   `scheduled`). A domain in neither is either empty, or blocked on an
 *   event (robots.txt loading, in-flight cap reached); whoever unblocks it
 *   calls reschedule(domain).
 *
 * Popping is cheap no matter how many domains are rate-limited: we only ever
 * look at domains whose time has come.
 *
 * This class is pure data structure. The rules — "how long must this domain
 * wait?" and "how good is this domain right now?" — are passed in as
 * functions, so politeness and prioritization live elsewhere.
 */
import { Heap } from './heap.js';
import type { CrawlTask } from './types.js';

interface ReadyEntry { domain: string; score: number }
interface WaitingEntry { domain: string; at: number }

export class Frontier {
  private readonly queues = new Map<string, Heap<CrawlTask>>();
  private readonly ready = new Heap<ReadyEntry>((a, b) => a.score > b.score);
  private readonly waiting = new Heap<WaitingEntry>((a, b) => a.at < b.at);
  private readonly scheduled = new Set<string>();
  private total = 0;

  constructor(
    /** ms until `domain` may be fetched; Infinity = blocked until reschedule(). */
    private readonly gate: (domain: string, now: number) => number,
    /** How attractive a domain is right now, given its best queued task. */
    private readonly score: (domain: string, top: CrawlTask) => number,
  ) {}

  get size(): number {
    return this.total;
  }

  get domainCount(): number {
    return this.queues.size;
  }

  queuedFor(domain: string): number {
    return this.queues.get(domain)?.size ?? 0;
  }

  push(task: CrawlTask, now = Date.now()): void {
    let q = this.queues.get(task.domain);
    if (!q) {
      q = new Heap<CrawlTask>((a, b) => a.priority > b.priority);
      this.queues.set(task.domain, q);
    }
    q.push(task);
    this.total++;
    this.reschedule(task.domain, now);
  }

  /**
   * Put a domain back into the scheduling heaps if it has work and isn't
   * already scheduled. Call after anything that might unblock it.
   */
  reschedule(domain: string, now = Date.now()): void {
    if (this.scheduled.has(domain)) return;
    if (!this.queues.get(domain)?.size) return;
    const wait = this.gate(domain, now);
    if (wait === Infinity) return; // blocked; a future event will reschedule
    this.waiting.push({ domain, at: now + wait });
    this.scheduled.add(domain);
  }

  /** Highest-scoring task from a domain that may be fetched right now, or null. */
  pop(now = Date.now()): CrawlTask | null {
    // 1. Promote every domain whose wait is over from `waiting` to `ready`.
    while (this.waiting.size && this.waiting.peek()!.at <= now) {
      const { domain } = this.waiting.pop()!;
      const top = this.queues.get(domain)?.peek();
      if (!top) { this.scheduled.delete(domain); continue; }
      this.ready.push({ domain, score: this.score(domain, top) });
    }

    // 2. Take the best ready domain. Re-check the gate: state may have
    //    changed since it was scheduled (e.g. a 429 triggered backoff).
    while (this.ready.size) {
      const { domain } = this.ready.pop()!;
      this.scheduled.delete(domain);
      const q = this.queues.get(domain);
      if (!q?.size) continue;

      const wait = this.gate(domain, now);
      if (wait === Infinity) continue;
      if (wait > 0) {
        this.waiting.push({ domain, at: now + wait });
        this.scheduled.add(domain);
        continue;
      }

      const task = q.pop()!;
      this.total--;
      if (q.size === 0) this.queues.delete(domain);
      return task;
    }
    return null;
  }

  /** Throw away every queued task for a domain (e.g. it served us a bot challenge). */
  dropDomain(domain: string): number {
    const q = this.queues.get(domain);
    if (!q) return 0;
    this.queues.delete(domain);
    this.total -= q.size;
    // If the domain is still sitting in ready/waiting, pop() will find no
    // queue for it and skip it, so we don't have to dig it out of the heaps.
    return q.size;
  }

  /** How long until pop() could return something (for the scheduler to sleep). */
  msUntilNext(now = Date.now()): number {
    if (this.ready.size) return 0;
    const next = this.waiting.peek();
    return next ? Math.max(0, next.at - now) : Infinity;
  }
}
