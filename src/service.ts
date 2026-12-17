/**
 * service.ts — the crawler as a long-running service the dashboard controls.
 *
 *   npm run serve        # just the service (port 4000)
 *   npm run app          # service + dashboard together → open http://localhost:3000
 *
 * Instead of "run one crawl and exit" (index.ts), this process sits idle
 * until the dashboard sends POST /crawl {url, maxPages, ...}. It then builds
 * a fresh Engine for that crawl and streams it over the same WebSocket.
 * One crawl at a time; POST /stop ends the current one gracefully, and
 * POST /reset clears a finished crawl so the dashboard is blank again.
 *
 * Each crawl writes its own file, data/crawls/<host>-<timestamp>.jsonl, so
 * starting a new crawl never overwrites the previous results.
 */
import { parseArgs } from 'node:util';
import { defaultConfig, type CrawlConfig } from './config.js';
import { Engine } from './engine.js';
import { MetricsServer, type ControlResult } from './server.js';

const { values: args } = parseArgs({
  options: { port: { type: 'string', default: '4000' } },
});

const MAX_PAGES_LIMIT = 5000;

let current: Engine | null = null;
let running = false;

function bad(error: string): ControlResult {
  return { status: 400, body: { error } };
}

function startCrawl(params: Record<string, unknown>): ControlResult {
  if (running) return { status: 409, body: { error: 'A crawl is already running. Stop it first.' } };

  // ---- validate input: never trust what comes over the network ----
  const raw = typeof params.url === 'string' ? params.url.trim() : '';
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`); // allow "example.com"
  } catch {
    return bad('That isn\'t a web address. Use a full URL like https://example.com.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return bad('Only http and https addresses can be crawled.');
  if (!url.hostname.includes('.') && url.hostname !== 'localhost') return bad('That address has no domain. Use something like https://example.com.');

  const maxPages = Number(params.maxPages ?? 100);
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > MAX_PAGES_LIMIT) {
    return bad(`Max pages must be a whole number from 1 to ${MAX_PAGES_LIMIT}.`);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const cfg: CrawlConfig = {
    ...defaultConfig,
    maxPages,
    stayOnSeedDomains: params.followExternal !== true,
    renderEnabled: params.render !== false,
    outputFile: `data/crawls/${url.hostname}-${stamp}.jsonl`,
  };
  const seed = url.toString();

  // ---- start it ----
  const engine = new Engine(cfg);
  current = engine;
  running = true;
  server.attach(engine, cfg, [seed]);
  console.log(`▶ crawl started: ${seed} (max ${maxPages} pages) → ${cfg.outputFile}`);

  engine.run([seed])
    .catch((err: unknown) => console.error('crawl failed:', err))
    .finally(() => {
      running = false;
      server.markDone();
      const s = engine.snapshot();
      console.log(`■ crawl finished: ${s.totalFetched} pages, ${s.errors} errors → ${cfg.outputFile}`);
    });

  return { status: 202, body: { ok: true, url: seed, maxPages, outputFile: cfg.outputFile } };
}

function stopCrawl(): ControlResult {
  if (!running || !current) return { status: 409, body: { error: 'No crawl is running.' } };
  current.stop(); // finishes in-flight requests, then run() resolves → markDone
  server.markStopping();
  return { status: 202, body: { ok: true } };
}

function resetCrawl(): ControlResult {
  if (running) return { status: 409, body: { error: 'A crawl is still running. Stop it first.' } };
  current = null;
  server.reset(); // the saved .jsonl file is untouched; only the live view is cleared
  return { status: 200, body: { ok: true } };
}

const port = Number(args.port);
const server = new MetricsServer(port, { start: startCrawl, stop: stopCrawl, reset: resetCrawl });
await server.start();
console.log(`Crawlscope service on http://127.0.0.1:${port} (WebSocket /ws). Waiting for the dashboard to start a crawl.`);

process.on('SIGINT', async () => {
  console.log('\nShutting down…');
  current?.stop();
  await server.stop();
  process.exit(0);
});
