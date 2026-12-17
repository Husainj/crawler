/**
 * config.ts — every tunable knob in one place.
 *
 * Keeping config centralized means the rest of the code never hard-codes a
 * number like "1000ms". When you want to experiment ("what if per-domain
 * concurrency were 2?"), you change it here or pass a CLI flag.
 */

export interface CrawlConfig {
  /** Sent with every request. Polite bots identify themselves + give a contact URL. */
  userAgent: string;
  /** The token robots.txt rules are matched against (the "product" part of the UA). */
  robotsToken: string;

  /** Stop after dispatching this many page fetches. */
  maxPages: number;
  /** Seeds are depth 0, links found on them are depth 1, and so on. */
  maxDepth: number;
  /** Never enqueue more than this many URLs from one domain (keeps coverage broad). */
  maxPagesPerDomain: number;
  /** Hard cap on frontier size so memory stays bounded. */
  maxQueueSize: number;

  /** How many fetches can be in flight across ALL domains at once. */
  globalConcurrency: number;
  /** How many fetches can be in flight to ONE domain at once (politeness). */
  perDomainConcurrency: number;
  /** Gap between requests to the same domain if robots.txt doesn't ask for more. */
  defaultCrawlDelayMs: number;

  requestTimeoutMs: number;
  /** Don't download more than this per page (protects against huge/infinite responses). */
  maxBodyBytes: number;
  /** A redirect chain longer than this is abandoned. */
  maxRedirects: number;
  /** How long a fetched robots.txt is trusted before re-fetching (24h is the norm). */
  robotsCacheTtlMs: number;
  /** Retry a URL this many times after 429/503/network errors. */
  maxRetries: number;
  /** Upper bound on the adaptive-backoff multiplier. */
  maxBackoffFactor: number;

  /** Only follow links whose host is one of the seed hosts (the "allowlist"). */
  stayOnSeedDomains: boolean;
  /** Where crawled pages are written, one JSON object per line. */
  outputFile: string;

  // ---- Render tier (Phase 2) ----
  /** Allow escalating JS-heavy pages to headless Chromium. */
  renderEnabled: boolean;
  /** Max pages rendering at once. Each render is a whole browser tab (~50-100 MB RAM). */
  renderConcurrency: number;
  /** Hard timeout for page.goto(). */
  renderTimeoutMs: number;
  /** After DOMContentLoaded, wait up to this long for the network to go quiet. */
  renderIdleMs: number;
  /** A page with less visible text than this (and scripts) counts as "empty". */
  minStaticTextChars: number;
  /** After this many pages from a domain, if most needed rendering, skip the static fetch. */
  renderAffinityMinSamples: number;
  renderAffinityRatio: number;

  // ---- Benchmarking / sharding (Phase 4) ----
  /** Hostnames ending in this resolve to 127.0.0.1 (for the synthetic web). */
  devHostSuffix: string | null;
  /**
   * 'htmlparser2': fast and forgiving, ~2× faster here (default).
   * 'parse5': follows the HTML spec exactly, so broken markup parses the way a browser would.
   */
  htmlParser: 'htmlparser2' | 'parse5';
  /**
   * Cluster mode: when the local queue is empty, keep waiting instead of
   * finishing, because a peer shard may still hand us URLs. The cluster
   * launcher decides when the whole crawl is over.
   */
  waitForWork: boolean;
}

export const defaultConfig: CrawlConfig = {
  userAgent: 'CrawlscopeBot/0.1 (+https://github.com/Husainj/crawler)',
  robotsToken: 'CrawlscopeBot',

  maxPages: 300,
  maxDepth: 3,
  maxPagesPerDomain: 100,
  maxQueueSize: 100_000,

  globalConcurrency: 16,
  perDomainConcurrency: 1,
  defaultCrawlDelayMs: 1000,

  requestTimeoutMs: 15_000,
  maxBodyBytes: 5 * 1024 * 1024,
  maxRedirects: 5,
  robotsCacheTtlMs: 24 * 60 * 60 * 1000,
  maxRetries: 2,
  maxBackoffFactor: 64,

  stayOnSeedDomains: true,
  outputFile: 'data/pages.jsonl',

  renderEnabled: true,
  renderConcurrency: 2,
  renderTimeoutMs: 20_000,
  renderIdleMs: 3_000,
  minStaticTextChars: 200,
  renderAffinityMinSamples: 4,
  renderAffinityRatio: 0.75,

  devHostSuffix: null,
  htmlParser: 'htmlparser2',
  waitForWork: false,
};
