# Phase 1: the core crawler, explained

This guide covers everything built in Phase 1: a polite, priority-driven,
deduplicating static crawler. Read it alongside the code; every file also has
a header comment explaining its job.

---

## 0. Run it

```bash
npm install

# Safe local playground (recommended first):
npm run fixture                                                   # terminal 1
npm run crawl -- --seeds test/seeds.local.json --delay 200 -v     # terminal 2

# Real sites (polite: ≥1s between requests per site):
npm run crawl -- --max-pages 80
npm run crawl -- --max-pages 200 -v          # -v prints every fetch

npm run typecheck
```

Output lands in `data/pages.jsonl`, one JSON object per crawled page. Try
`head -1 data/pages.jsonl | jq .`

---

## 1. The big picture

Every crawler, from a 50-line script up to Google's, runs the same loop:

```
frontier = [seed URLs]
while frontier not empty:
    url  = pick the best URL I'm ALLOWED to fetch now   ← scheduler + politeness
    html = fetch(url)                                   ← fetcher
    links, text = parse(html)                           ← parser
    if text is a duplicate: skip                        ← content dedup
    for link in links:
        if link is new and in scope: frontier.add(link) ← canonicalize + URL dedup
    save(url, text)                                     ← storage
```

The hard part isn't the loop. Each line hides a real problem:

| Line | Hidden problem | Our module |
|---|---|---|
| pick the best URL | Which URL matters most? Can't hit any site too fast. | `scheduler.ts`, `frontier.ts`, `politeness.ts` |
| fetch | Timeouts, redirects, huge bodies, encodings, servers saying "slow down" | `fetchStatic.ts` |
| parse | Relative links, `<base>`, nofollow, canonical tags, finding the real content | `parse.ts` |
| is it new? | The same page has many URL spellings; storing billions of URLs | `canonicalize.ts`, `bloom.ts`, `dedup.ts` |
| run it fast | Thousands of requests in flight without threads | `engine.ts`, `signal.ts` |

### The life of one URL

Follow `<a href="/page/1?utm_source=x#top">` found on `http://localhost:4321/`:

1. **engine** calls `scheduler.add(href, depth+1)`.
2. **canonicalize** turns it into `http://localhost:4321/page/1`: resolves the
   relative path, drops `#top`, drops `utm_source`.
3. **scheduler** gatekeeping: is it HTML-looking? Too deep? In scope? Domain over
   budget? Already seen (Bloom filter + Set)? Disallowed by robots.txt?
4. Survives → gets a **priority** score → pushed into that domain's queue in the
   **frontier**.
5. Later, a worker's `scheduler.next()` asks the frontier for the best task whose
   domain **politeness** says is fetchable *now* (robots loaded, token available,
   not backing off, not at its concurrency cap).
6. **fetchStatic** GETs it. A 3xx comes back as a "redirect link" (step 1 again).
   A 429/503 makes politeness slow the domain down and re-queues the task.
7. **parse** extracts links and text. **ContentSeen** checks whether the text hash
   is new. If it is, links go back to step 1 and the page goes to **storage**.
8. `scheduler.done()` releases the domain's slot and wakes idle workers.

---

## 2. URL canonicalization (`canonicalize.ts`)

**Problem:** these are all the same page:

```
HTTPS://Example.COM:443/a//b?utm_source=tw&b=2&a=1#intro
https://example.com/a/b?a=1&b=2
```

If we treat them as different strings, we crawl the page twice, waste the
site's bandwidth, and store duplicates.

**Rules we apply** (most come free from the WHATWG `URL` parser):
- lowercase scheme and host; drop default ports (`:80`, `:443`)
- remove `#fragment`: fragments never reach the server
- remove tracking params (`utm_*`, `gclid`, `fbclid`…); they never change content
- sort the remaining query params: `?b=2&a=1` → `?a=1&b=2`
- collapse `//` in paths; remove credentials; drop non-http(s) schemes (`mailto:`, `javascript:`)

**Rules we deliberately DON'T apply:** lowercasing the path (`/Wiki/Foo` and
`/wiki/foo` can be different pages on case-sensitive servers), and stripping
`index.html` or trailing slashes (not always equivalent). Canonicalization is a
trade-off: too aggressive and you merge different pages, too timid and you crawl
duplicates. When unsure, stay conservative and let content dedup catch the rest.

`looksLikeHtml()` is a cheap pre-filter: `.png`, `.pdf`, `.zip` and friends are
skipped before we spend a request on them.

---

## 3. Have I seen this URL? Hashing and Bloom filters (`bloom.ts`, `dedup.ts`)

### Why not just a `Set<string>`?
At demo scale a Set is fine. At Exa's scale (billions of URLs) it isn't:
1B URLs × ~80 bytes is ~80 GB of RAM just for the strings.

### Bloom filter: the idea
A Bloom filter is an array of `m` bits plus `k` hash functions.
- **add(x):** hash `x` k ways → k bit positions → set them to 1.
- **has(x):** check those k bits. **Any 0 → definitely never added.** All 1 →
  *probably* added (other items may have set those bits = **false positive**).

It never says "no" wrongly, and sometimes says "yes" wrongly. For a crawler a
false positive means "skip a URL we hadn't actually seen". Losing 1 in 100 new
URLs is an acceptable price for roughly 50× less memory.

### The sizing math
For `n` expected items and target false-positive rate `p`:

```
m = −n · ln(p) / (ln 2)²      ← bits needed
k = (m / n) · ln 2            ← optimal number of hashes
```

n = 1M, p = 1% → m ≈ 9.6M bits = **1.2 MB**, k = 7. Compare ~80 MB for a Set.

### k hashes from 2 (Kirsch–Mitzenmacher)
Computing 7 real hashes per URL is slow. Compute one MD5 (128 bits), take two
32-bit numbers `h1`, `h2`, and use `hᵢ = h1 + i·h2 (mod m)`. This is proven to be
as good as k independent hashes. (MD5 is fine here: we need good mixing, not
security.)

### The bug we hit (a real lesson)
The first test run fetched `/page/3` twice. The cause:

```ts
const h2 = digest.readUInt32LE(4) | 1;   // BUG
```

In JavaScript, bitwise operators (`|`, `&`, `<<`) work on **signed 32-bit
integers**. Any value ≥ 2³¹ becomes negative. A negative `h2` gives negative bit
positions, `bits[-5]` is `undefined`, and `has()` returned "definitely not seen"
for URLs it had seen. The fix: `(x | 1) >>> 0`. `>>>` is the one *unsigned*
shift, and `>>> 0` reinterprets the value as unsigned. Remember this whenever you
do bit tricks in JS.

### Our design: Bloom in front of a Set
`UrlSeen` checks the Bloom filter first. "Definitely new" (the common case) skips
the Set lookup. "Maybe" is confirmed against the exact Set. We count how often the
Bloom filter was wrong (`bloom false positives caught`) as a live sanity check. At
100M+ scale you'd drop the Set and either accept the false positives or confirm
"maybe"s against a shared key-value store (Redis, RocksDB…).

### Content dedup
Different URLs can serve the same text: mirrors, `?sort=` variants, `http://` vs
`https://`, `localhost` vs `127.0.0.1` in our fixture. We normalize the
extracted text (lowercase, collapse whitespace), SHA-1 it, and keep a Set of
hashes. Same hash → duplicate → don't store it, don't follow its links.

This only catches **exact** duplicates. One changed timestamp in a footer gives a
different hash. Catching **near**-duplicates needs SimHash (a stretch goal):
similar documents get hashes that differ in only a few bits.

---

## 4. Binary heap (`heap.ts`)

A priority queue answers "give me the best item" fast. Options:

| Structure | insert | pop best |
|---|---|---|
| unsorted array | O(1) | O(n) |
| sorted array | O(n) | O(1) |
| **binary heap** | **O(log n)** | **O(log n)** |

With 100k queued URLs, log₂(100k) ≈ 17 steps instead of 100k.

**How it works:** a complete binary tree stored in a flat array. For index `i`:
`parent = (i−1)>>1`, `left = 2i+1`, `right = 2i+2`. The one rule: every parent
is "better" than its children, so the best item is always at `items[0]`.
- **push:** append at the end, *sift up* (swap with parent while better).
- **pop:** take `items[0]`, move the last item to the root, *sift down* (swap with
  the better child while a child is better).

Our `Heap<T>` takes a `before(a, b)` comparator, so one class gives us both a
max-heap (by priority) and a min-heap (by time). We use it three ways in the frontier.

---

## 5. The frontier: why one priority queue isn't enough (`frontier.ts`)

**Naive design:** one global priority queue of URLs. Pop the best, fetch it.

**Why it breaks:** politeness says "1 request per second per domain". Suppose the
top 10,000 URLs are all Wikipedia. Workers pop Wikipedia URLs they can't fetch
yet, put them back, and pop them again. Meanwhile 500 other domains with fetchable
URLs starve. You also burn CPU spinning.

**The Mercator solution** (Heydon & Najork, AltaVista, 1999) separates "what's
important" from "who's allowed":

```
queues   Map<domain, Heap<task by priority>>   ← each domain's own to-do list
waiting  min-heap of {domain, at}               ← domains that may go LATER, earliest first
ready    max-heap of {domain, score}            ← domains that may go NOW, best first
```

`pop(now)`:
1. Move every domain whose `at ≤ now` from `waiting` into `ready` (scored by its best task).
2. Pop the best domain from `ready`, take its top task, return it.

A domain sits in at most one of the two heaps. A domain in neither is either
empty or **blocked on an event**: robots.txt still loading, or already at its
in-flight cap. Whatever unblocks it (robots arriving, a fetch finishing) calls
`reschedule(domain)`.

**Why this is fast:** domains that are rate-limited sit untouched in `waiting`.
We never look at them until their time comes. 10,000 throttled domains cost
nothing per pop.

**Separation of concerns:** `Frontier` doesn't know what robots.txt or token
buckets are. It takes two functions: `gate(domain)` (how long until it may go?)
and `score(domain)` (how good is it?). Politeness and priority live elsewhere and
can change independently.

**A known simplification:** a domain's score is computed when it enters `ready`.
If a better URL for that domain arrives while it's waiting, it doesn't reorder
the domain until its next turn. That's fine because the domain's own heap still
serves its best URL first.

---

## 6. Politeness (`politeness.ts`, `tokenBucket.ts`)

This is a whole bullet in the job description, and it's what separates a crawler
from a DoS tool. There are four layers.

### 6.1 robots.txt (RFC 9309)
`https://site/robots.txt` tells bots what they may fetch:

```
User-agent: *
Crawl-delay: 30
Disallow: /login
```

We fetch it once per domain before any page, cache it (24h TTL), and check every
URL against it, both when it's queued and right before fetching. The status-code
rules are subtle and come straight from the RFC:

| robots.txt response | Meaning | We do |
|---|---|---|
| 2xx | rules exist | obey them |
| 4xx (incl. 404) | no rules | crawl everything |
| 5xx / network error | server unhealthy | **crawl nothing** |

The last row surprises people: if a server can't serve a tiny text file, don't
pile page requests on top.

`Crawl-delay` isn't in the RFC, but many sites use it. We take
`max(our default, Crawl-delay)`, so we never go faster than our own floor. You
saw this live: Hacker News says `Crawl-delay: 30`, so it got 1 page while every
other site got 6–7.

### 6.2 Token bucket: how fast
A bucket holds up to `capacity` tokens and refills at `rate` tokens/sec. Each
request takes a token; no token, you wait.
- `rate` caps the long-run speed.
- `capacity` caps bursts. We use **capacity 1**, which means evenly spaced
  requests and no bursts.

**The lazy-refill trick:** no timers. When asked, compute
`tokens += elapsed × rate`. Thousands of domains cost zero timers and zero CPU
while idle. `msUntilToken()` returns exactly how long to wait, and that becomes
the domain's `at` in the waiting heap.

### 6.3 Per-domain concurrency: how many at once
Even at 1 req/s, a slow server could have several of our requests open at once.
`perDomainConcurrency = 1` means never more than one open request per domain.
While a request is in flight, the domain is blocked (gate = ∞) until `done()`.

### 6.4 Adaptive backoff: listening to the server
HTTP **429 Too Many Requests** and **503 Service Unavailable** are the server
saying "slow down". On those we:
- **double** the domain's delay multiplier (capped at 64×),
- honor the **`Retry-After`** header if present (seconds or an HTTP date),
- re-queue the URL (up to `maxRetries`).

On success, the multiplier decays by ×0.75 back toward 1. Network errors bump it ×1.5.

This is the same shape as **TCP congestion control (AIMD)**: react to trouble
fast and aggressively, recover slowly and cautiously. Recovering fast would
just trigger the next 429.

You saw it in the fixture log:
```
2.71s  GET /flaky   → 429, Retry-After: 1
3.71s  GET /dup-b   ← whole domain paused ~1s, not just that URL
4.01s  GET /flaky   → 429 again
5.02s  GET /flaky   → 200 on attempt 3
```

---

## 7. Concurrency in Node.js (`engine.ts`, `signal.ts`)

### Workers without threads
Node runs your JavaScript on **one thread** with an **event loop**. When code
does `await fetch(...)`, it hands the socket to the OS and the thread goes off
to run other code. When the response arrives, the event loop resumes that
function.

So our 16 "workers" are 16 async loops (coroutines), not threads:

```ts
while (task = await scheduler.next()) { await process(task); }
```

Crawling is **I/O-bound**: 99% of a fetch is waiting on the network. One thread
can keep hundreds of requests in flight. It would only become a bottleneck if
CPU work (HTML parsing) got heavy. Then you'd add `worker_threads`, or more
processes, which is the sharding story anyway.

### Not busy-waiting
When there's nothing fetchable, a worker must wait. The bad way is
`while (!task) task = pop()`, which spins at 100% CPU. The good way is `Signal`:
the worker sleeps until either
- the **timeout** fires (the frontier said "next domain opens in 730ms"), or
- someone calls **`notifyAll()`** (new URLs added, a fetch finished, robots.txt loaded).

### How the crawl knows it's finished
Frontier empty **and** nothing in flight **and** no robots.txt loading. All three
are needed, because an in-flight page might discover more links. The first worker
to see this wakes the others so they exit too.

### Connection pooling
A new HTTPS connection costs a TCP handshake plus a TLS handshake, several round
trips (~100–300ms across the world). The undici `Agent` keeps sockets alive
(`keepAliveTimeout`) so consecutive requests to the same host reuse them. That's
also why we always `body.cancel()` responses we don't read: an unread body keeps
the socket busy.

---

## 8. HTTP fetching details (`fetchStatic.ts`)

- **Redirects are links.** We use `redirect: 'manual'`. A 301/302/307/308 is
  returned to the scheduler as a new URL, so the target passes through dedup,
  robots.txt, and the target domain's rate limit. Auto-following would silently
  fetch from a different domain without asking politeness. We cap chains at 5 hops.
- **Only download what you'll use.** Non-HTML or non-2xx → cancel the body.
- **Never trust the server's size.** `readCapped` streams the body and aborts
  past 5 MB. A broken endpoint can stream forever.
- **Timeouts on everything.** `AbortSignal.timeout(15s)`. Without it, one hung
  server would permanently occupy a worker.
- **Charset:** decode using `charset=` from Content-Type (default UTF-8).
- **Compression:** undici sends `Accept-Encoding: gzip, br` and decompresses for us.
- **Identify yourself.** Our User-Agent is `CrawlscopeBot/0.1 (+contact URL)`.
  Site owners can look us up, contact us, or write robots.txt rules for us.
  **Put your real GitHub URL in `config.ts`.**

---

## 9. Parsing (`parse.ts`)

**cheerio** parses HTML into a DOM tree queryable with CSS selectors, without
running JavaScript. That's exactly what a static crawler sees. (Pages that build
their content with JS will look empty; that's Phase 2.)

Details that matter:
- **`<base href>`** changes what relative links resolve against.
- **`<meta name="robots" content="nofollow">`** means don't follow this page's
  links. **`rel="nofollow"`** on a single `<a>` means skip that link. We honor both.
- **`<link rel="canonical">`**: the site's preferred URL for this content. If it
  differs from the current URL, we mark the canonical as seen so we don't fetch
  it again.
- **Main content:** strip `script/style/nav/header/footer/aside/form`, prefer
  `<main>` or a single `<article>` (if it holds a real share of the text),
  otherwise use `<body>`. (Phase 2 fixed a bug here, see `02-render-tier.md` §3.) Simple, but it keeps nav menus
  out of the content hash. Otherwise every page on a site would share 80% of its
  text.

---

## 10. Priority: what to crawl first (`scheduler.ts`)

```
task priority = 1.0 · [domain never fetched] + 1.0 · 1/(depth+1)
domain score  = task priority + 0.5 · (fraction of the domain's budget left)
```

- **Shallow first:** pages near a seed (homepages, top docs) are usually more
  important than page 47 of an archive.
- **Diversity:** new domains and under-crawled domains get a boost. For a search
  engine, 100 pages from 100 sites is worth more than 100 pages from one site.
  This is "maximize coverage" from the job description.
- **Per-domain budget** (`maxPagesPerDomain`) stops one huge site from eating the
  whole crawl. In the real run, `budget dropped: 5949` shows how much it held back.

Real crawlers add signals like PageRank-style link counts, how often a page
changes (recrawl scheduling), and URL patterns that predict junk.

---

## 11. Metrics (`metrics.ts`)

- **pages/sec** is a **rolling window** (last 10s), not total ÷ elapsed. A rolling
  window shows the current rate; an all-time average hides stalls.
- **p50 / p99 latency.** p50 (the median) is the typical fetch. p99 is the slowest
  1%. Averages hide tails: if 99 requests take 100ms and one takes 30s, the mean
  is ~400ms and describes nobody. p99 is where the problems show up, and with
  millions of fetches "1%" is a lot of requests.
- We compute percentiles over the last 1000 fetches (sort and pick by rank). At
  scale you'd use a streaming sketch (t-digest, HDR histogram) instead of sorting.

---

## 12. What the real run taught us: throughput = breadth × politeness

Our 80-page run over 12 seed sites:

```
pages fetched   80  (9.35 pages/s)
domains         12
p50=268ms  p99=2960ms
```

Look at the arithmetic. With 1 request/sec/domain and 12 domains, the ceiling is
**~12 pages/s** no matter how many workers or how fast the machine. (Hacker News
at 1 per 30s barely counts.) We hit 9.35.

**This is the most important idea in crawler design: politeness caps the speed
per domain, so throughput comes from crawling many domains at once.**

100M pages/day ≈ **1,157 pages/sec** sustained. At ~1 req/s per domain, that
means 1,000+ domains in flight at any moment, which means a frontier spanning
millions of domains. That's why the design shards **by domain** (Phase 4): each
machine owns a disjoint set of domains, so per-domain politeness stays correct
with no coordination between machines.

---

## 13. What's next

- **Phase 2 (done, see `02-render-tier.md`):** Playwright + CDP render tier,
  escalation heuristic, render affinity, anti-bot detection.
- **Phase 3:** WebSocket metrics server + Next.js live dashboard.
- **Phase 4:** README with the sharding design (consistent hashing), measured
  numbers, and optionally a Redis-backed frontier with 2 worker processes.

---

## 14. Exercises (do these to really learn it)

1. **Break politeness on purpose (locally only!).** Set `perDomainConcurrency: 4`
   and `--delay 0` against the fixture server. Watch the server log timestamps
   bunch up. Then undo it.
2. **Bloom filter experiment.** In a scratch file, create `new BloomFilter(1000, 0.01)`,
   add 1000 random strings, then test 100,000 *different* strings. Count false
   positives. Is it close to 1%? Now add 5000 items to the same filter. What
   happens to the rate, and why?
3. **Add a canonicalization rule.** Strip a trailing `/index.html`. Write down one
   case where that would be wrong.
4. **Change the priority weights.** Set `W.depth = 5`. Does the crawl go wider
   or deeper? Check depths in `data/pages.jsonl` with
   `jq .depth data/pages.jsonl | sort | uniq -c`.
5. **Add a fixture route** that returns `503` with `Retry-After: 3` forever.
   Predict what happens (how many attempts, total time), then run it and check.
6. **Read the heap code** and draw the array as a tree on paper after pushing
   priorities 5, 3, 8, 1, 9.
