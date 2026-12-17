/**
 * parse.ts — pull links and readable text out of HTML.
 *
 * cheerio parses HTML into a DOM tree you can query with CSS selectors
 * (jQuery-style), without running any JavaScript. That's exactly what a
 * static crawler sees: the HTML as the server sent it.
 */
import * as cheerio from 'cheerio';
import { Text, type AnyNode } from 'domhandler';
import { appendChild, replaceElement } from 'domutils';
import { canonicalize } from './canonicalize.js';
import { hashNormalized } from './dedup.js';
import type { Parsed } from './types.js';

export function parseHtml(html: string, pageUrl: string, parser: 'htmlparser2' | 'parse5' = 'htmlparser2'): Parsed {
  // `xml: { xmlMode: false }` = use htmlparser2 in HTML mode. See config.htmlParser for the trade-off.
  const $ = parser === 'htmlparser2'
    ? cheerio.load(html, { xml: { xmlMode: false, decodeEntities: true } })
    : cheerio.load(html);

  // <base href="..."> changes what relative links resolve against.
  let base = pageUrl;
  const baseHref = $('base[href]').attr('href');
  if (baseHref) {
    try { base = new URL(baseHref, pageUrl).toString(); } catch { /* keep pageUrl */ }
  }

  // <meta name="robots" content="nofollow"> = "don't follow links on this page".
  const metaRobots = ($('meta[name="robots" i]').attr('content') ?? '').toLowerCase();
  const nofollow = /\b(nofollow|none)\b/.test(metaRobots);

  const links = new Set<string>();
  if (!nofollow) {
    $('a[href]').each((_, el) => {
      const rel = ($(el).attr('rel') ?? '').toLowerCase();
      if (rel.includes('nofollow')) return; // per-link opt-out
      const url = canonicalize($(el).attr('href')!, base);
      if (url) links.add(url);
    });
  }

  // The page's preferred URL. If it differs from where we are, the site is
  // telling us this is a variant of another page.
  const canonicalHref = $('link[rel="canonical"]').attr('href');
  const canonical = canonicalHref ? canonicalize(canonicalHref, base) ?? undefined : undefined;

  const title = $('title').first().text().trim();

  // Client-side redirect, detectable WITHOUT a browser:
  //   <meta http-equiv="refresh" content="0; url=/new">
  //   <script>window.location.href = "https://..."</script>   (on an otherwise empty page)
  const clientRedirect = findClientRedirect($, html, base);

  // Strip non-content elements once, then measure.
  $('script, style, noscript, template, svg, iframe').remove();

  // `.text()` joins the text of every element with NOTHING in between, so
  // <h3>G2</h3><p>Trusted by 150+</p> became "G2Trusted by 150+". A browser
  // shows those on separate lines. Mark the boundaries where a reader sees a
  // break: append a space to block elements (and links/buttons, which are
  // usually separate items in menus and button rows), and turn <br> into a space.
  markTextBoundaries($.root()[0]);

  const clean = (t: string) => (t ? t.replace(/\s+/g, ' ').trim() : '');
  // All visible text: used to decide "is this page empty?" (escalation).
  const bodyText = clean($('body').text());

  // Main content: used for the content hash and storage. Drop page chrome,
  // then prefer <main> / a single <article> — but only if it holds a real
  // share of the page. (A product grid has 20 <article> cards; taking the
  // first one would capture a single product. That bug really happened.)
  $('nav, header, footer, aside, form').remove();
  const chromeless = clean($('body').text());
  const articles = $('article');
  const main = $('main').first();
  const roleMain = $('[role="main"]').first();
  const candidates = [
    main.length ? clean(main.text()) : '',
    roleMain.length ? clean(roleMain.text()) : '',
    articles.length === 1 ? clean(articles.text()) : '',
  ];
  const minShare = Math.max(200, 0.2 * chromeless.length);
  const contentText = candidates.find((t) => t.length >= minShare) ?? chromeless;

  return {
    title, links: [...links], contentText, contentHash: hashNormalized(contentText), // already whitespace-collapsed
    bodyTextLength: bodyText.length, canonical, nofollow, clientRedirect,
  };
}

/**
 * One pass over the raw DOM (domhandler nodes, which cheerio is built on),
 * appending a ' ' text node where a reader would see a break:
 *   - <br> becomes a space
 *   - after block elements, links and buttons (SEPARATED)
 *   - after any element directly followed by another element. Modern sites
 *     lay out INLINE elements as separate blocks with CSS (flexbox rows of
 *     <span>s: <span>G2</span><span>Rated…</span>). We can't see CSS, but
 *     element-followed-by-element with no text between is almost always two
 *     separate items. Words in a sentence are separated by text nodes, so
 *     "Super<b>bold</b> text" is unaffected.
 * Working on raw nodes instead of `$(el).append()` avoids creating a cheerio
 * wrapper per element (that version cost +26% parse time on real pages).
 */
function markTextBoundaries(root: AnyNode): void {
  const stack: AnyNode[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (!('children' in node)) continue;
    for (const child of [...node.children]) { // copy: we mutate while walking
      if (child.type !== 'tag') continue;
      if (child.name === 'br') {
        replaceElement(child, new Text(' '));
        continue;
      }
      stack.push(child);
      if (SEPARATED.has(child.name) || child.next?.type === 'tag') appendChild(child, new Text(' '));
    }
  }
}

/** Elements whose end a reader perceives as a break between pieces of text. */
const SEPARATED = new Set([
  'p', 'div', 'section', 'article', 'main', 'aside', 'header', 'footer', 'nav',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'thead', 'tbody', 'tr', 'td', 'th', 'caption', 'blockquote', 'pre',
  'figure', 'figcaption', 'form', 'fieldset', 'legend', 'label', 'button', 'a',
  'option', 'address', 'details', 'summary', 'hr',
]);

const JS_REDIRECT = /^\s*(?:window\.|document\.|self\.|top\.)?location(?:\.href)?\s*=\s*["']([^"']+)["']\s*;?\s*$/;

function findClientRedirect($: cheerio.CheerioAPI, html: string, base: string): string | undefined {
  const refresh = $('meta[http-equiv="refresh" i]').attr('content');
  const m = refresh && /url\s*=\s*['"]?([^'";]+)/i.exec(refresh);
  if (m) return canonicalize(m[1], base) ?? undefined;

  // Only trust a JS redirect if the page is basically nothing but that script.
  if (html.length < 2000) {
    for (const el of $('script:not([src])').toArray()) {
      const js = JS_REDIRECT.exec($(el).text());
      if (js) return canonicalize(js[1], base) ?? undefined;
    }
  }
  return undefined;
}
