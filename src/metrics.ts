/**
 * metrics.ts — counters and rolling statistics about the crawl.
 *
 * Two units, kept separate on purpose:
 *   - a PAGE  = one task completed (what the crawl produced)
 *   - a FETCH = one network operation: a static GET or a browser render.
 *     An escalated page costs 2 fetches (static, then render).
 *
 * The engine records events here; anyone (console reporter now, WebSocket
 * dashboard in Phase 3) calls snapshot() for the current picture.
 */
import { EventEmitter } from 'node:events';
import type { DomainRow } from './politeness.js';
import type { CrawlTask, FetchResult } from './types.js';

/** Why discovered URLs were NOT queued (the scheduler's gatekeeping). */
export interface GateStats {
  duplicateUrls: number;
  outOfScope: number;
  robotsBlocked: number;
  budgetDropped: number;
  retries: number;
  abandonedDropped: number;
  bloomFalsePositives: number;
}

export interface MetricsSnapshot {
  t: number;
  elapsedSec: number;
  pagesPerSec: number;       // rolling over the last 10s
  totalFetched: number;      // pages completed
  queueDepth: number;
  inFlight: number;
  uniqueDomains: number;     // domains with ≥1 successful page
  staticCount: number;       // pages whose final content came from static HTML
  renderCount: number;       // pages whose final content came from the browser
  renderFirstCount: number;  // pages rendered directly thanks to domain affinity (static skipped)
  renderInFlight: number;
  renderQueued: number;
  escalations: Record<string, number>; // why pages were escalated
  challenges: Record<string, number>;  // anti-bot detections by vendor
  statusHistogram: Record<string, number>;
  p50: number;               // static fetch latency
  p99: number;
  renderP50: number;         // browser render latency
  renderP99: number;
  bytes: number;
  blockedSubrequests: number; // images/fonts/media refused via CDP
  dupCount: number;
  errors: number;
  domains: DomainRow[];
  gate: GateStats;
}

export interface CrawlEvent {
  t: number;
  url: string;
  domain: string;
  status: number | null;
  latencyMs: number;
  depth: number;
  tier: 'static' | 'render';
  title?: string;
  newLinks?: number;
  duplicate?: boolean;
  escalated?: string;   // reason, if static → render
  challenge?: string;   // vendor, if a bot challenge was detected
  error?: string;
}

const RATE_WINDOW_MS = 10_000;
const LATENCY_WINDOW = 1000;

export class Metrics extends EventEmitter {
  readonly startedAt = Date.now();
  /** Set when the crawl ends; snapshots then report this moment, so clocks and rates freeze. */
  finishedAt: number | null = null;
  totalFetched = 0;
  bytes = 0;
  errors = 0;
  dupCount = 0;
  staticCount = 0;
  renderCount = 0;
  renderFirstCount = 0;
  blockedSubrequests = 0;
  readonly escalations: Record<string, number> = {};
  readonly challenges: Record<string, number> = {};
  readonly statusHistogram: Record<string, number> = {};
  readonly domainsFetched = new Set<string>();

  private readonly recentPageTimes: number[] = [];
  private readonly staticLatencies: number[] = [];
  private readonly renderLatencies: number[] = [];

  /** Every network operation (static GET or render). */
  recordFetch(res: FetchResult): void {
    this.bytes += res.bytes;
    this.blockedSubrequests += res.blockedRequests ?? 0;
    const window = res.renderedWithJs ? this.renderLatencies : this.staticLatencies;
    window.push(res.latencyMs);
    if (window.length > LATENCY_WINDOW) window.shift();
  }

  /** One task finished. `status` null = network error. */
  recordPage(task: CrawlTask, status: number | null, tier: 'static' | 'render'): void {
    this.totalFetched++;
    this.recentPageTimes.push(Date.now());
    const key = status === null ? 'error' : String(status);
    this.statusHistogram[key] = (this.statusHistogram[key] ?? 0) + 1;
    if (status === null) {
      this.errors++;
      return;
    }
    if (tier === 'render') this.renderCount++;
    else this.staticCount++;
    if (status >= 200 && status < 300) this.domainsFetched.add(task.domain);
  }

  recordEscalation(reason: string): void {
    this.escalations[reason] = (this.escalations[reason] ?? 0) + 1;
  }

  recordChallenge(vendor: string): void {
    this.challenges[vendor] = (this.challenges[vendor] ?? 0) + 1;
  }

  recordDuplicate(): void {
    this.dupCount++;
  }

  /** Per-page event (the dashboard's "recent crawls" feed). */
  emitCrawl(event: CrawlEvent): void {
    this.emit('crawl', event);
  }

  markFinished(): void {
    this.finishedAt ??= Date.now();
  }

  snapshot(extra: {
    queueDepth: number; inFlight: number; renderInFlight: number; renderQueued: number;
    domains: DomainRow[]; gate: GateStats;
  }): MetricsSnapshot {
    const now = this.finishedAt ?? Date.now();
    while (this.recentPageTimes.length && now - this.recentPageTimes[0] > RATE_WINDOW_MS) {
      this.recentPageTimes.shift();
    }
    const windowSec = Math.min(RATE_WINDOW_MS, now - this.startedAt) / 1000;
    const st = [...this.staticLatencies].sort((a, b) => a - b);
    const rt = [...this.renderLatencies].sort((a, b) => a - b);
    return {
      t: now,
      elapsedSec: (now - this.startedAt) / 1000,
      pagesPerSec: windowSec > 0 ? this.recentPageTimes.length / windowSec : 0,
      totalFetched: this.totalFetched,
      uniqueDomains: this.domainsFetched.size,
      staticCount: this.staticCount,
      renderCount: this.renderCount,
      renderFirstCount: this.renderFirstCount,
      escalations: { ...this.escalations },
      challenges: { ...this.challenges },
      statusHistogram: { ...this.statusHistogram },
      p50: percentile(st, 0.5),
      p99: percentile(st, 0.99),
      renderP50: percentile(rt, 0.5),
      renderP99: percentile(rt, 0.99),
      bytes: this.bytes,
      blockedSubrequests: this.blockedSubrequests,
      dupCount: this.dupCount,
      errors: this.errors,
      ...extra,
    };
  }
}

/** Nearest-rank percentile on a sorted array. */
function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1);
  return Math.round(sorted[Math.max(0, idx)]);
}
