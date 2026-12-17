# Crawlscope

A polite, JS-aware, self-shardable web crawler with a live ops dashboard.

Single machine today; this README shows how it shards to 100M pages/day, with
measured numbers. Guided explanations of every part: `docs/01-core-crawler.md`,
`docs/02-render-tier.md`, `docs/03-dashboard.md`, `docs/04-scaling.md`.

| Crawling problem | What Crawlscope does |
|---|---|
| 100M+ pages/day, distributed | Domain-sharded cluster (consistent hashing); measured 1.94× at 2 shards, 3.27× at 4 |
| Politeness + rate limiting across thousands of domains | Per-domain token bucket, robots.txt (RFC 9309), Crawl-delay, adaptive 429/503 backoff, 1 socket per site |
| Dynamic content, JS rendering, anti-bot | Static fetch first; escalate empty JS shells to Playwright + CDP; detect bot walls and back off (never evade) |
| Intelligent scheduling for coverage | Mercator-style frontier, domain-diversity priority, URL canonicalization, Bloom-filter + content-hash dedup |

## Quick start

```bash
npm install && npm --prefix dashboard install
npx playwright install chromium        # once, for the render tier

npm run app                            # then open http://localhost:3000 and enter a URL
```

`npm run app` starts the crawl service and the dashboard together. Type a site's
address, pick a page limit, press **Start crawl**; stop it or start another from
the same page. Each crawl is saved to its own file in `data/crawls/`.

Prefer the command line? `npm run dashboard` in one terminal, and
`npm run crawl -- --url https://example.com --max-pages 100` in another.

More ways to run:

```bash
npm run crawl -- --max-pages 80        # polite crawl of seeds.json
npm run crawl -- --max-pages 80 -v     # print every fetch
npm run crawl -- --no-render           # static tier only
npm run crawl -- --exit                # exit when done instead of serving the final state
npm run screenshot                     # save data/dashboard.png
```

Local playground that exercises every feature (robots.txt, 429 backoff,
redirects, duplicates, SPA rendering, render affinity, bot challenges):

```bash
npm run fixture                                                   # terminal 1
npm run crawl -- --seeds test/seeds.local.json --delay 200 -v     # terminal 2
```

Flags: `--seeds <file> --max-pages N --max-depth N --concurrency N --delay ms --out <file> --any-domain --no-render --no-serve --port N --exit --parser htmlparser2|parse5 --max-per-domain N -v`

Cluster: `npm run cluster -- --shards N [crawl flags]`; watch one shard at `http://localhost:3000/?shard=N`.

## Scaling to 100M+ pages/day

**Target:** 100,000,000 pages ÷ 86,400 s = **1,157 pages/s**, sustained.

**Throughput comes from breadth, not speed.** Politeness caps each site at
about 1 page/s, whatever the hardware. On real seed sites we measured ~0.9
pages/s per site, so 1,157 pages/s means **~1,300 sites in flight at any
moment**. The dashboard computes this live from each run.

**Shard by domain.** A consistent-hash ring assigns every domain to exactly one
shard. That shard holds the domain's token bucket, robots.txt and seen-URLs,
so politeness and dedup need **no cross-shard coordination**. Shards exchange
only batched URL handoffs (at-least-once delivery with an idempotent
receiver). Adding a shard moves ~1/(N+1) of domains (measured: 19.4% going
4→5, versus 80.1% for `hash % N`).

### Measured (Apple M1 Pro; synthetic web of 20,000 sites, 50–250ms latency)

| Shards | Peak pages/s | Speed-up | Errors | Handoffs sent = received | Sites crawled by >1 shard |
|---|---|---|---|---|---|
| 1 | 1,930 | 1.0× | 0 | – | 0 |
| 2 | 3,750 | 1.94× | 0 | 152,958 = 152,958 | 0 |
| 4 | 6,320 | 3.27× | 0 | 583,283 = 583,283 | 0 |

The 4-shard run hit 16,336 open sockets (one per site), the ceiling of 16,384
ports between one source and one destination address. That's an artifact of
simulating 20,000 sites behind a single IP:port, not a crawler limit.

### From synthetic to real pages

Synthetic pages are ~5 KB; real pages from our seed crawl averaged **169 KB**.
Measured parse cost (`scripts/parseBench.ts`): **7.0ms per real page vs
0.38ms synthetic (18×)**. So one core does roughly **137 real pages/s**
(estimated: 1,930/s synthetic ≈ 0.52ms/page → ~7.3ms on real pages).

| For 1,157 pages/s | Math | Need |
|---|---|---|
| Static crawl | 1,157 ÷ 137 per core × 1.5 headroom (TLS, DNS, gzip) | **~13 cores**: 13 shards on 2 machines |
| Politeness breadth | 1,157 ÷ 0.9 pages/s/site | **~1,300 sites in flight**, frontier over millions of domains |
| Render farm | 5% need JS (we saw 1 in 120) × 2.5s/render (measured p50) | **~145 concurrent tabs** (≈15 GB RAM) |
| Bandwidth | 1,157 × 169 KB, ~4:1 compression on the wire | **~400 Mbit/s** |

### What production would add
- A durable handoff log (Kafka / Redis Streams) instead of HTTP, so URLs survive a shard crash
- Ring membership changes (add or remove shards live) with frontier hand-over
- A shared, persistent seen-store per shard (RocksDB) instead of in-memory sets
- Recrawl scheduling (how often each page changes), and near-duplicate detection (SimHash)
- Network tuning on crawl nodes: wide ephemeral port range, `tcp_tw_reuse`, file-descriptor limits

### Reproduce

```bash
npm run synthetic -- --domains 20000 --workers 4                 # terminal 1
npm run cluster -- --shards 4 --max-pages 240000 --seeds test/seeds.bench.json \
  --any-domain --no-render --dev-host-suffix .bench.test --max-depth 100 --concurrency 600
npm run ring-demo                                                # consistent hashing, measured
npx tsx scripts/parseBench.ts <folder of .html files>            # parse cost per page
```

## Layout

```
src/
  index.ts         CLI entry, console reporter
  engine.ts        worker loop: fetch → parse → dedup → enqueue
  scheduler.ts     gatekeeping (scope, budget, dedup, robots) + priority + next()/done()
  frontier.ts      per-domain queues + ready/waiting heaps (Mercator-style)
  politeness.ts    robots.txt (RFC 9309), token bucket, in-flight cap, adaptive backoff
  tokenBucket.ts   lazy-refill token bucket
  fetchStatic.ts   undici fetch: manual redirects, body cap, timeouts, Retry-After
  fetchRender.ts   Playwright + raw CDP: block images/fonts/media, count subrequests
  escalate.ts      "does this page need a browser?" heuristic
  antibot.ts       bot-challenge detection (detect + back off, never evade)
  semaphore.ts     caps concurrent renders
  parse.ts         cheerio: links, canonical, nofollow, client redirects, main text
  canonicalize.ts  URL normalization
  bloom.ts         Bloom filter (hand-rolled)
  dedup.ts         URL seen-set + content-hash dedup
  heap.ts          binary heap (hand-rolled)
  metrics.ts       counters, rolling rate, p50/p99
  server.ts        WebSocket + HTTP stream; POST /crawl and /stop in service mode (origin-checked)
  service.ts       long-running crawl service the dashboard controls (npm run serve / app)
  protocol.ts      message types shared with the dashboard
  storage.ts       JSONL output
  originPool.ts    HTTP dispatcher for tens of thousands of origins (O(1) per request)
  shard.ts         consistent-hash ring with virtual nodes
  peer.ts          shard-to-shard URL handoff (batched, idempotent)
  cluster.ts       launches N shards, detects global termination (counting method)
dashboard/         Next.js 16 live dashboard (domain lanes, charts, feed, scale-out math)
test/fixtureServer.ts   local test site (robots, 429s, redirects, SPA, bot wall)
test/syntheticWeb.ts    20,000 fake sites for benchmarking
scripts/app.ts          starts the service + dashboard together (npm run app)
scripts/screenshot.ts   capture the dashboard
scripts/ringDemo.ts     consistent hashing vs hash % N, measured
scripts/parseBench.ts   parse cost per page, synthetic vs real
```

## Guardrails

Detects bot challenges (Cloudflare, Akamai, DataDome, PerimeterX, CAPTCHAs) and
abandons the domain. No UA spoofing, stealth plugins, CAPTCHA solving or proxy
rotation. Always obeys robots.txt and Crawl-delay; at most 1 in-flight request and at least
1s between requests per domain by default; backs off on 429/503 and honors
Retry-After; crawls only seed domains by default; identifies itself in the
User-Agent.

## License

MIT
