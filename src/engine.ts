/**
 * engine.ts — the crawl loop.
 *
 * N "workers" run concurrently. Each is just an async loop:
 *
 *     while (task = await scheduler.next()):
 *         fetch → challenge? → redirect? → parse → escalate to browser? → dedup → enqueue links
 *
 * Node.js is single-threaded, so these aren't threads. They're coroutines:
 * while worker #3 is `await`ing a network response, the event loop runs
 * worker #7's parsing. Crawling is I/O-bound (mostly waiting on the network),
 * so one thread can keep hundreds of requests in flight.
 *
 * Phase 2 adds the two-tier fetch:
 *   tier 1  static GET (cheap)  ──looks like an empty JS shell?──▶  tier 2  headless Chromium
 * and learns per domain: if most of a domain's pages need the browser, it
 * skips tier 1 for that domain (render affinity).
 */
import { detectChallenge } from './antibot.js';
import type { CrawlConfig } from './config.js';
import { ContentSeen } from './dedup.js';
import { decideRender } from './escalate.js';
import { RenderPool } from './fetchRender.js';
import { fetchStatic } from './fetchStatic.js';
import { Metrics, type CrawlEvent } from './metrics.js';
import { parseHtml } from './parse.js';
import { Scheduler } from './scheduler.js';
import { PageStore } from './storage.js';
import type { CrawlTask, FetchOutcome, FetchResult, Parsed } from './types.js';

type Tier = 'static' | 'render';

/** Every Nth page on a render-first domain still goes static, to re-check the decision. */
const AFFINITY_RECHECK_EVERY = 10;

export class Engine {
  readonly scheduler: Scheduler;
  readonly metrics = new Metrics();
  readonly renderer: RenderPool | null;
  private readonly contentSeen = new ContentSeen();
  private readonly store: PageStore;
  /** True once seeds are queued. Before that, an empty queue doesn't mean "done". */
  started = false;

  constructor(private readonly cfg: CrawlConfig) {
    this.scheduler = new Scheduler(cfg);
    this.store = new PageStore(cfg.outputFile);
    this.renderer = cfg.renderEnabled ? new RenderPool(cfg) : null;
  }

  async run(seeds: string[]): Promise<void> {
    for (const seed of seeds) this.scheduler.addSeed(seed);
    this.started = true;
    const workers = Array.from({ length: this.cfg.globalConcurrency }, () => this.worker());
    try {
      await Promise.all(workers);
    } finally {
      this.metrics.markFinished();
      await this.store.close();
      await this.renderer?.close();
    }
  }

  stop(): void {
    this.scheduler.stop();
  }

  snapshot() {
    return this.metrics.snapshot({
      queueDepth: this.scheduler.frontier.size,
      inFlight: this.scheduler.inFlightCount,
      renderInFlight: this.renderer?.inFlight ?? 0,
      renderQueued: this.renderer?.queued ?? 0,
      domains: this.scheduler.politeness.table(50),
      gate: { ...this.scheduler.stats, bloomFalsePositives: this.scheduler.seen.bloomFalsePositives },
    });
  }

  private async worker(): Promise<void> {
    while (true) {
      const task = await this.scheduler.next();
      if (!task) return;
      const outcome = await this.process(task);
      this.scheduler.done(task, outcome);
    }
  }

  /** Fetch + handle one URL. Never throws; always returns an outcome for politeness. */
  private async process(task: CrawlTask): Promise<FetchOutcome> {
    const pol = this.scheduler.politeness;
    const p = pol.get(task.domain);

    // ---- 1. First fetch: static, or straight to the browser if this domain
    //         has proven to be JS-only (explore/exploit: re-check every Nth page).
    const renderFirst = this.renderer !== null && pol.prefersRender(task.domain)
      && p.fetched % AFFINITY_RECHECK_EVERY !== 0; // p.fetched increments on every task
    let tier: Tier = renderFirst ? 'render' : 'static';
    let res: FetchResult;
    try {
      res = renderFirst ? await this.renderer!.render(task.url) : await fetchStatic(task.url, this.cfg);
    } catch (err) {
      this.metrics.recordPage(task, null, tier);
      this.emit(task, { status: null, latencyMs: 0, tier, error: errorMessage(err) });
      return { retryable: true }; // timeout / DNS / connection reset
    }
    this.metrics.recordFetch(res);
    if (renderFirst) {
      this.metrics.renderFirstCount++;
      this.chargeForRender(task, res);
    }

    // ---- 2. Bot challenge? Check BEFORE anything else, so a challenge page
    //         is never parsed, stored, or mistaken for content.
    if (this.handleChallenge(task, res, tier)) return this.outcomeOf(res, false);

    // ---- 3. Redirect → just another link.
    if (res.redirectTo) return this.finishRedirect(task, res, tier);

    // ---- 4. Nothing usable (4xx, 5xx, not HTML).
    if (!isOk(res.status) || !res.html) {
      this.metrics.recordPage(task, res.status, tier);
      this.emit(task, { status: res.status, latencyMs: res.latencyMs, tier });
      return this.outcomeOf(res);
    }

    let parsed = parseHtml(res.html, res.finalUrl, this.cfg.htmlParser);
    let escalated: string | undefined;

    // ---- 4b. Meta-refresh / one-line JS redirect: we can read the target
    //          from the HTML, so no browser is needed. (A render would cost
    //          ~2s just to discover the same URL.)
    if (parsed.clientRedirect && parsed.bodyTextLength < this.cfg.minStaticTextChars) {
      return this.finishRedirect(task, { ...res, redirectTo: parsed.clientRedirect }, tier);
    }

    // ---- 5. Escalate to the browser? Must happen BEFORE content dedup:
    //         every page of a SPA has the same empty shell HTML, so dedup on the
    //         static version would wrongly call them all duplicates.
    if (tier === 'static' && this.renderer) {
      const decision = decideRender(res.html, parsed, this.cfg);
      pol.recordTier(task.domain, decision.render);
      if (decision.render) {
        escalated = decision.reason!;
        this.metrics.recordEscalation(escalated);
        try {
          await pol.waitForToken(task.domain); // the render is a 2nd request: respect the rate limit
          const rendered = await this.renderer.render(task.url);
          this.metrics.recordFetch(rendered);
          this.chargeForRender(task, rendered);
          if (this.handleChallenge(task, rendered, 'render')) return this.outcomeOf(rendered, false);
          if (rendered.redirectTo) return this.finishRedirect(task, rendered, 'render');
          if (isOk(rendered.status) && rendered.html) {
            res = rendered;
            parsed = parseHtml(rendered.html, rendered.finalUrl, this.cfg.htmlParser);
            tier = 'render';
          }
        } catch {
          this.metrics.recordEscalation('render-failed'); // keep the static version
        }
      }
    }

    return this.finishPage(task, res, parsed, tier, escalated);
  }

  /** Dedup, enqueue links, store, report. */
  private finishPage(task: CrawlTask, res: FetchResult, parsed: Parsed, tier: Tier, escalated?: string): FetchOutcome {
    const base = { status: res.status, latencyMs: res.latencyMs, tier, title: parsed.title, escalated };
    this.metrics.recordPage(task, res.status, tier);

    // If the page names a different canonical URL, don't crawl that one later.
    if (parsed.canonical && parsed.canonical !== task.url) this.scheduler.markSeen(parsed.canonical);

    // Same text as a page we already have → duplicate.
    if (parsed.contentText.length > 0 && !this.contentSeen.addIfNew(parsed.contentHash)) {
      this.metrics.recordDuplicate();
      this.emit(task, { ...base, duplicate: true });
      return this.outcomeOf(res);
    }

    let newLinks = 0;
    if (!parsed.nofollow) {
      for (const link of parsed.links) {
        if (this.scheduler.add(link, task.depth + 1)) newLinks++;
      }
    }

    this.store.write({
      url: task.url,
      finalUrl: res.finalUrl,
      status: res.status,
      depth: task.depth,
      title: parsed.title,
      contentHash: parsed.contentHash,
      textLength: parsed.contentText.length,
      text: parsed.contentText,
      outLinks: parsed.links.length,
      renderedWithJs: res.renderedWithJs,
      escalationReason: escalated,
      latencyMs: Math.round(res.latencyMs),
      fetchedAt: new Date().toISOString(),
    });
    this.emit(task, { ...base, newLinks });
    return this.outcomeOf(res);
  }

  private finishRedirect(task: CrawlTask, res: FetchResult, tier: Tier): FetchOutcome {
    this.scheduler.addRedirect(res.redirectTo!, task);
    this.metrics.recordPage(task, res.status, tier);
    this.emit(task, { status: res.status, latencyMs: res.latencyMs, tier });
    return this.outcomeOf(res);
  }

  /** If `res` is a bot challenge: record it, abandon the domain, return true. */
  private handleChallenge(task: CrawlTask, res: FetchResult, tier: Tier): boolean {
    const verdict = detectChallenge(res.status, res.headers, res.html);
    if (!verdict) return false;
    this.metrics.recordChallenge(verdict.vendor);
    this.metrics.recordPage(task, res.status, tier);
    this.scheduler.abandonDomain(task.domain, `${verdict.vendor}: ${verdict.evidence}`);
    this.emit(task, { status: res.status, latencyMs: res.latencyMs, tier, challenge: verdict.vendor });
    return true;
  }

  /**
   * A render isn't one request: the page loaded its JS bundles, made API
   * calls, etc. Charge 1 extra token per 10 same-site subrequests (max 5),
   * so JS-heavy domains automatically get crawled more gently.
   */
  private chargeForRender(task: CrawlTask, res: FetchResult): void {
    const extra = Math.min(5, Math.floor((res.sameSiteRequests ?? 0) / 10));
    this.scheduler.politeness.charge(task.domain, extra);
  }

  private outcomeOf(res: FetchResult, retryable = res.status === 429 || res.status === 503): FetchOutcome {
    return { status: res.status, retryAfterMs: res.retryAfterMs, retryable };
  }

  private emit(task: CrawlTask, e: Omit<CrawlEvent, 't' | 'url' | 'domain' | 'depth'>): void {
    this.metrics.emitCrawl({
      t: Date.now(), url: task.url, domain: task.domain, depth: task.depth,
      ...e, latencyMs: Math.round(e.latencyMs),
    });
  }
}

function isOk(status: number): boolean {
  return status >= 200 && status < 300;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: { code?: string } }).cause;
    return cause?.code ? `${err.name}: ${cause.code}` : `${err.name}: ${err.message.split('\n')[0]}`;
  }
  return String(err);
}
