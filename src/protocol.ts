/**
 * protocol.ts — the messages the crawler sends to the dashboard over WebSocket.
 *
 * Writing the protocol down as types is the contract between two programs.
 * The dashboard keeps a copy in dashboard/lib/protocol.ts. If you change this
 * file, change that one too.
 *
 * Every message is JSON: { type, ...payload }. A "discriminated union" on
 * `type` lets TypeScript narrow the payload in a switch statement.
 */
import type { CrawlEvent, MetricsSnapshot } from './metrics.js';

/** 'idle' = service mode, no crawl started yet. */
export type CrawlStatus = 'idle' | 'running' | 'stopping' | 'done';

/** One point on the time-series charts, sampled once per second. */
export interface SeriesPoint {
  t: number;
  elapsedSec: number;
  pagesPerSec: number;
  totalFetched: number;
  uniqueDomains: number;
  queueDepth: number;
  staticCount: number;
  renderCount: number;
  errors: number;
  p50: number;
  renderP50: number;
}

export interface CrawlMeta {
  startedAt: number;
  seeds: string[];
  maxPages: number;
  globalConcurrency: number;
  perDomainConcurrency: number;
  defaultCrawlDelayMs: number;
  renderEnabled: boolean;
  renderConcurrency: number;
  userAgent: string;
  stayOnSeedDomains: boolean;
  outputFile: string;
}

export type ServerMessage =
  /**
   * Sent on connect (everything a late-joining dashboard needs to catch up)
   * and again whenever a new crawl starts (resets every dashboard's view).
   * meta/snapshot are null while the service is idle. canControl = the
   * dashboard may start/stop crawls (service mode, `npm run app`).
   */
  | { type: 'hello'; meta: CrawlMeta | null; status: CrawlStatus; canControl: boolean;
      snapshot: MetricsSnapshot | null; series: SeriesPoint[]; events: CrawlEvent[] }
  /** Full current state, every 500ms. */
  | { type: 'snapshot'; status: CrawlStatus; snapshot: MetricsSnapshot }
  /** A new time-series point, every 1s. */
  | { type: 'point'; point: SeriesPoint }
  /** Per-page events since the last batch, every 250ms. */
  | { type: 'events'; events: CrawlEvent[]; dropped: number };
