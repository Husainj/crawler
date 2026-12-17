/**
 * parseBench.ts — how much CPU does one page cost? (synthetic vs. real HTML)
 *   npx tsx scripts/parseBench.ts <dir-of-.html-files>
 *
 * Parsing is the crawler's main CPU cost, and it grows with page size. The
 * synthetic web's pages are ~5 KB; real pages are often 30× bigger. This
 * times parseHtml() (both parsers) on each file so the scaling projection
 * uses a measured per-page cost instead of a guess.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseHtml } from '../src/parse.js';

const dir = process.argv[2];
if (!dir) throw new Error('usage: parseBench.ts <dir-of-.html-files>');

function time(html: string, url: string, parser: 'htmlparser2' | 'parse5'): number {
  for (let i = 0; i < 5; i++) parseHtml(html, url, parser); // warm up the JIT
  const runs = 30;
  const start = performance.now();
  for (let i = 0; i < runs; i++) parseHtml(html, url, parser);
  return (performance.now() - start) / runs;
}

// One synthetic page, shaped like test/syntheticWeb.ts output.
const words = Array.from({ length: 600 }, (_, i) => ['crawler', 'frontier', 'politeness', 'shard'][i % 4]).join(' ');
const synthetic = `<!doctype html><html><head><title>Site 1 page 1</title></head><body><nav><a href="/p/0">home</a></nav>` +
  `<main><h1>Site 1</h1><p>${words}</p>${Array.from({ length: 10 }, (_, i) => `<a href="/p/${i}">x</a>`).join(' ')}</main></body></html>`;

const rows: Array<[string, number, number, number]> = [['synthetic', synthetic.length, time(synthetic, 'http://d1.bench.test/p/1', 'htmlparser2'), time(synthetic, 'http://d1.bench.test/p/1', 'parse5')]];
for (const f of readdirSync(dir).filter((x) => x.endsWith('.html'))) {
  const html = readFileSync(join(dir, f), 'utf8');
  rows.push([f.replace(/\.html$/, ''), html.length, time(html, 'https://example.com/', 'htmlparser2'), time(html, 'https://example.com/', 'parse5')]);
}

console.log('page'.padEnd(42), 'KB'.padStart(6), 'htmlparser2 ms'.padStart(15), 'parse5 ms'.padStart(10));
for (const [name, len, h2, p5] of rows) {
  console.log(name.slice(0, 42).padEnd(42), (len / 1024).toFixed(0).padStart(6), h2.toFixed(2).padStart(15), p5.toFixed(2).padStart(10));
}
const real = rows.slice(1);
const avg = (i: 1 | 2 | 3) => real.reduce((n, r) => n + r[i], 0) / real.length;
console.log(`\nreal pages: avg ${(avg(1) / 1024).toFixed(0)} KB, htmlparser2 ${avg(2).toFixed(2)} ms/page ` +
  `(${(avg(2) / rows[0][2]).toFixed(0)}× synthetic), parse5 ${avg(3).toFixed(2)} ms/page`);
