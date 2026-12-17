/**
 * syntheticWeb.ts — one local server that pretends to be thousands of websites.
 *
 * Why: on the real web, politeness caps each site at ~1 page/s, so a crawl of
 * 12 sites can never exceed ~12 pages/s no matter how fast the machine is.
 * To measure what ONE NODE can actually do, we need enough domains that
 * politeness stops being the bottleneck. Hence: d0.bench.test … d4999.bench.test,
 * all served from here. The crawler maps *.bench.test to 127.0.0.1 itself
 * (see devHostSuffix in config.ts); no /etc/hosts changes needed.
 *
 * Every page is deterministic (same host + path → same content), has ~4 KB
 * of text, links to more pages on the same site AND to other sites, and is
 * served after a random 50–250 ms delay to mimic real server latency.
 *
 *   npm run synthetic -- [--domains 5000] [--min-ms 50] [--max-ms 250] [--workers 4]
 *
 * --workers N uses Node's built-in `cluster` module: N processes share one
 * listening port and the OS spreads connections across them, so the fake
 * web can keep up with a multi-shard crawler.
 */
import cluster from 'node:cluster';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';

const { values: a } = parseArgs({
  options: {
    port: { type: 'string', default: '4400' },
    domains: { type: 'string', default: '5000' },
    'min-ms': { type: 'string', default: '50' },
    'max-ms': { type: 'string', default: '250' },
    workers: { type: 'string', default: '1' },
  },
});
const WORKERS = Number(a.workers);
const PORT = Number(a.port);
const DOMAINS = Number(a.domains);
const MIN_MS = Number(a['min-ms']);
const MAX_MS = Number(a['max-ms']);
const PAGES_PER_SITE = 60;

/** Tiny deterministic PRNG (mulberry32): same seed → same sequence. */
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

const WORDS = ('crawler frontier politeness robots token bucket heap bloom filter shard domain latency ' +
  'render static parse canonical duplicate queue schedule priority coverage throughput backoff retry ' +
  'index search engine page link anchor content signal network socket stream buffer hash ring').split(' ');

let lastReport = Date.now();
function printReport({ requests: r, connections: c }: { requests: number; connections: number }) {
  const now = Date.now();
  const secs = (now - lastReport) / 1000;
  lastReport = now;
  if (r) console.log(`  serving ${(r / secs).toFixed(0)} req/s, ${(c / secs).toFixed(0)} new connections/s`);
}

if (cluster.isPrimary && WORKERS > 1) {
  console.log(`synthetic web: ${DOMAINS} sites on port ${PORT}, latency ${MIN_MS}-${MAX_MS} ms, ${WORKERS} worker processes`);
  const totals = { requests: 0, connections: 0 };
  for (let i = 0; i < WORKERS; i++) {
    cluster.fork().on('message', (m: { requests: number; connections: number }) => {
      totals.requests += m.requests;
      totals.connections += m.connections;
    });
  }
  setInterval(() => {
    printReport(totals);
    totals.requests = 0;
    totals.connections = 0;
  }, 5000);
} else {
  if (WORKERS === 1) console.log(`synthetic web: ${DOMAINS} sites on port ${PORT}, latency ${MIN_MS}-${MAX_MS} ms`);
  serve();
}

function serve() {
  let requests = 0;
  let connections = 0; // NEW TCP connections; with keep-alive working this stays low

  const server = createServer((req, res) => {
    requests++;
    const host = (req.headers.host ?? '').split(':')[0];
    const m = /^d(\d+)\.bench\.test$/.exec(host);
    const url = req.url ?? '/';

    const reply = (status: number, type: string, body: string) => {
      const delay = MIN_MS + Math.random() * (MAX_MS - MIN_MS);
      setTimeout(() => {
        res.writeHead(status, { 'content-type': type });
        res.end(body);
      }, delay);
    };

    if (!m) return reply(404, 'text/plain', 'unknown host');
    const site = Number(m[1]);
    if (url === '/robots.txt') return reply(200, 'text/plain', 'User-agent: *\nAllow: /\n');

    const pm = /^\/p\/(\d+)$/.exec(url);
    if (!pm || Number(pm[1]) >= PAGES_PER_SITE) return reply(404, 'text/html', '<html><body>Not found</body></html>');
    const n = Number(pm[1]);

    const r = rng(hashStr(`${host}${url}`));
    const words: string[] = [];
    for (let i = 0; i < 600; i++) words.push(WORDS[Math.floor(r() * WORDS.length)]);
    const links: string[] = [];
    for (let i = 1; i <= 4; i++) links.push(`/p/${(n + i) % PAGES_PER_SITE}`);                         // same site
    for (let i = 0; i < 6; i++) links.push(`http://d${Math.floor(r() * DOMAINS)}.bench.test:${PORT}/p/0`); // other sites

    reply(200, 'text/html; charset=utf-8',
      `<!doctype html><html><head><title>Site ${site} page ${n}</title></head><body>` +
      `<nav><a href="/p/0">home</a></nav><main><h1>Site ${site}, page ${n}</h1><p>${words.join(' ')}</p>` +
      links.map((l) => `<a href="${l}">${l}</a>`).join(' ') + `</main></body></html>`);
  });
  server.on('connection', () => connections++);
  // Node's default is 5 s, much shorter than typical production servers
  // (nginx 75 s, most CDNs ~60 s). With 5,000 sites each revisited every few
  // seconds, a 5 s timeout forces a new TCP connection on almost every request.
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000; // must exceed keepAliveTimeout
  server.listen(PORT, '127.0.0.1');

  // Each worker reports its counts to the primary, which prints the totals.
  setInterval(() => {
    const report = { requests, connections };
    requests = 0;
    connections = 0;
    if (process.send) process.send(report);
    else printReport(report);
  }, 5000);

}
