/**
 * scheduler.ts — decides WHAT gets crawled and WHEN.
 *
 * It glues together:
 *   - canonicalization + scope + budget + URL dedup (gatekeeping on the way IN)
 *   - priority scoring (which URL matters most)
 *   - the Frontier (the data structure)
 *   - Politeness (when each domain may be hit)
 *
 * Workers only ever call three methods:
 *   next()               → give me a URL I'm allowed to fetch right now (waits if needed)
 *   add(url, depth)      → I found a link
 *   done(task, outcome)  → I finished; here's what happened
 */
import { canonicalize, domainOf, looksLikeHtml } from './canonicalize.js';
import type { CrawlConfig } from './config.js';
import { UrlSeen } from './dedup.js';
import { Frontier } from './frontier.js';
import { Politeness } from './politeness.js';
import { Signal } from './signal.js';
import type { CrawlTask, FetchOutcome } from './types.js';

/** Plugged in by cluster mode: who owns a domain, and how to send it there. */
export interface Sharding {
  owns(domain: string): boolean;
  handoff(url: string, domain: string, depth: number): void;
}

/**
 * Priority weights. The score of a URL:
 *   task priority  = NEW_DOMAIN·[domain never fetched] + DEPTH·1/(depth+1)
 *   domain score   = task priority + BUDGET·(fraction of domain budget left)
 * Shallow pages (closer to seeds) tend to be more important; new domains and
 * under-crawled domains get a boost → broad coverage instead of crawling one
 * site to exhaustion.
 */
const W = { newDomain: 1.0, depth: 1.0, budget: 0.5 };

export class Scheduler {
  readonly politeness: Politeness;
  readonly frontier: Frontier;
  readonly seen: UrlSeen;

  readonly stats = {
    duplicateUrls: 0, outOfScope: 0, robotsBlocked: 0, budgetDropped: 0, retries: 0,
    abandonedDropped: 0, // URLs thrown away because their domain challenged us
    handedOff: 0,        // URLs sent to the shard that owns their domain
  };
  sharding: Sharding | null = null;

  private readonly enqueuedPerDomain = new Map<string, number>();
  private readonly scopeHosts = new Set<string>();
  private readonly signal = new Signal();
  private inFlight = 0;
  private dispatched = 0;
  private pendingRobots = 0;
  private stopped = false;
  private resolveStopped!: () => void;
  private readonly stopped$ = new Promise<void>((resolve) => (this.resolveStopped = resolve));

  constructor(private readonly cfg: CrawlConfig) {
    this.politeness = new Politeness(cfg, (domain) => {
      this.pendingRobots--;
      // robots.txt stayed unreachable after its retries → politeness gave up on the site.
      if (this.politeness.isAbandoned(domain)) this.abandonDomain(domain, 'robots.txt unreachable');
      this.frontier.reschedule(domain);
      this.signal.notifyOne(); // one domain became fetchable → one worker is enough
    });
    this.frontier = new Frontier(
      (domain, now) => this.politeness.msUntilFetchable(domain, now),
      (domain, top) => this.domainScore(domain, top),
    );
    this.seen = new UrlSeen(cfg.maxQueueSize * 10);
  }

  // ---------------------------------------------------------------- input side

  addSeed(raw: string): void {
    const url = canonicalize(raw);
    if (!url) return;
    const host = domainOf(url);
    this.scopeHosts.add(host.replace(/^www\./, '')); // every shard knows the full allowlist...
    if (!this.sharding || this.sharding.owns(host)) this.add(url, 0); // ...but only the owner enqueues
  }

  /** Offer a discovered URL. Returns true if it was queued. */
  add(raw: string, depth: number, base?: string, redirects = 0): boolean {
    const url = canonicalize(raw, base);
    if (!url || !looksLikeHtml(url)) return false;
    if (depth > this.cfg.maxDepth) return false;

    const domain = domainOf(url);
    if (this.cfg.stayOnSeedDomains && !this.inScope(domain)) {
      this.stats.outOfScope++;
      return false;
    }
    // Cluster mode: not our domain → send it to its owner, which does the
    // dedup/budget/robots checks. (Dedup is partitioned along with domains.)
    if (this.sharding && !this.sharding.owns(domain)) {
      this.sharding.handoff(url, domain, depth);
      this.stats.handedOff++;
      return false;
    }
    if (this.politeness.isAbandoned(domain)) {
      this.stats.abandonedDropped++;
      return false;
    }
    if (this.frontier.size >= this.cfg.maxQueueSize) return false;
    if ((this.enqueuedPerDomain.get(domain) ?? 0) >= this.cfg.maxPagesPerDomain) {
      this.stats.budgetDropped++;
      return false;
    }
    if (!this.seen.addIfNew(url)) {
      this.stats.duplicateUrls++;
      return false;
    }

    const policy = this.politeness.get(domain, url);
    // Drop only if robots.txt RULES disallow it. If robots.txt was merely
    // unreachable, keep the URL queued: the site is parked until a retry.
    if (policy.robotsStatus === 'ready' && !policy.disallowAll && !this.politeness.isAllowed(url, domain)) {
      this.stats.robotsBlocked++;
      return false;
    }

    this.enqueuedPerDomain.set(domain, (this.enqueuedPerDomain.get(domain) ?? 0) + 1);
    // First time we see this domain → start loading robots.txt (sets status
    // to 'pending' synchronously, so the push below won't schedule it yet).
    if (this.politeness.needsRobots(domain)) this.startRobots(domain);

    this.frontier.push({
      url, domain, depth,
      priority: this.taskPriority(domain, depth),
      discoveredAt: Date.now(),
      retries: 0,
      redirects,
    });
    this.signal.notifyOne(); // one new task → wake one worker (see Signal.notifyOne)
    return true;
  }

  /** A 3xx pointed somewhere: treat the target like a link at the same depth. */
  addRedirect(target: string, from: CrawlTask): boolean {
    if (from.redirects >= this.cfg.maxRedirects) return false;
    return this.add(target, from.depth, undefined, from.redirects + 1);
  }

  /** Mark a URL as seen without queueing it (e.g. a page's rel=canonical target). */
  markSeen(url: string): void {
    this.seen.addIfNew(url);
  }

  // --------------------------------------------------------------- output side

  /** Wait for and return the next fetchable task, or null when the crawl is over. */
  async next(): Promise<CrawlTask | null> {
    while (!this.stopped) {
      if (this.dispatched >= this.cfg.maxPages) {
        if (!this.cfg.waitForWork) return null;
        // Cluster mode: budget spent, but stay up (peers may still hand us URLs,
        // which we accept and count) until the launcher stops us. Wait for STOP
        // only, not for new work: otherwise every incoming URL would wake 600 workers.
        await this.stopped$;
        continue;
      }

      const now = Date.now();
      const task = this.frontier.pop(now);

      if (task) {
        // robots.txt cache expired? Park the task until it's re-fetched.
        if (this.politeness.needsRobots(task.domain, now)) {
          this.startRobots(task.domain);
          this.frontier.push(task, now);
          continue;
        }
        if (!this.politeness.isAllowed(task.url, task.domain)) {
          this.stats.robotsBlocked++;
          continue;
        }
        this.politeness.acquire(task.domain, now);
        this.frontier.reschedule(task.domain, now); // more URLs on this domain? schedule its next slot
        this.inFlight++;
        this.dispatched++;
        return task;
      }

      // Nothing queued, nothing running, nothing loading → crawl is finished.
      // (In cluster mode we keep waiting: a peer may still send us URLs.)
      if (this.isLocallyIdle && !this.cfg.waitForWork) {
        this.signal.notifyAll(); // wake the other idle workers so they exit too
        return null;
      }

      // Sleep until the next domain's slot opens, or until something changes.
      await this.signal.wait(Math.min(this.frontier.msUntilNext(now), 500));
    }
    return null;
  }

  /** A worker finished a task. */
  done(task: CrawlTask, outcome: FetchOutcome): void {
    this.inFlight--;
    this.politeness.release(task.domain, outcome);
    if (outcome.retryable && task.retries < this.cfg.maxRetries && !this.politeness.isAbandoned(task.domain)) {
      this.stats.retries++;
      this.dispatched--; // a retry shouldn't eat into the page budget
      this.frontier.push({ ...task, retries: task.retries + 1 });
    }
    this.frontier.reschedule(task.domain);
    // A finished task frees a domain slot (one more task can run). If the crawl
    // is now over, the next worker to look will notice and wake everyone.
    this.signal.notifyOne();
  }

  /** A domain served a bot challenge: stop crawling it entirely and drop its queue. */
  abandonDomain(domain: string, reason: string): void {
    this.politeness.abandon(domain, reason);
    this.stats.abandonedDropped += this.frontier.dropDomain(domain);
    this.signal.notifyAll(); // the crawl may now be finished
  }

  stop(): void {
    this.stopped = true;
    this.resolveStopped();
    this.signal.notifyAll();
  }

  // ------------------------------------------------------------------ helpers

  get inFlightCount(): number { return this.inFlight; }

  /** No local work left: empty queue and nothing running, or the page budget is spent. */
  get isLocallyIdle(): boolean {
    if (this.inFlight > 0) return false;
    return this.dispatched >= this.cfg.maxPages || (this.frontier.size === 0 && this.pendingRobots === 0);
  }
  get dispatchedCount(): number { return this.dispatched; }

  private startRobots(domain: string): void {
    this.pendingRobots++;
    void this.politeness.loadRobots(domain);
  }

  private inScope(host: string): boolean {
    return this.scopeHosts.has(host.replace(/^www\./, ''));
  }

  private taskPriority(domain: string, depth: number): number {
    const neverFetched = this.politeness.get(domain).fetched === 0 ? 1 : 0;
    return W.newDomain * neverFetched + W.depth * (1 / (depth + 1));
  }

  private domainScore(domain: string, top: CrawlTask): number {
    const fetched = this.politeness.get(domain).fetched;
    const budgetLeft = Math.max(0, 1 - fetched / this.cfg.maxPagesPerDomain);
    return top.priority + W.budget * budgetLeft;
  }
}
