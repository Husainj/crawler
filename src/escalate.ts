/**
 * escalate.ts — decide whether a statically-fetched page needs a real browser.
 *
 * Rendering costs ~20-50× a static fetch (CPU, RAM, time, and extra requests
 * to the site). So the default is: DON'T render. Escalate only when the
 * static HTML is clearly a shell that JavaScript fills in later.
 *
 * The trap to avoid: modern frameworks (Next.js, Nuxt, SvelteKit) usually
 * render on the SERVER. Their HTML contains framework markers like
 * __NEXT_DATA__ AND the full content. Marker alone ≠ needs rendering.
 * So every rule below combines "looks like a JS app" with "but has little text".
 */
import type { CrawlConfig } from './config.js';
import type { Parsed } from './types.js';

export interface JsSignals {
  textLength: number;     // ALL visible text on the page (from the parser)
  linkCount: number;
  scriptCount: number;    // <script> tags
  inlineScriptRatio: number; // fraction of the HTML that is inline <script> code
  markers: string[];      // framework fingerprints found
  noscriptWarning: boolean;
}

export interface EscalationDecision {
  render: boolean;
  reason: string | null;  // short label, shown on the dashboard
  signals: JsSignals;
}

/** Fingerprints of client-side frameworks / app shells. */
const MARKERS: Array<[string, RegExp]> = [
  ['empty-mount', /<div[^>]+id=["'](?:root|app|__next|__nuxt|svelte|main-app)["'][^>]*>\s*<\/div>/i],
  ['next', /id=["']__NEXT_DATA__["']|self\.__next_f/],
  ['nuxt', /window\.__NUXT__|id=["']__NUXT_DATA__["']/],
  ['angular', /\sng-version=|\sng-app[\s=>]/],
  ['react', /data-reactroot|react-dom/],
  ['vue', /data-server-rendered|data-v-app/],
];

const NOSCRIPT_WARNING = /<noscript[^>]*>[\s\S]{0,600}?(?:enable|turn on|requires?)\s+javascript/i;

export function analyzeForJs(html: string, parsed: Parsed): JsSignals {
  const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? [];
  const inlineScriptChars = scripts.reduce((n, s) => n + s.length, 0);
  return {
    textLength: parsed.bodyTextLength,
    linkCount: parsed.links.length,
    scriptCount: scripts.length,
    inlineScriptRatio: html.length ? inlineScriptChars / html.length : 0,
    markers: MARKERS.filter(([, re]) => re.test(html)).map(([name]) => name),
    noscriptWarning: NOSCRIPT_WARNING.test(html),
  };
}

export function decideRender(html: string, parsed: Parsed, cfg: CrawlConfig): EscalationDecision {
  const s = analyzeForJs(html, parsed);
  const decide = (reason: string | null) => ({ render: reason !== null, reason, signals: s });

  // 1. (Almost) no text but there IS JavaScript → the content must come from JS.
  //    (No text and no scripts = a genuinely tiny page; a browser won't help.)
  if (s.textLength < cfg.minStaticTextChars && s.scriptCount > 0) return decide('empty-body');

  // 2. An empty <div id="root"></div>-style mount point with thin text.
  if (s.markers.includes('empty-mount') && s.textLength < 1000) return decide('spa-shell');

  // 3. The page literally says "please enable JavaScript" and has thin text.
  if (s.noscriptWarning && s.textLength < 1500) return decide('noscript-warning');

  // 4. Mostly inline script, little text, almost no links → probably hydrating from JSON.
  if (s.inlineScriptRatio > 0.6 && s.textLength < 1500 && s.linkCount < 5) return decide('script-heavy');

  return decide(null);
}
