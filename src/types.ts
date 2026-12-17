/**
 * types.ts — the shapes of data that flow through the crawler.
 *
 * Reading these first is the fastest way to understand the system:
 *   CrawlTask  → what's waiting in the frontier
 *   FetchResult → what the fetcher returns
 *   Parsed     → what the parser extracts from HTML
 */

/** One URL waiting to be crawled. */
export interface CrawlTask {
  url: string;          // already canonicalized
  domain: string;       // hostname, used as the politeness key
  depth: number;        // link distance from a seed
  priority: number;     // higher = crawl sooner
  discoveredAt: number; // ms timestamp
  retries: number;      // how many times we've retried after 429/503/errors
  redirects: number;    // how many redirect hops led here
}

export interface FetchResult {
  url: string;
  finalUrl: string;
  status: number;
  headers: Record<string, string>; // lowercase names; used for anti-bot detection
  contentType: string;
  html: string;           // empty if not HTML or not 2xx
  latencyMs: number;
  bytes: number;
  truncated: boolean;     // body exceeded maxBodyBytes
  renderedWithJs: boolean;
  redirectTo?: string;    // set when the server answered 3xx + Location
  retryAfterMs?: number;  // parsed Retry-After header, if present
  // Render tier only (what the browser did while loading the page):
  subrequests?: number;      // requests the page triggered (JS, CSS, XHR...)
  sameSiteRequests?: number; // ...of which went to the same host (counts against politeness)
  blockedRequests?: number;  // images/fonts/media we refused via CDP
}

export interface Parsed {
  title: string;
  links: string[];        // canonicalized absolute URLs
  contentText: string;    // main visible text
  contentHash: string;    // hash of normalized text, for duplicate detection
  bodyTextLength: number; // ALL visible text (incl. nav/footer); "is this page empty?"
  canonical?: string;     // <link rel="canonical"> target, canonicalized
  nofollow: boolean;      // <meta name="robots" content="nofollow">
  clientRedirect?: string; // meta-refresh or trivial location= script target
}

/** What happened when we fetched a task; used by politeness to adapt. */
export interface FetchOutcome {
  status?: number;        // undefined means network error/timeout
  retryAfterMs?: number;
  retryable: boolean;     // worth re-queuing? (429/503/network error). Scheduler enforces maxRetries.
}
