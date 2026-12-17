/**
 * canonicalize.ts — turn many spellings of a URL into ONE string.
 *
 * These all point at the same page:
 *   HTTPS://Example.com:443/a//b?utm_source=x&b=2&a=1#section
 *   https://example.com/a/b?a=1&b=2
 * If we stored them as different strings we'd crawl the page twice. So before
 * a URL touches the dedup set or the frontier, it goes through canonicalize().
 */

/** Query params that only track marketing clicks; they never change content. */
const TRACKING_PARAMS = new Set([
  'gclid', 'fbclid', 'msclkid', 'dclid', 'yclid', 'igshid',
  'mc_cid', 'mc_eid', '_ga', '_gl', 'ref_src',
]);

/** File types that are never HTML pages — skip them before wasting a request. */
const NON_HTML_EXT =
  /\.(jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|pdf|zip|gz|tgz|bz2|xz|rar|7z|tar|mp3|mp4|m4a|wav|ogg|avi|mov|mkv|webm|css|js|mjs|json|xml|rss|atom|woff2?|ttf|eot|otf|exe|dmg|pkg|apk|iso|bin|csv|tsv|xlsx?|docx?|pptx?)$/i;

/**
 * Returns the canonical form of `raw` (resolved against `base` if relative),
 * or null if it isn't a crawlable http(s) URL.
 */
export function canonicalize(raw: string, base?: string): string | null {
  let u: URL;
  try {
    // The WHATWG URL parser already does a lot for us: lowercases the scheme
    // and host, drops default ports (:80 for http, :443 for https), resolves
    // "../" segments, and percent-encodes odd characters.
    u = new URL(raw.trim(), base);
  } catch {
    return null; // unparseable garbage like "http://"
  }

  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null; // mailto:, javascript:, ftp:...

  u.hash = '';                 // #fragments are client-side only; same document
  u.username = '';             // never carry credentials around
  u.password = '';
  if (u.hostname.endsWith('.')) u.hostname = u.hostname.slice(0, -1); // "example.com." == "example.com"

  u.pathname = u.pathname.replace(/\/{2,}/g, '/'); // "/a//b" → "/a/b"

  // Drop tracking params, then sort the rest so ?b=2&a=1 == ?a=1&b=2.
  const kept = [...u.searchParams].filter(([key]) => {
    const k = key.toLowerCase();
    return !k.startsWith('utm_') && !TRACKING_PARAMS.has(k);
  });
  kept.sort(([ka, va], [kb, vb]) => (ka < kb ? -1 : ka > kb ? 1 : va < vb ? -1 : va > vb ? 1 : 0));
  u.search = new URLSearchParams(kept).toString(); // empty string removes the "?"

  return u.toString();
}

/** Cheap pre-filter: does this URL's path look like it could be an HTML page? */
export function looksLikeHtml(url: string): boolean {
  return !NON_HTML_EXT.test(new URL(url).pathname);
}

/**
 * The politeness key. We use the hostname, so "docs.python.org" and
 * "www.python.org" get separate rate limits. (A bigger crawler might group by
 * registrable domain or by server IP instead — see docs.)
 */
export function domainOf(url: string): string {
  return new URL(url).hostname;
}
