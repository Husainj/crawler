# Phase 4: measuring one node, then scaling out

Phase 4 answers the question the whole project is pitched on: *how does this
get to 100 million pages a day?* That needs two things the earlier phases
didn't have: an honest measurement of what **one node** can do, and a working
**sharded** version that scales past one node.

```bash
npm run synthetic -- --domains 20000 --workers 4     # terminal 1: a fake web of 20,000 sites
npm run bench -- --concurrency 600 --max-pages 40000 # terminal 2: one node, flat out
npm run cluster -- --shards 4 --max-pages 160000 --seeds test/seeds.bench.json \
  --any-domain --no-render --dev-host-suffix .bench.test --max-depth 100 --concurrency 600
npm run ring-demo                                    # consistent hashing, measured
```

New files: `test/syntheticWeb.ts`, `src/originPool.ts`, `src/shard.ts`,
`src/peer.ts`, `src/cluster.ts`, `scripts/ringDemo.ts`.

---

## 1. Why the real web can't measure a crawler

On real sites, politeness caps each site at about 1 page/s. Our 12-site seed
crawl topped out at about 11 pages/s whatever the hardware. That number
measures *politeness*, not the machine.

To measure the machine, you need enough sites that politeness stops being the
limit. That's `test/syntheticWeb.ts`: one server answering for
`d0.bench.test … d19999.bench.test`. Pages are deterministic, about 4 KB of
text, with links to the same site and to other sites, and every response is
delayed 50–250ms to look like real server latency. The crawler resolves
`*.bench.test` to 127.0.0.1 itself (a custom DNS `lookup`, see `fetchStatic.ts`),
so nothing on your system needs reconfiguring.

The crawler's rules are unchanged: still 1 request at a time per site, at least
1s apart, and robots.txt is still fetched and obeyed for every site.

---

## 2. Little's Law: the one formula for concurrent systems

```
throughput = concurrency ÷ latency          (L = λ·W, rearranged)
```

With 300 workers and 200ms per request, the most you can do is
300 ÷ 0.2 = 1,500 requests/s. Our first benchmark showed exactly that shape:
`inflight=300` the whole time, so the workers were the limit, not the CPU.

Raise concurrency until throughput stops rising. Past that point you've hit a
different limit (here, CPU), and extra concurrency only adds **waiting**: latency
grows while throughput stays flat. That's how you find a system's real capacity.

---

## 3. Profiling: measure, don't guess

`node --cpu-prof` writes a `.cpuprofile` (open it in Chrome DevTools →
Performance, or summarize it with a script). The first profile showed:

| Hotspot | Share | What we did |
|---|---|---|
| HTML parsing (parse5 + domutils + cheerio) | ~27% | Switched to **htmlparser2**: forgiving instead of spec-exact, much faster. Verified on the fixture site: identical text, links and titles on all pages. |
| `internalConnect` (new TCP connections) | 5.5% | Found keep-alive was broken (next section) |
| `roughTextLength` in anti-bot detection | 2.1% | Made it lazy: measure text only if a CAPTCHA-like pattern matched first |
| `\s+` regex + hashing | ~5% | Collapse whitespace once; hash without re-normalizing |

**Parser trade-off:** parse5 follows the HTML spec exactly, so broken markup
parses the way a browser would. htmlparser2 guesses differently on badly broken
HTML. For extracting links and text that rarely matters, and the speed does. It's
a config switch (`--parser parse5`), not a one-way door.

---

## 4. Bug: keep-alive that didn't keep anything alive

The synthetic server logged ~1,000 **new TCP connections per second** for
~2,000 requests/s. Two facts combined:

- Node's HTTP server closes idle keep-alive connections after **5 seconds** by
  default, and undici gives up a bit earlier still (it honors the server's
  `Keep-Alive: timeout=5` hint minus a safety margin).
- With 5,000 sites at ~1,400 pages/s, each site is revisited only every ~3.5s.

So nearly every revisit found its connection closed. **A polite crawler visits
each host rarely; if that gap exceeds the server's keep-alive timeout, every
request pays a new TCP handshake.**

It's worse than slow. macOS gives you ~16,000 ephemeral ports (49152–65535), and
each connection the client closes holds its port in TIME_WAIT for 2 × MSL; macOS's
MSL is 15s (`sysctl net.inet.tcp.msl`), so ~30s. 16,384 ÷ 30 ≈ **550 new
connections/s sustained, maximum**. We were churning ~1,000/s, well past it, which
explains the 2,008 mysterious errors in an early run: connections were failing for
lack of ports.

Real servers usually keep connections much longer (nginx 75s, CDNs ~60s), so
the synthetic server now uses 65s. New connections dropped to ~0/s at steady state.

---

## 5. Bug: an O(n²) hiding inside the HTTP library

With 20,000 sites, the crawler **froze for 7 minutes**. The console reporter,
which ticks every 2s, went silent between second 9 and second 429. Adding
**event-loop lag** and **heap size** to the reporter (now permanent) and
profiling pointed into undici's `Agent`:

```js
// on EVERY socket disconnect:
for (const k of this[kClients].keys()) { ... }   // scan ALL origins
```

An HTTP client normally talks to a handful of origins, so that loop is free. A
crawler talks to tens of thousands. About 10 seconds into the run (the client
keep-alive timeout), the idle sockets of thousands of first-visited sites expired
in a wave. Each disconnect scanned up to 20,000 entries: **O(n) per event,
O(n²) in total**, hundreds of millions of comparisons on the one JavaScript
thread. The event loop froze, in-flight requests hit their 15s timeout, which
disconnected more sockets, which triggered more scans: a death spiral.

The fix is `src/originPool.ts`, a ~60-line dispatcher: a `Map` from origin to an
undici `Pool`, O(1) per request, with idle pools evicted by a sweep every 15s
(O(n) once per sweep, never per disconnect). Same stress test afterwards:

| | undici `Agent` | `OriginPool` |
|---|---|---|
| Max event-loop lag | 550–810ms, then a 7-minute freeze | 125–270ms |
| Heap | 943 MB at 5.7k pages, climbing | ~350 MB, flat |
| Errors | 67 → 461 | 0 |

The same investigation found a second unbounded thing: **robots.txt fetches**
started the moment a new domain was discovered, outside the worker pool. A
discovery burst meant thousands of simultaneous requests. They now go through a
semaphore (64 at a time). As a side effect, that also rate-limits how fast new
sites are admitted. robots.txt must load before a site's first page anyway, so
this admission control is part of politeness.

**Lessons:** a crawler is an atypical client (enormous number of origins, few
requests each), so library defaults tuned for normal apps can fail at crawler
scale. Benchmark at the scale you claim. And when a Node service "freezes", the
first numbers to check are event-loop lag and heap.

---

## 6. Sharding by domain

### Consistent hashing (`src/shard.ts`)
`hash(domain) % N` spreads domains evenly, but change N and almost every domain
moves. Consistent hashing places shards *and* domains on a ring of 2³²
positions, and a domain belongs to the next shard clockwise. Adding a shard takes
over only the arc before it. Virtual nodes (128 points per shard) even out the
arcs. `npm run ring-demo`, measured on 100,000 domains:

```
4 → 5 shards: moved   ring 19.4%   hash % N 80.1%   (ideal 20.0%)
8 → 9 shards: moved   ring 12.4%   hash % N 89.0%   (ideal 11.1%)
balance, 1 vnode per shard:    min 5.0%   max 45.3%  (ideal 25%)
balance, 128 vnodes per shard: min 23.0%  max 28.4%  (ideal 25%)
```

### Ownership makes coordination disappear (`src/peer.ts`)
Each shard crawls only the domains it owns. A link to someone else's domain is
**handed off**: batched, sent over HTTP, and the owner runs it through its own
checks. Because every domain has exactly one owner:
- **politeness needs no coordination:** a site's token bucket and robots.txt live in one process;
- **dedup needs no shared database:** only the owner ever asks "have I seen
  this URL?", so the seen-set is partitioned along with the domains.

The only cross-shard traffic is "here are some URLs for you". Batching matters:
one request per URL at 10,000+ URLs/s would cost more than crawling. Production
would use a durable log (Kafka, Redis Streams) so handoffs survive crashes;
the interface stays the same.

### Bug: retries that broke the arithmetic
The first 4-shard run never finished. Every shard was idle, but the counters
said **received 291,115 > sent 287,615**. Under load, a handoff POST timed out
*after* the receiver had processed and counted it. The sender saw a failure and
sent the batch again, and the receiver counted it again.

That's **at-least-once delivery**: retries are necessary (otherwise a lost reply
loses URLs), but they create duplicates. Duplicate URLs were harmless (the owner
dedups them), but duplicate *counts* broke termination detection. The fix is the
standard pair:
- every batch gets a unique id (`"<shard>:<seq>"`) and is **retried intact**;
- the receiver remembers applied ids and **acknowledges duplicates without
  re-applying them** (an *idempotent receiver*).

Retries + idempotence = the *effect* of exactly-once delivery.

---

## 7. When is a distributed crawl finished? (`src/cluster.ts`)

One crawler is done when its queue is empty and nothing is in flight. A cluster
is harder: shard A can be idle now and receive URLs from B a moment later, and
the launcher polls shards one after another, never at the same instant.

**The counting method (Mattern, 1987):** finished when every shard is idle,
**and** total URLs sent equals total URLs received, **and** the same totals are
seen in two consecutive polling rounds. A batch in transit shows up as a
mismatch, or as a sender with unconfirmed URLs (which doesn't count as idle).
Two identical rounds rule out a batch that slipped between two polls.

**A bug we hit here too:** shards started their status server before loading
their seeds. In that window they reported "idle, 0 sent = 0 received", and the
launcher stopped a 1-shard cluster before it crawled a single page. A shard now
can't report idle until it has started. Termination detection is famously easy
to get subtly wrong.

### Bug: a failure cached like a success
One 2-shard run stored **0 pages**. The synthetic server had stalled for a few
seconds (still recovering from the previous run's thousands of connections
closing at once), so every seed's robots.txt request timed out. RFC 9309 says
an unreachable robots.txt means "disallow everything", and we did that. But we
then **cached the failure for 24 hours**, the same as a real robots.txt, and
dropped every queued URL. One blip at startup wiped out the whole crawl.

The rule needs "for now" attached. Now an unreachable robots.txt **parks** the
site: its URLs stay queued, the frontier's gate returns "wait until the retry
time", robots.txt is retried after 10s, 20s, 40s, and only after 3 failures is
the site abandoned (with a stated reason). Reproduced on purpose: start the
crawler with the synthetic web *down*, start the server 5s later. The 50 seeds
waited in the queue, robots.txt was retried at ~10s, and the crawl proceeded
with zero sites lost.

**The general lesson:** treat "I couldn't find out" differently from "the answer is no".
Cache answers, retry failures.

### Bug: the thundering herd
Multi-shard runs went silent for about a minute near the end: the launcher
couldn't get `/status` answered, and a few hundred requests per shard timed out.
Near the end, shards reach their page budgets at different times, **but peers
keep handing them URLs**. Every `scheduler.add()` called `signal.notifyAll()`,
which woke *all* 600 idle workers. Each one found nothing to do and re-armed a
timer. Thousands of incoming URLs per second × 600 wake-ups each ≈ a million
pointless wake-ups per second, and a saturated event loop.

This is the classic **thundering herd**. One new URL can be taken by exactly
one worker, so it should wake exactly one: `Signal.notifyOne()`. `notifyAll()`
stays for events that change the answer for *everyone* (the crawl is over, the
crawler is stopping). Correctness doesn't depend on the wake-ups anyway, because
every wait also has a timeout, so a missed wake-up costs at most 500ms. And a
shard whose budget is spent now waits only for "stop", not for new work.

### Bug: an O(n) hiding in "just checking a limit"
`handoff()` enforced the per-peer queue cap by summing the sizes of all queued
batches, **on every URL**. When one peer was slow, its queue grew, so every
handoff to it got slower, so the sender got slower too: a feedback loop where
one slow shard drags down the others. Now a running counter keeps it O(1).
Anything that runs per URL must be O(1); at thousands of URLs per second,
"small" linear work in the hot path becomes the bottleneck.

### The real wall: 16,384 ports
Even after those fixes, 2- and 4-shard runs stalled about 25s in, **both shards
at the same moment**, with new domains frozen and loop stalls of ~7s. When
independent processes fail together, look for what they share. The profiles
showed shards ~40% *idle*, with the main cost being `internalConnect`: time
spent inside the kernel's `connect()` call, not in our JavaScript.

Counting sockets every 5 seconds (`netstat`) settled it:

```
t=10s:  6,969 ESTABLISHED
t=20s: 12,912 ESTABLISHED
t=30s: 16,360 ESTABLISHED   ← and pinned here until the end
```

macOS's ephemeral port range is 49152–65535 = **16,384** ports. Every
connection in the benchmark goes from one machine to *one* destination
(127.0.0.1:4400), so they all compete for that one pool. When it's full,
finding a free port gets slow (the thread blocks inside `connect()`), then
fails outright (errors, robots.txt "unreachable", no new domains).

Two lessons here:
1. **We were using about two sockets per site** (16k sockets for ~9k sites).
   The per-origin pool allowed 4 connections, so it opened a second whenever
   the first hadn't been handed back yet. For a polite crawler, *sockets per
   site = requests in flight per site* (1 here), which halves usage and is
   kinder to servers. Fixed: `connections = perDomainConcurrency`.
2. **Part of this is a benchmark artifact.** A real crawl talks to thousands
   of different servers, so its connections don't share one port pool; Linux
   only needs the (source, destination) 4-tuple to be unique. Simulating 20,000
   sites on a single IP:port compresses all of that into one pool of 16,384.
   Production crawl nodes still tune this (`ip_local_port_range`,
   `tcp_tw_reuse`, file-descriptor limits), but they don't hit it at 9k sites.

---

## 8. Results

All numbers from an Apple M1 Pro (10 cores), Node 24, against the synthetic
web (20,000 sites, 50–250ms server latency, 4 server processes), 600 workers
per shard, still 1 request at a time and at least 1s apart per site, robots.txt
obeyed. Measured in isolation (45s between runs, so earlier runs' sockets
can drain).

### One node (one shard = one process = one CPU core)
| Stage | Steady pages/s | Notes |
|---|---|---|
| First benchmark, 300 workers | ~1,270 | limited by concurrency (Little's Law) |
| First benchmark, 1,000 workers | ~1,480 | CPU-bound; latency 3× server latency |
| After parser + keep-alive + hashing fixes | ~2,400 (5k sites) | 0 errors |
| After `OriginPool` + robots.txt cap, 20k sites | **~1,930** | 0 errors, loop lag ~150ms, heap ~350 MB flat |

(The last row is lower than the one above it partly because robots.txt
admission is now capped and the web is 4× larger. It's the honest steady state.)

### Scaling out
| Shards | Peak pages/s | Speed-up | Errors | Handoffs sent = received | Sites shared between shards |
|---|---|---|---|---|---|
| 1 | 1,930 | 1.0× | 0 | – | 0 |
| 2 | 3,750 | **1.94×** | 0 | 152,958 = 152,958 | 0 |
| 4 | 6,320 | **3.27×** | 0 | 583,283 = 583,283 | 0 |

At 4 shards the crawl reached 16,336 sites, which with one socket per site is
16,336 sockets, pinned against the 16,384-port ceiling of a single
source→destination pair. So the 4-shard number is limited by the benchmark
setup (20,000 sites behind one IP:port), not by the crawler.

### From synthetic to the real web
Synthetic pages are ~5 KB. The real pages from our seed crawl averaged
**169 KB** of HTML. `scripts/parseBench.ts` measures parse cost directly:

```
page                     KB   htmlparser2 ms   parse5 ms
synthetic                 5        0.38          0.57
en.wikipedia.org (…)    340       13.34         25.19
developer.mozilla.org   218        7.62         13.97
react.dev/learn         240        7.61         14.98
real pages: avg 169 KB, htmlparser2 7.00 ms/page (18× synthetic), parse5 12.85 ms/page
```

That turns the synthetic number into a real-web estimate:
1,930 pages/s ≈ 0.52ms of CPU per synthetic page. On real pages that's
~7.0ms parse + ~0.3ms everything else ≈ **7.3ms per page → ~137 pages/s per
core**. This is an estimate, not a measurement: real crawls also pay for TLS
handshakes, DNS, decompression and slower, more varied servers. That's why
the README's plan adds headroom.

### What 100M pages/day takes
100,000,000 ÷ 86,400 = **1,157 pages/s**, sustained.

| Resource | Math | Result |
|---|---|---|
| Static-crawl CPU | 1,157 ÷ ~137 pages/s/core, ×1.5 headroom (TLS, DNS, gzip) | **~13 cores**: 13 shards on 2 machines |
| Sites in flight | 1,157 pages/s ÷ ~0.9 pages/s/site (measured on real seeds) | **~1,300 sites at once**; the frontier must span millions of domains |
| Render farm | 5% of pages need JS (our real crawl: 1 in 120, so this is generous) × 2.5s per render (measured p50) | 58 renders/s × 2.5s = **~145 tabs open at once** (Little's Law) ≈ 15 GB RAM at ~100 MB/tab |
| Bandwidth | 1,157 × 169 KB decompressed; assume ~4:1 gzip on the wire | ~200 MB/s decompressed, **~50 MB/s (~400 Mbit/s) on the wire** |

Sharding by domain makes every row add up linearly: each shard owns its
sites' politeness state and dedup, and shards exchange only URL handoffs.

---

## 9. Exercises

1. Run `npm run bench` with `--parser parse5`, then with the default. Compare
   steady-state pages/s, and check that `data/bench.jsonl` has the same pages.
2. Temporarily set the synthetic server's `keepAliveTimeout` back to 5s. Watch
   "new connections/s" in its log and the crawler's errors. Explain the numbers
   with the TIME_WAIT arithmetic.
3. In `originPool.ts`, set `IDLE_EVICT_MS` to 1s. What happens to
   `internalConnect` in a CPU profile?
4. In `peer.ts`, comment out the `appliedIds` check and run a 4-shard cluster
   with `--concurrency 1000`. Does termination still work? Why or why not?
5. Kill one shard process mid-crawl (`kill <pid>`). What happens to URLs headed
   for it? What would a production system need here? (Hint: durable log, ring
   membership changes, re-assignment.)
6. Change `--shards 4` to `--shards 8`. Does throughput keep scaling? Find the
   bottleneck (synthetic server workers? CPU cores?) using the tools from this
   phase.
