/**
 * antibot.ts — recognize "prove you're human" / bot-challenge pages.
 *
 * Sites use bot-management services (Cloudflare, Akamai, DataDome, HUMAN/
 * PerimeterX...) that answer suspected bots with a challenge page instead of
 * content. Those pages are easy to misread as real content: a crawler that
 * doesn't detect them stores thousands of identical "Just a moment..." pages.
 *
 * OUR POLICY: detect, then back off. We never try to evade: no faking a
 * browser User-Agent, no "stealth" plugins, no CAPTCHA solving, no proxy
 * rotation. A challenge means the site owner doesn't want automated traffic
 * right now, and respecting that is part of politeness.
 */

export interface ChallengeVerdict {
  vendor: string;    // "cloudflare", "akamai", "captcha", ...
  evidence: string;  // what matched, for logs/dashboard
}

/** Strong signatures: these only appear on challenge/block pages. */
const STRONG: Array<[vendor: string, re: RegExp]> = [
  ['cloudflare', /<title>\s*Just a moment\.\.\.\s*<\/title>/i],
  ['cloudflare', /cf-chl-|cf_chl_opt|\/cdn-cgi\/challenge-platform\//i],
  ['cloudflare', /<title>\s*Attention Required! \| Cloudflare\s*<\/title>/i],
  ['datadome', /captcha-delivery\.com|geo\.captcha-delivery/i],
  ['perimeterx', /px-captcha|_pxCaptcha|perimeterx\.net/i],
  ['akamai', /<title>\s*Access Denied\s*<\/title>[\s\S]{0,2000}Reference\s*#[\d.a-f]+/i],
];

/**
 * Weak signatures: CAPTCHA widgets and "are you human" wording ALSO appear on
 * legit pages (a contact form with reCAPTCHA). Only count them when the
 * response is a blocking status or the page has almost no other text.
 */
const WEAK: Array<[vendor: string, re: RegExp]> = [
  ['captcha', /class=["'][^"']*\b(?:g-recaptcha|h-captcha|cf-turnstile)\b/i],
  ['captcha', /(?:www\.google\.com\/recaptcha|hcaptcha\.com\/1\/api|challenges\.cloudflare\.com\/turnstile)/i],
  ['generic', /verify (?:that )?you are (?:a )?human|are you a robot|unusual traffic from your (?:computer|network)|automated (?:queries|requests)/i],
];

const BLOCKING = new Set([401, 403, 429, 503]);

export function detectChallenge(status: number, headers: Record<string, string>, html: string): ChallengeVerdict | null {
  // Headers are the cheapest and most reliable signal.
  if (headers['cf-mitigated'] === 'challenge') return { vendor: 'cloudflare', evidence: 'cf-mitigated: challenge' };
  if (headers['x-datadome'] || headers['x-dd-b']) return { vendor: 'datadome', evidence: 'x-datadome header' };

  if (!html) return null;

  for (const [vendor, re] of STRONG) {
    const m = re.exec(html);
    if (m) return { vendor, evidence: m[0].slice(0, 80) };
  }

  // Search for a weak signature first; only if one matches do we pay for
  // measuring the page's text (three regex passes over the whole document).
  // Almost no page has a CAPTCHA, so this check is usually skipped entirely.
  for (const [vendor, re] of WEAK) {
    const m = re.exec(html);
    if (m && (BLOCKING.has(status) || roughTextLength(html) < 500)) return { vendor, evidence: m[0].slice(0, 80) };
  }
  return null;
}

/** Visible-ish text length without a full parse: strip scripts/styles/tags. */
function roughTextLength(html: string): number {
  return html
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;
}
