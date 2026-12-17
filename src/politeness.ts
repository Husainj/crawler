/**
 * politeness.ts — everything that keeps us from hurting the sites we crawl.
 *
 * Per domain we track:
 *   - robots.txt rules (what we may fetch, and Crawl-delay)
 *   - a token bucket (how fast we may fetch)
 *   - in-flight count (how many requests are open right now)
 *   - an adaptive backoff factor (slow down when the server pushes back)
 *
 * The scheduler asks one question: msUntilFetchable(domain). Politeness
 * answers "now", "in 730ms", or "not until something changes" (Infinity).
 */
import robotsParser from 'robots-parser';
import type { CrawlConfig } from './config.js';
import { fetchRobotsTxt } from './fetchStatic.js';
import { Semaphore } from './semaphore.js';
import { TokenBucket } from './tokenBucket.js';
import type { FetchOutcome } from './types.js';

type Robot = ReturnType<typeof robotsParser>;
type RobotsStatus = 'unknown' | 'pending' | 'ready';

export interface DomainPolicy {
  domain: string;
  origin: string;            // e.g. "https://docs.python.org"
  robots: Robot | null;
  robotsStatus: RobotsStatus;
  robotsFetchedAt: number;
  disallowAll: boolean;      // robots.txt unreachable (5xx/network) → stay away for now
  robotsFailures: number;    // consecutive unreachable fetches
  robotsRetryAt: number;     // when to try robots.txt again after a failure

  bucket: TokenBucket;
  baseDelayMs: number;       // max(default delay, robots Crawl-delay)
  backoffFactor: number;     // 1 = normal; doubles on 429/503
  backoffUntil: number;      // hard pause (e.g. from Retry-After)

  inFlight: number;
  fetched: number;
  errors: number;

  /** Served a bot challenge → we stop crawling this domain for the rest of the run. */
  abandoned: boolean;
  abandonReason?: string;
  /** Pages that were fine as static HTML vs. pages that needed a browser. */
  staticOk: number;
  rendered: number;
}

/** Coarse state for the dashboard's per-domain table. */
export type DomainState = 'robots-pending' | 'abandoned' | 'backoff' | 'fetching' | 'waiting';

export interface DomainRow {
  domain: string;
  state: DomainState;
  inFlight: number;
  delayMs: number;
  backoffFactor: number;
  fetched: number;
  errors: number;
  rendered: number;
  staticOk: number;
}

const ROBOTS_RETRY_BASE_MS = 10_000;
const ROBOTS_MAX_FAILURES = 3;

export class Politeness {
  readonly domains = new Map<string, DomainPolicy>();
  /**
   * robots.txt fetches start the moment a new domain is discovered, outside
   * the worker pool. Discovering 5,000 domains in a few seconds would mean
   * 5,000 simultaneous requests regardless of --concurrency. Cap them.
   */
  private readonly robotsSem = new Semaphore(64);

  constructor(
    private readonly cfg: CrawlConfig,
    /** Called when a domain's robots.txt finishes loading, so the scheduler can wake it up. */
    private readonly onRobotsReady: (domain: string) => void,
  ) {}

  /** Get (or lazily create) a domain's policy. `sampleUrl` tells us its origin. */
  get(domain: string, sampleUrl?: string): DomainPolicy {
    let p = this.domains.get(domain);
    if (!p) {
      const origin = sampleUrl ? new URL(sampleUrl).origin : `https://${domain}`;
      const delay = this.cfg.defaultCrawlDelayMs;
      p = {
        domain, origin,
        robots: null, robotsStatus: 'unknown', robotsFetchedAt: 0, disallowAll: false,
        robotsFailures: 0, robotsRetryAt: 0,
        bucket: new TokenBucket(1, 1000 / delay),
        baseDelayMs: delay, backoffFactor: 1, backoffUntil: 0,
        inFlight: 0, fetched: 0, errors: 0,
        abandoned: false, staticOk: 0, rendered: 0,
      };
      this.domains.set(domain, p);
    }
    return p;
  }

  /** True if we have no robots.txt yet, the cached copy expired, or a failed fetch is due for a retry. */
  needsRobots(domain: string, now = Date.now()): boolean {
    const p = this.get(domain);
    if (p.robotsStatus === 'pending' || p.abandoned) return false;
    if (p.disallowAll) return now >= p.robotsRetryAt;
    return p.robotsStatus === 'unknown' || now - p.robotsFetchedAt > this.cfg.robotsCacheTtlMs;
  }

  /**
   * Fetch + parse robots.txt. Status handling follows RFC 9309:
   *   2xx        → parse the rules
   *   4xx        → "unavailable": no rules, everything allowed
   *   5xx / net  → "unreachable": assume EVERYTHING is disallowed
   * (The last one surprises people: if a server is too sick to serve robots.txt,
   * it's too sick to be crawled.)
   *
   * "Unreachable" is a TEMPORARY state, not a verdict: the site's URLs stay
   * queued, we retry after 10 s, 20 s, 40 s, and only then give up on the
   * site. (An earlier version cached the failure for 24 h like a success, so
   * one network blip at startup silently wiped out every seed. That happened.)
   */
  async loadRobots(domain: string): Promise<void> {
    const p = this.get(domain);
    p.robotsStatus = 'pending';
    // Fetching robots.txt is itself a request: spend a token for it.
    p.bucket.tryTake();
    try {
      const { status, body } = await this.robotsSem.with(() => fetchRobotsTxt(p.origin, this.cfg));
      if (status >= 200 && status < 300) {
        p.robots = robotsParser(`${p.origin}/robots.txt`, body);
        p.disallowAll = false;
      } else if (status >= 400 && status < 500) {
        p.robots = robotsParser(`${p.origin}/robots.txt`, ''); // empty = allow all
        p.disallowAll = false;
      } else {
        p.disallowAll = true;
      }
    } catch {
      p.disallowAll = true;
    }

    if (p.disallowAll) {
      p.robotsFailures++;
      p.robotsRetryAt = Date.now() + ROBOTS_RETRY_BASE_MS * 2 ** (p.robotsFailures - 1);
      if (p.robotsFailures >= ROBOTS_MAX_FAILURES) this.abandon(domain, `robots.txt unreachable ${p.robotsFailures} times`);
    } else {
      p.robotsFailures = 0;
      p.robotsRetryAt = 0;
    }

    // Crawl-delay is non-standard but widely used. We never go FASTER than
    // our own default, only slower.
    const robotsDelaySec = p.robots?.getCrawlDelay(this.cfg.robotsToken);
    p.baseDelayMs = Math.max(this.cfg.defaultCrawlDelayMs, (robotsDelaySec ?? 0) * 1000);
    this.applyRate(p);

    p.robotsStatus = 'ready';
    p.robotsFetchedAt = Date.now();
    this.onRobotsReady(domain);
  }

  /** May we fetch this URL according to robots.txt? (Only meaningful once ready.) */
  isAllowed(url: string, domain: string): boolean {
    const p = this.get(domain);
    if (p.disallowAll) return false;
    if (!p.robots) return true;
    return p.robots.isAllowed(url, this.cfg.robotsToken) !== false;
  }

  /**
   * How long until this domain may be hit again.
   *   Infinity → blocked until an event (robots arrives, a fetch finishes)
   *   0        → go now
   */
  msUntilFetchable(domain: string, now = Date.now()): number {
    const p = this.get(domain);
    if (p.abandoned) return Infinity;
    if (p.robotsStatus !== 'ready') return Infinity;
    if (p.disallowAll) return Math.max(0, p.robotsRetryAt - now); // parked until the robots.txt retry
    if (p.inFlight >= this.cfg.perDomainConcurrency) return Infinity;
    return Math.max(0, p.backoffUntil - now, p.bucket.msUntilToken(now));
  }

  /** Called right before a fetch: spend a token, count it in flight. */
  acquire(domain: string, now = Date.now()): void {
    const p = this.get(domain);
    p.bucket.tryTake(now);
    p.inFlight++;
  }

  /**
   * Called after a fetch. This is the ADAPTIVE part:
   *   429 Too Many Requests / 503 Unavailable → the server is telling us to
   *     slow down. Double our delay (multiplicative increase) and honor
   *     Retry-After if given.
   *   network error/timeout → mild slowdown (×1.5); the server may be struggling.
   *   anything else → recover gradually (×0.75 back toward 1).
   * Same shape as TCP congestion control: back off fast, recover slowly.
   */
  release(domain: string, outcome: FetchOutcome, now = Date.now()): void {
    const p = this.get(domain);
    p.inFlight = Math.max(0, p.inFlight - 1);
    p.fetched++;

    const { status } = outcome;
    if (status === 429 || status === 503) {
      p.backoffFactor = Math.min(this.cfg.maxBackoffFactor, p.backoffFactor * 2);
      p.errors++;
      const pause = outcome.retryAfterMs ?? p.baseDelayMs * p.backoffFactor;
      p.backoffUntil = Math.max(p.backoffUntil, now + pause);
    } else if (status === undefined) {
      p.backoffFactor = Math.min(this.cfg.maxBackoffFactor, p.backoffFactor * 1.5);
      p.errors++;
    } else {
      p.backoffFactor = Math.max(1, p.backoffFactor * 0.75);
    }
    this.applyRate(p, now);
  }

  /**
   * Wait (asynchronously) until this domain may receive another request,
   * then spend a token. Used when one task needs a SECOND request, e.g.
   * static fetch → browser render. The worker still holds the domain's
   * in-flight slot, so nobody else can sneak in between.
   */
  async waitForToken(domain: string): Promise<void> {
    const p = this.get(domain);
    while (true) {
      const now = Date.now();
      const wait = Math.max(0, p.backoffUntil - now, p.bucket.msUntilToken(now));
      if (wait === 0) {
        p.bucket.tryTake(now);
        return;
      }
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  /** Charge extra tokens (debt) for requests a rendered page made to the site. */
  charge(domain: string, tokens: number): void {
    if (tokens > 0) this.get(domain).bucket.charge(tokens);
  }

  /** Stop crawling a domain for the rest of the run. */
  abandon(domain: string, reason: string): void {
    const p = this.get(domain);
    p.abandoned = true;
    p.abandonReason = reason;
  }

  isAbandoned(domain: string): boolean {
    return this.domains.get(domain)?.abandoned ?? false;
  }

  /** Should we skip the static fetch and render directly? (learned per domain) */
  prefersRender(domain: string): boolean {
    const p = this.get(domain);
    const total = p.rendered + p.staticOk;
    return total >= this.cfg.renderAffinityMinSamples && p.rendered / total >= this.cfg.renderAffinityRatio;
  }

  recordTier(domain: string, rendered: boolean): void {
    const p = this.get(domain);
    if (rendered) p.rendered++;
    else p.staticOk++;
  }

  /** Per-domain rows for the dashboard, busiest first. */
  table(limit = 50, now = Date.now()): DomainRow[] {
    return [...this.domains.values()]
      .sort((a, b) => b.fetched - a.fetched || b.inFlight - a.inFlight)
      .slice(0, limit)
      .map((p) => ({
        domain: p.domain,
        state: p.abandoned ? 'abandoned'
          : p.robotsStatus !== 'ready' ? 'robots-pending'
          : p.backoffUntil > now || p.backoffFactor > 1.01 ? 'backoff'
          : p.inFlight > 0 ? 'fetching' : 'waiting',
        inFlight: p.inFlight,
        delayMs: Math.round(p.baseDelayMs * p.backoffFactor),
        backoffFactor: Math.round(p.backoffFactor * 100) / 100,
        fetched: p.fetched,
        errors: p.errors,
        rendered: p.rendered,
        staticOk: p.staticOk,
      }));
  }

  /** Effective delay = base × backoff; bucket refill rate = 1 / delay. */
  private applyRate(p: DomainPolicy, now = Date.now()): void {
    const effectiveDelayMs = p.baseDelayMs * p.backoffFactor;
    p.bucket.setRate(1000 / effectiveDelayMs, now);
  }

  effectiveDelayMs(domain: string): number {
    const p = this.get(domain);
    return p.baseDelayMs * p.backoffFactor;
  }
}
