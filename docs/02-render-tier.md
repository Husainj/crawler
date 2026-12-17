# Phase 2: JavaScript rendering, CDP, and anti-bot handling

Phase 1 crawled what the server sends. Phase 2 handles pages where the server
sends almost nothing and **JavaScript in the browser builds the page**. It also
adds detection of bot challenges, so we back off instead of storing garbage.

New files: `escalate.ts`, `fetchRender.ts`, `antibot.ts`, `semaphore.ts`.
Changed: `engine.ts` (two-tier flow), `politeness.ts` (affinity, abandon, token
debt), `parse.ts` (client redirects, better content extraction), `metrics.ts`.

```bash
npm run fixture                                                   # terminal 1
npm run crawl -- --seeds test/seeds.local.json --delay 200 -v     # terminal 2
npm run crawl -- --max-pages 120 -v                               # real sites
npm run crawl -- --no-render                                      # static only, for comparison
```

---

## 1. Why some pages are empty to a crawler

Two ways to build a web page:

**Server-side rendering (SSR):** the server runs the template and sends finished
HTML. `curl` sees everything. Most of the web (Wikipedia, docs sites, news) and
most modern framework apps (Next.js, Nuxt) work this way by default.

**Client-side rendering (CSR / SPA):** the server sends a shell:

```html
<div id="root"></div>
<script src="/bundle.js"></script>
```

The browser downloads the JS, calls an API, and builds the DOM. `curl` (and our
static fetcher) sees an empty `<div>`.

You saw both in the real crawl. `quotes.toscrape.com/js/` arrives as
`var data = [{ "tags": [...], "author": ... }]` inside a script tag. Static text
is just "Quotes to Scrape Login". After rendering: 1,414 characters of actual
quotes.

---

## 2. Two-tier fetching: cheap first, expensive only when needed

| | Static GET | Headless browser render |
|---|---|---|
| Our measured latency (p50) | ~140–240 ms | ~2,200–2,800 ms |
| Requests to the site | 1 | 10–100+ (JS, CSS, API calls) |
| Memory | ~KB | ~50–100 MB per tab |
| CPU | parse HTML | run a whole JS engine + layout |

Rendering is roughly **20–50× more expensive**, and it costs the *site* more too.
So the rule is: **fetch statically, and escalate to the browser only when the
static HTML is clearly an empty shell.**

In our real crawl only **1 of 120 pages** needed rendering. That ratio is the key
number for capacity planning: the "render farm" is sized to the JS fraction of
the web, not to total throughput.

### Engine flow (`engine.ts → process()`)

```
1. fetch            static GET (or render directly if the domain has "render affinity")
2. challenge?       bot wall → abandon domain, stop       ← BEFORE parsing anything
3. redirect?        3xx → hand the target to the scheduler
4. usable?          non-2xx / non-HTML → done
4b. client redirect meta-refresh / location="..." → treat as a redirect, no browser
5. escalate?        decideRender() says it's a shell → wait for a token → render → re-parse
6. finish           canonical, content dedup, enqueue links, store
```

**Order matters, and each placement has a reason:**
- **Challenge check first.** A challenge page must never be parsed, stored, or
  have its links followed.
- **Escalation before content dedup.** Every page of a SPA has the *same* empty
  shell HTML, so the same hash. Dedup on the static version would call every page
  after the first a "duplicate" and we'd never render them.
- **Client-redirect check before escalation.** We found a typescriptlang.org page
  whose entire HTML is `<script>window.location.href="https://webpack.js.org/..."</script>`.
  The browser spent 2 seconds discovering a URL a regex can read in microseconds.

---

## 3. The escalation heuristic (`escalate.ts`)

**The trap:** framework markers alone don't mean "needs rendering". Next.js
pages contain `__NEXT_DATA__` *and* the full server-rendered content. Escalating
every Next.js site would multiply cost for nothing. (`nextjs.org` and `react.dev`
are in our seeds. Neither was escalated, which is correct.)

So every rule pairs "looks like a JS app" with "but has little text":

| Rule | Condition | Catches |
|---|---|---|
| `empty-body` | visible text < 200 chars **and** has scripts | classic SPA shells |
| `spa-shell` | empty `<div id="root|app|__next">` **and** text < 1000 | shells with a bit of chrome |
| `noscript-warning` | `<noscript>…enable JavaScript…` **and** text < 1500 | apps that admit they need JS |
| `script-heavy` | > 60% of the HTML is inline script, little text, < 5 links | pages hydrating from embedded JSON |

The fixture's `/ssr` page has `__next` and `__NEXT_DATA__` markers but 1,600
characters of text. It correctly stays static.

### Precision vs. recall
A heuristic can make two kinds of mistakes:
- **False positive** (rendered when it didn't need to): wastes 2+ seconds and
  load on the site.
- **False negative** (didn't render when it should have): we store an empty page
  and miss its links.

### A false positive we actually hit
The first real run escalated `books.toscrape.com`, a plain static site. The
cause was in the *parser*, not the heuristic. Main-content extraction took
`$('article').first()`, and that page has 20 `<article>` product cards. One card
had about 100 chars, so it looked "empty".

Two fixes, both worth remembering:
1. **Measure the right thing.** "Is this page empty?" is a question about the
   *whole body*, so escalation now uses `bodyTextLength`, not main content.
2. **Make extraction robust.** Use `<main>` or a *single* `<article>` only if it
   holds at least 20% of the page's text; otherwise use the whole body.

After the fix: 5 escalations went down to 1, and the 1 is the genuine JS page.
This is how heuristics get built in practice: run on real data, inspect every
surprise, fix the root cause.

---

## 4. Playwright and CDP (`fetchRender.ts`)

### The layers
```
our code ──► Playwright API (goto, content, newContext)
                 │
                 ▼  speaks…
          Chrome DevTools Protocol (CDP): JSON messages over a WebSocket/pipe
                 │
                 ▼
          Chromium (headless)
```

**CDP** is the low-level protocol Chrome exposes for debugging. The DevTools
panel in your browser uses it, and so do Puppeteer and Playwright. It's organized
into **domains** (`Network`, `Page`, `Fetch`, `Runtime`, `DOM`…). Each domain has
**commands** you `send` and **events** you listen to. The job posting names CDP
because at crawl scale you often need control the high-level API doesn't offer.

We open a raw CDP session per page: `ctx.newCDPSession(page)`.

### What we do with CDP

**1. Block useless resources (`Fetch` domain):**
```ts
await cdp.send('Fetch.enable', { patterns: [{ resourceType: 'Image', requestStage: 'Request' }, ...] });
cdp.on('Fetch.requestPaused', e => cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'BlockedByClient' }));
```
Matching requests are **paused** before they leave the browser, and we fail them.
Images, fonts and media never contain links or text, so blocking them speeds up
renders and saves the site bandwidth. Because the pattern names only those
resource types, HTML/JS/XHR requests are never paused and pay no overhead.
Proof from the fixture: the SPA shell has `<img src="/big.png">`, and `/big.png`
**never appears in the server log**.

**2. Observe traffic (`Network` domain):**
`Network.requestWillBeSent` fires for every request; `Network.loadingFinished`
reports bytes. We count the total, the same-host requests, and the bytes. The
same-host count feeds politeness (section 6).

### Waiting for "done"
When is a SPA "loaded"? There's no perfect answer:
- `load` / `domcontentloaded`: the HTML is parsed, but the SPA may not have
  fetched its data yet.
- `networkidle`: no requests for 500ms. Good for SPAs, but analytics beacons,
  chat widgets and long-polling can keep a page "busy" **forever**.

Our strategy: `goto(…, { waitUntil: 'domcontentloaded' })`, then wait for
`networkidle` **capped at 3 seconds**. Always put a ceiling on "wait until X";
on the open web, X sometimes never happens.

Then `page.content()` serializes the **live DOM** (after JS ran) back to HTML,
and the same `parseHtml()` handles it. Both tiers converge on one parser.

### Resource management: the real engineering
A browser is the heaviest thing in the crawler. The rules:
- **Lazy launch:** Chromium starts only when the first page needs rendering.
  `--no-render` crawls, or crawls with no JS pages, never pay for it.
  `browserPromise` is cached, so 5 workers escalating at once share **one**
  launch instead of racing to start 5 browsers.
- **Context pool:** a `BrowserContext` is like a fresh incognito profile. We
  reuse a few and `clearCookies()` between uses, so one site's cookies never leak
  into another's render.
- **Semaphore cap** (`renderConcurrency: 2`): 16 workers may want to render;
  only 2 tabs are open at a time. The rest wait in a FIFO line. This bounds memory.
- **Crash recovery:** on the `disconnected` event we drop the browser, and the
  next render relaunches it.
- **Cleanup in `finally`:** pages are closed and contexts returned even when a
  render throws or times out. A leaked tab per error would kill a long crawl.
- **Honest identity:** the browser context uses **our bot User-Agent**, not a
  fake Chrome one.

### The semaphore (`semaphore.ts`)
A classic concurrency primitive: N permits. `acquire()` takes one or waits in
line; `release()` hands it to the next waiter. `with(fn)` wraps
acquire/try/finally/release, so a permit can't leak on error. (Compare with
`Signal` from Phase 1: Signal says "something changed, wake up and check";
Semaphore says "at most N at once".)

---

## 5. Render affinity: learning per domain (explore/exploit)

On a pure-SPA domain, *every* page gets fetched twice: a static GET that comes
back empty, then a render. That's a wasted request per page, to the same site.

So politeness tracks per domain `staticOk` vs `rendered`. Once a domain has
**≥ 4 decisions and ≥ 75% needed rendering**, we skip the static fetch and render
directly.

But what if the domain changes, or the first pages were unrepresentative? If we
only ever render, we never collect evidence that static would work. This is the
**explore/exploit trade-off** (the same idea behind multi-armed bandits and A/B
testing). We mostly *exploit* what we learned, but every 10th page on a
render-first domain still goes static to re-check (*explore*).

Fixture proof: `[::1]` items 1–3 show `[escalated]` (static + render, two
requests each). Items 4–6 have no tag: they were rendered first, and the server
log shows a single request each.

---

## 6. Politeness for rendered pages

A render isn't one request. The page loads JS bundles, calls APIs, and so on,
and a token bucket that charges "1 token per page" undercounts the load. Two fixes:

1. **The render is a second request:** after the static fetch, the engine calls
   `politeness.waitForToken(domain)` before rendering, so the rate limit still
   holds between the two. The worker keeps the domain's in-flight slot the whole
   time, so no other worker can slip a request in between.
2. **Token debt:** after a render, we charge 1 extra token per 10 same-host
   subrequests (max 5). `TokenBucket.charge()` lets the balance go **negative**;
   `msUntilToken()` then naturally returns a longer wait. JS-heavy domains slow
   themselves down automatically, and no special-case code is needed in the scheduler.

---

## 7. Anti-bot: detect, don't evade (`antibot.ts`)

Bot-management services (Cloudflare, Akamai, DataDome, HUMAN/PerimeterX) answer
suspected bots with a **challenge page**. It often comes as 403/503, but
sometimes as 200 with a JS puzzle.

**Why detection matters even if you never evade:** a crawler that misses
challenges stores thousands of identical "Just a moment..." pages as "content".
It also follows their links and keeps hammering a site that's actively saying no.

### Signatures
- **Headers (cheapest, most reliable):** `cf-mitigated: challenge`, `x-datadome`.
- **Strong HTML markers** (only appear on challenge pages): Cloudflare's
  `<title>Just a moment...</title>`, `/cdn-cgi/challenge-platform/`, DataDome's
  `captcha-delivery.com`, PerimeterX's `px-captcha`, Akamai's
  `Access Denied … Reference #`.
- **Weak markers** (CAPTCHA widgets, "verify you are human"): legit pages have
  these too, like a contact form with reCAPTCHA. They count **only** if the status
  is 401/403/429/503 **or** the page has almost no other text. Same
  precision-vs-recall reasoning as escalation.

For this to work, `fetchStatic` now keeps the first 64 KB of 401/403/429/503 HTML
bodies. Before, it discarded all non-2xx bodies.

### Policy: abandon the domain for this crawl
On a detected challenge, `scheduler.abandonDomain()`:
- marks the domain abandoned (politeness gate → ∞),
- drops its queued URLs from the frontier (`frontier.dropDomain()`),
- rejects future links to it in `add()`,
- disables retries for it.

Fixture proof: `127.0.0.1` received **exactly one page request** and then nothing.

**What we deliberately do not do:** fake a browser User-Agent, use "stealth"
plugins that hide automation, solve CAPTCHAs, or rotate IPs/proxies. A challenge
means the site owner doesn't want automated traffic. Respecting that is the
ethical choice, and for a company whose business depends on being welcome on the
web, it's also the practical one. In the demo video, **say this explicitly.**

Real crawlers at scale also: whitelist with site owners, publish their IP ranges
so sites can verify them, and track challenge rates per domain over time.

---

## 8. Metrics added
- `staticCount` / `renderCount`: final tier of each page; `renderFirstCount`
- `escalations`: why pages were escalated (`empty-body`, `spa-shell`, …, `render-failed`)
- `challenges`: by vendor
- separate latency percentiles per tier (`p50/p99` static, `renderP50/P99`)
- `blockedSubrequests`, `renderInFlight`, `renderQueued`
- `domains`: per-domain table rows (state, delay, backoff, rendered vs static) for the Phase 3 dashboard

Note the split between a **page** (one task) and a **fetch** (one network
operation). An escalated page = 2 fetches. Mixing those units would make
throughput numbers lie.

---

## 9. Exercises

1. Run the real crawl with `--no-render` and compare the stored text for
   `quotes.toscrape.com/js/` with the rendered version (`jq` the JSONL).
2. Add `'Stylesheet'` to `BLOCKED_TYPES`. Measure render p50 before and after.
   Can you think of a page where blocking CSS would change the extracted content?
   (Hint: lazy-loading that depends on layout.)
3. Change `renderIdleMs` to 0 and re-run the fixture. Do SPA pages still get
   their content? Why? (Hint: when does `/api/page` get called relative to
   `domcontentloaded`?)
4. Write a fixture page that triggers a **false positive** for `script-heavy`:
   a legit page with lots of inline JSON but real content in it. Then adjust the rule.
5. Add a fixture route that returns 200 with `<title>Just a moment...</title>` (a
   challenge disguised as success). Confirm it's still detected, and explain why
   the strong marker list doesn't care about status.
6. Explore/exploit: set `AFFINITY_RECHECK_EVERY` to 2, then to 1000. What do you
   trade off in each case?
