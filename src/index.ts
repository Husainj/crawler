/**
 * index.ts — command-line entry point.
 *
 *   npm run crawl                         # crawl seeds.json with defaults
 *   npm run crawl -- --max-pages 50       # flags override config.ts
 *   npm run crawl -- --seeds my.json --concurrency 8 --delay 2000 --verbose
 *   npm run crawl -- --url https://example.com --max-pages 100   # crawl one site
 *   npm run crawl -- --no-render          # static tier only (no browser)
 *   npm run crawl -- --no-serve           # don't start the dashboard WebSocket server
 *   npm run crawl -- --exit               # exit when done (default: keep serving the dashboard)
 */
import { readFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { defaultConfig, type CrawlConfig } from './config.js';
import { Engine } from './engine.js';
import { PeerLink } from './peer.js';
import { MetricsServer } from './server.js';

const { values: args } = parseArgs({
  options: {
    seeds: { type: 'string', default: 'seeds.json' },
    url: { type: 'string', multiple: true }, // --url https://site.com (repeatable); overrides --seeds
    'max-pages': { type: 'string' },
    'max-depth': { type: 'string' },
    concurrency: { type: 'string' },
    delay: { type: 'string' },
    out: { type: 'string' },
    'any-domain': { type: 'boolean', default: false },
    'no-render': { type: 'boolean', default: false },
    'no-serve': { type: 'boolean', default: false },
    port: { type: 'string', default: '4000' },
    exit: { type: 'boolean', default: false },
    'dev-host-suffix': { type: 'string' },
    'max-per-domain': { type: 'string' },
    parser: { type: 'string' },
    // cluster mode (normally set by `npm run cluster`, not by hand)
    shard: { type: 'string' },
    shards: { type: 'string' },
    'peer-port': { type: 'string', default: '4100' },
    quiet: { type: 'boolean', default: false },
    verbose: { type: 'boolean', short: 'v', default: false },
  },
});

const cfg: CrawlConfig = {
  ...defaultConfig,
  ...(args['max-pages'] && { maxPages: Number(args['max-pages']) }),
  ...(args['max-depth'] && { maxDepth: Number(args['max-depth']) }),
  ...(args.concurrency && { globalConcurrency: Number(args.concurrency) }),
  ...(args.delay && { defaultCrawlDelayMs: Number(args.delay) }),
  ...(args.out && { outputFile: args.out }),
  ...(args['any-domain'] && { stayOnSeedDomains: false }),
  ...(args['no-render'] && { renderEnabled: false }),
  ...(args['dev-host-suffix'] && { devHostSuffix: args['dev-host-suffix'] }),
  ...(args['max-per-domain'] && { maxPagesPerDomain: Number(args['max-per-domain']) }),
  ...(args.parser && { htmlParser: args.parser as CrawlConfig['htmlParser'] }),
  ...(args.shards && { waitForWork: true }),
};

const seeds: string[] = args.url?.length ? args.url : JSON.parse(readFileSync(args.seeds!, 'utf8'));
const engine = new Engine(cfg);

// Cluster mode: this process owns one slice of the domain space.
let peer: PeerLink | null = null;
if (args.shards) {
  const shardId = Number(args.shard ?? 0);
  peer = new PeerLink(
    shardId, Number(args.shards), Number(args['peer-port']),
    (url, depth) => { engine.scheduler.add(url, depth); },
    () => {
      const s = engine.snapshot();
      return {
        // Not "idle" until seeds are loaded: otherwise the launcher could see
        // every shard idle (with 0 = 0 handoffs) before the crawl even starts.
        idle: engine.started && engine.scheduler.isLocallyIdle,
        pages: s.totalFetched, pagesPerSec: s.pagesPerSec, queue: s.queueDepth,
        domains: s.uniqueDomains, handedOff: engine.scheduler.stats.handedOff,
      };
    },
  );
  engine.scheduler.sharding = peer;
  await peer.start();
  console.log(`Shard ${shardId} of ${args.shards}: handoff + status on http://127.0.0.1:${Number(args['peer-port']) + shardId}`);
}

console.log(`Crawlscope: ${seeds.length} seeds, maxPages=${cfg.maxPages}, workers=${cfg.globalConcurrency}, ` +
  `perDomain=${cfg.perDomainConcurrency}, delay>=${cfg.defaultCrawlDelayMs}ms, ` +
  `render=${cfg.renderEnabled ? `on (x${cfg.renderConcurrency})` : 'off'}\n`);

if (args.verbose) {
  engine.metrics.on('crawl', (e) => {
    const status = e.status ?? 'ERR';
    const tags = [
      e.challenge && `[BOT CHALLENGE: ${e.challenge} → domain abandoned]`,
      e.escalated && `[escalated: ${e.escalated}]`,
      e.duplicate && '[dup]',
      e.error && `[${e.error}]`,
      e.newLinks && `+${e.newLinks} links`,
    ].filter(Boolean).join(' ');
    const tier = e.tier === 'render' ? 'JS ' : '   ';
    console.log(`  ${String(status).padEnd(3)} ${tier}${String(e.latencyMs).padStart(5)}ms d${e.depth} ${e.url} ${tags}`);
  });
}

// Event-loop lag: how late timers fire. If synchronous work hogs the single
// JS thread, everything (fetch callbacks, timers, the dashboard) waits; this
// is the first number to check when a Node service "freezes".
const loopLag = monitorEventLoopDelay({ resolution: 20 });
loopLag.enable();

const reporter = setInterval(() => {
  if (args.quiet) return;
  const s = engine.snapshot();
  console.log(
    `[${s.elapsedSec.toFixed(0).padStart(4)}s] fetched=${s.totalFetched} (${s.pagesPerSec.toFixed(1)}/s) ` +
    `queue=${s.queueDepth} inflight=${s.inFlight} domains=${s.uniqueDomains} ` +
    `static=${s.staticCount} js=${s.renderCount} dup=${s.dupCount} err=${s.errors} ` +
    `p50=${s.p50}ms render-p50=${s.renderP50}ms ` +
    `loop-lag-max=${Math.round(loopLag.max / 1e6)}ms heap=${Math.round(process.memoryUsage().heapUsed / 1e6)}MB`,
  );
  loopLag.reset();
}, 2000);

let server: MetricsServer | null = null;
if (!args['no-serve']) {
  server = new MetricsServer(Number(args.port)); // CLI mode: stream only, no dashboard control
  await server.start();
  server.attach(engine, cfg, seeds);
  console.log(`Dashboard stream: ws://127.0.0.1:${args.port}/ws   (open the dashboard: cd dashboard && npm run dev)\n`);
}

// Ctrl-C #1 while crawling: stop handing out new work, let in-flight fetches finish.
// Ctrl-C after the crawl is done: shut the dashboard server down and exit.
let crawlFinished = false;
let releaseKeepAlive: (() => void) | null = null;
process.on('SIGINT', () => {
  if (!crawlFinished) {
    console.log('\nStopping… (waiting for in-flight requests)');
    server?.markStopping();
    engine.stop();
  } else {
    releaseKeepAlive?.();
  }
});

const started = Date.now();
await engine.run(seeds);
crawlFinished = true;
await peer?.stop();
clearInterval(reporter);
server?.markDone();

const s = engine.snapshot();
const st = engine.scheduler.stats;
console.log('\n=== Crawl finished ===');
console.log(`time            ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log(`pages fetched   ${s.totalFetched}  (${(s.totalFetched / ((Date.now() - started) / 1000)).toFixed(2)} pages/s)`);
console.log(`domains         ${s.uniqueDomains}`);
console.log(`status codes    ${JSON.stringify(s.statusHistogram)}`);
console.log(`static latency  p50=${s.p50}ms  p99=${s.p99}ms`);
console.log(`render latency  p50=${s.renderP50}ms  p99=${s.renderP99}ms`);
console.log(`tiers           static=${s.staticCount}  rendered=${s.renderCount}  (render-first via affinity: ${s.renderFirstCount})`);
console.log(`escalations     ${JSON.stringify(s.escalations)}`);
console.log(`blocked subreqs ${s.blockedSubrequests}   (images/fonts/media refused via CDP)`);
console.log(`bot challenges  ${JSON.stringify(s.challenges)}`);
for (const d of s.domains.filter((d) => d.state === 'abandoned')) {
  console.log(`  abandoned     ${d.domain}: ${engine.scheduler.politeness.get(d.domain).abandonReason}`);
}
console.log(`bytes           ${(s.bytes / 1024 / 1024).toFixed(2)} MiB`);
console.log(`content dups    ${s.dupCount}`);
console.log(`url dups        ${st.duplicateUrls}   (bloom false positives caught: ${engine.scheduler.seen.bloomFalsePositives})`);
console.log(`robots blocked  ${st.robotsBlocked}`);
console.log(`out of scope    ${st.outOfScope}`);
console.log(`budget dropped  ${st.budgetDropped}`);
console.log(`retries         ${st.retries}`);
console.log(`abandoned urls  ${st.abandonedDropped}`);
if (peer) {
  console.log(`handed off      ${st.handedOff} sent to owners, ${peer.sent} confirmed; ${peer.received} received from peers`);
}
console.log(`errors          ${s.errors}`);
console.log(`output          ${cfg.outputFile}`);

if (server && !args.exit) {
  console.log('\nCrawl done. Dashboard is still live with the final state; press Ctrl-C to exit.');
  await new Promise<void>((resolve) => { releaseKeepAlive = resolve; });
}
await server?.stop();
