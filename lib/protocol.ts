/**
 * protocol.ts — copy of the crawler's message types (source of truth: ../../src/protocol.ts,
 * ../../src/metrics.ts, ../../src/politeness.ts). Keep the two in sync.
 *
 * Why a copy instead of an import? The dashboard is a separate app with its
 * own build; importing files from outside its root complicates bundling. In
 * a bigger project you'd publish a shared `@crawlscope/protocol` package.
 */

export type CrawlStatus = 'idle' | 'running' | 'stopping' | 'done';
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
  pagesPerSec: number;
  totalFetched: number;
  queueDepth: number;
  inFlight: number;
  uniqueDomains: number;
  staticCount: number;
  renderCount: number;
  renderFirstCount: number;
  renderInFlight: number;
  renderQueued: number;
  escalations: Record<string, number>;
  challenges: Record<string, number>;
  statusHistogram: Record<string, number>;
  p50: number;
  p99: number;
  renderP50: number;
  renderP99: number;
  bytes: number;
  blockedSubrequests: number;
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
  escalated?: string;
  challenge?: string;
  error?: string;
}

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
  | { type: 'hello'; meta: CrawlMeta | null; status: CrawlStatus; canControl: boolean;
      snapshot: MetricsSnapshot | null; series: SeriesPoint[]; events: CrawlEvent[] }
  | { type: 'snapshot'; status: CrawlStatus; snapshot: MetricsSnapshot }
  | { type: 'point'; point: SeriesPoint }
  | { type: 'events'; events: CrawlEvent[]; dropped: number };
