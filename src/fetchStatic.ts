/**
 * fetchStatic.ts — plain HTTP fetching (tier 1; the browser tier comes later).
 *
 * Most pages don't need a browser: one HTTP GET returns the full HTML. That
 * costs ~1/50th of a headless-browser render, so a big crawler always tries
 * this first and only escalates to Playwright when the HTML looks empty.
 */
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { fetch, type Response } from 'undici';
import type { CrawlConfig } from './config.js';
import { OriginPool } from './originPool.js';
import type { FetchResult } from './types.js';

/**
 * DNS cache. Node's dns.lookup() calls the OS resolver on libuv's thread
 * pool, which has only 4 threads by default. A crawler resolving thousands of
 * hostnames can queue up behind those 4 threads. Caching answers (5 min here)
 * means each hostname is resolved once, not once per request.
 * Also: hostnames ending in cfg.devHostSuffix (e.g. ".bench.test") resolve
 * to 127.0.0.1, so the synthetic web needs no /etc/hosts edits.
 */
const DNS_TTL_MS = 5 * 60_000;
const dnsCache = new Map<string, { addresses: LookupAddress[]; expires: number }>();
export const dnsStats = { hits: 0, misses: 0 };

type LookupCb = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

function makeLookup(devHostSuffix: string | null) {
  return (hostname: string, options: { all?: boolean }, cb: LookupCb) => {
    const answer = (addresses: LookupAddress[]) =>
      options.all ? cb(null, addresses) : cb(null, addresses[0].address, addresses[0].family);

    if (devHostSuffix && hostname.endsWith(devHostSuffix)) return answer([{ address: '127.0.0.1', family: 4 }]);

    const hit = dnsCache.get(hostname);
    if (hit && hit.expires > Date.now()) {
      dnsStats.hits++;
      return answer(hit.addresses);
    }
    dnsStats.misses++;
    dnsLookup(hostname, { all: true }, (err, addresses) => {
      if (err || !addresses.length) return cb(err ?? Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }), []);
      dnsCache.set(hostname, { addresses, expires: Date.now() + DNS_TTL_MS });
      answer(addresses);
    });
  };
}

/**
 * Shared connection pools, one per origin. Opening a TCP + TLS connection
 * costs several round trips; keep-alive lets consecutive requests to the
 * same host reuse an open socket. `connections` caps sockets per origin.
 * (Why our own OriginPool instead of undici's Agent: see originPool.ts.)
 */
let agent: OriginPool | null = null;
function getAgent(cfg: CrawlConfig): OriginPool {
  agent ??= new OriginPool({
    keepAliveTimeout: 10_000,
    // One socket per allowed concurrent request. With `connections: 4` a pool
    // could open a 2nd socket whenever the 1st hadn't been returned yet: the
    // benchmark showed ~16k open sockets for ~9k sites, pinned against the
    // OS's 16,384 ephemeral ports. Sockets ≈ active sites is the right budget
    // (and a polite bot shouldn't hold idle extra connections to a server).
    connections: Math.max(1, cfg.perDomainConcurrency),
    connect: { timeout: 10_000, lookup: makeLookup(cfg.devHostSuffix) as never },
  });
  return agent;
}

/** How many origins currently have a pool (a health metric for many-domain crawls). */
export const openOrigins = () => agent?.size ?? 0;

/** Statuses anti-bot systems typically answer with. */
const BLOCKING_STATUSES = new Set([401, 403, 429, 503]);

export async function fetchStatic(url: string, cfg: CrawlConfig): Promise<FetchResult> {
  const start = performance.now();

  const res = await fetch(url, {
    dispatcher: getAgent(cfg),
    // 'manual' = don't follow redirects ourselves. We hand the Location back
    // to the scheduler so the target goes through dedup, robots.txt and the
    // per-domain rate limit like any other URL. (Redirects are just links.)
    redirect: 'manual',
    signal: AbortSignal.timeout(cfg.requestTimeoutMs),
    headers: {
      'user-agent': cfg.userAgent,
      accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
      'accept-language': 'en',
      // undici adds accept-encoding (gzip/br) and decompresses for us.
    },
  });

  const contentType = res.headers.get('content-type') ?? '';
  const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
  const headers = Object.fromEntries(res.headers); // Headers → plain object (names already lowercase)
  const base = { url, finalUrl: res.url || url, status: res.status, headers, contentType, renderedWithJs: false, retryAfterMs };

  // 3xx with a Location header → report it; don't download a body.
  const location = res.headers.get('location');
  if (res.status >= 300 && res.status < 400 && location) {
    await res.body?.cancel();
    return {
      ...base, html: '', bytes: 0, truncated: false,
      latencyMs: performance.now() - start,
      redirectTo: new URL(location, url).toString(),
    };
  }

  // Only download bodies we can use: 2xx HTML, plus a small slice of
  // 403/429/503 HTML so anti-bot detection can look for challenge pages.
  const isHtml = /text\/html|application\/xhtml\+xml/i.test(contentType);
  const mightBeChallenge = isHtml && BLOCKING_STATUSES.has(res.status);
  if (!(res.ok && isHtml) && !mightBeChallenge) {
    await res.body?.cancel(); // closes the stream so the socket can be reused
    return { ...base, html: '', bytes: 0, truncated: false, latencyMs: performance.now() - start };
  }

  const cap = res.ok ? cfg.maxBodyBytes : 64 * 1024;
  const { text, bytes, truncated } = await readCapped(res.body, cap, charsetOf(contentType));
  return { ...base, html: text, bytes, truncated, latencyMs: performance.now() - start };
}

/**
 * Read a response body chunk by chunk, stopping at `maxBytes`. Never trust a
 * server to send a reasonable amount of data — a misconfigured endpoint can
 * stream forever.
 */
async function readCapped(
  body: Response['body'],
  maxBytes: number,
  charset: string,
): Promise<{ text: string; bytes: number; truncated: boolean }> {
  if (!body) return { text: '', bytes: 0, truncated: false };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset);
  } catch {
    decoder = new TextDecoder('utf-8'); // unknown charset label
  }
  return { text: decoder.decode(Buffer.concat(chunks)), bytes, truncated };
}

/** "text/html; charset=ISO-8859-1" → "iso-8859-1" (default utf-8). */
function charsetOf(contentType: string): string {
  const m = /charset=["']?([\w-]+)/i.exec(contentType);
  return m ? m[1].toLowerCase() : 'utf-8';
}

/**
 * Retry-After can be seconds ("120") or an HTTP date. Returns ms, capped at
 * 10 minutes so a silly value can't park a domain forever.
 */
export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const MAX = 10 * 60 * 1000;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.min(MAX, Math.max(0, secs * 1000));
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.min(MAX, Math.max(0, date - Date.now()));
  return undefined;
}

/**
 * Fetch robots.txt. Unlike pages, we DO follow redirects here (RFC 9309 says
 * crawlers should follow at least 5). Returns status + body.
 */
export async function fetchRobotsTxt(
  origin: string,
  cfg: CrawlConfig,
): Promise<{ status: number; body: string }> {
  const res = await fetch(`${origin}/robots.txt`, {
    dispatcher: getAgent(cfg),
    redirect: 'follow',
    signal: AbortSignal.timeout(cfg.requestTimeoutMs),
    headers: { 'user-agent': cfg.userAgent },
  });
  if (!res.ok) {
    await res.body?.cancel();
    return { status: res.status, body: '' };
  }
  // robots.txt is tiny; 500 KiB is the RFC's suggested minimum parse limit.
  const { text } = await readCapped(res.body, 500 * 1024, 'utf-8');
  return { status: res.status, body: text };
}
