# Phase 3: live metrics streaming and the dashboard

Phase 3 makes the crawler observable. A **WebSocket server** inside the crawler
pushes live state, and a **Next.js dashboard** renders it.

```bash
npm run dashboard                         # terminal 1: http://localhost:3000
npm run crawl -- --max-pages 500          # terminal 2: crawl + stream on ws://127.0.0.1:4000/ws
npm run screenshot                        # save data/dashboard.png
```

The dashboard can be opened before, during, or after a crawl. After the crawl
finishes, the crawler keeps serving the final state until you press Ctrl-C
(`--exit` quits immediately; `--no-serve` disables the server).

New files: `src/server.ts`, `src/protocol.ts`, `scripts/screenshot.ts`, and the
whole `dashboard/` app.

---

## 1. Push vs. poll: why WebSocket

**Polling:** the browser asks `GET /metrics` every second. Each ask is a full
HTTP request with headers. Most answers repeat what the browser already knew,
and updates arrive up to a second late.

**WebSocket:** the browser opens one connection, which starts as HTTP and then
switches protocols via an `Upgrade: websocket` handshake. After that it's a
two-way message channel over one TCP socket, and the server **pushes** whenever
it wants. That's the right shape for live dashboards, chat and multiplayer games.

We keep plain HTTP endpoints too: `GET /snapshot` (JSON, handy with `curl`) and
`GET /healthz`. Same server, same port: the `ws` library attaches to Node's HTTP
server and only takes over requests to `/ws`.

---

## 2. The protocol (`src/protocol.ts`)

Programs talking over a network need a written contract. Ours is a TypeScript
**discriminated union**:

```ts
type ServerMessage =
  | { type: 'hello';    meta; status; snapshot; series; events }  // once, on connect
  | { type: 'snapshot'; status; snapshot }                        // every 500 ms
  | { type: 'point';    point }                                   // every 1 s
  | { type: 'events';   events; dropped }                         // every 250 ms
```

`switch (msg.type)` narrows the type in each branch, so the compiler checks that
you only read fields that message actually has. The dashboard keeps a copy in
`dashboard/lib/protocol.ts`. (A larger project would publish a shared package so
the two can't drift.)

### Design decisions in the protocol
- **Different data, different rates.** Counters change constantly, so a snapshot
  every 500ms is smooth enough. The time series needs one point per second.
  Per-page events are batched every 250ms. **Never one message per page:** at
  Exa's 1,000+ pages/s that would flood every browser and burn CPU on JSON.
- **Late joiners catch up.** Open the dashboard mid-crawl and `hello` carries the
  last hour of series points and the last 60 seconds of events. You saw the bug
  that made this matter: the first version replayed only 150 events, about 14
  seconds at 11 pages/s, so the 60-second lanes were mostly empty for anyone
  joining late. The fix: replay by **time window** (60s), capped by **count**
  (3,000) so a fast crawl can't make `hello` huge. When something has a natural
  unit (time), bound by that first and use count as a safety cap.
- **Sampling, honestly.** If more than 200 events arrive in one 250ms batch, the
  feed keeps 200 and reports `dropped`. The counters in the snapshot stay exact,
  so the feed is a sample but the numbers never lie.

---

## 3. Backpressure

What if a dashboard can't keep up, like a browser tab in the background or a
slow connection? `ws.send()` doesn't block. It queues bytes in memory until TCP
can send them. A stuck client means an ever-growing queue on the **crawler's**
side, which eventually becomes an out-of-memory crash caused by a viewer.

`ws.bufferedAmount` tells us how many bytes are queued for a client. Over 1 MiB,
we skip sending to that client until it drains. Snapshots are full state, so a
skipped one is simply replaced by the next. Nothing is lost that matters.

This is **backpressure**: a slow consumer must slow down or shed load at the
producer, not silently pile up buffers. It's the same idea as a crawler's
`maxQueueSize`, Node stream `highWaterMark`, and Kafka consumer lag. Wherever a
fast producer meets a slow consumer, decide explicitly what happens.

Also: **serialize once, send to all.** `broadcast()` calls `JSON.stringify` one
time per message, not once per client.

---

## 4. Freezing time when the crawl ends

The second bug the screenshots caught: after a crawl finished, the elapsed clock
kept ticking and the lanes scrolled into emptiness. The server keeps sending
snapshots after the crawl (so the dashboard stays live), and each one was stamped
`Date.now()`. The fix is `Metrics.finishedAt`: once set, snapshots report that
moment as "now", so the elapsed time, the rolling rate, and the lanes' right edge
all freeze. The series stops growing too. **The data's clock is not the wall
clock.**

---

## 5. The dashboard client (`dashboard/lib/useCrawlStream.ts`)

### State with `useReducer`
Every WebSocket message becomes an action, and one pure `reducer(state, action)`
returns the next state. All state transitions live in one function you can read
top to bottom, and test without a browser.

### Reconnecting: exponential backoff with jitter
If the crawler isn't running, or restarts, the hook retries after roughly
0.5s → 1s → 2s → 4s → … capped at 10s. Each delay is randomized ("equal
jitter": half fixed, half random). Without jitter, every open dashboard
reconnects at exactly the same moment, and a server that just recovered gets
stampeded (the "thundering herd"). This is the client-side mirror of the
crawler's own 429 backoff from Phase 1.

### Clock offset
Event timestamps come from the crawler's clock. The hook records
`serverTime − browserTime` from each snapshot, so the lanes stay correct if the
dashboard ever runs on a different machine than the crawler.

### Effects and cleanup
The `useEffect` that opens the socket returns a cleanup function that closes it
and cancels the retry timer. React runs effects twice in development on purpose,
to surface missing cleanups. Without cleanup you'd leak a socket every time.

---

## 6. Next.js 16 specifics

The installed Next.js has breaking changes, and its own docs live in
`dashboard/node_modules/next/dist/docs/`. Two things mattered:

- **Cache Components is on** (`cacheComponents: true`). Next prerenders as much
  as possible at build time, including an initial HTML render of client
  components. So a client component **must not call `Date.now()` during
  render**: the prerendered value would be the build server's time, not the
  viewer's. Our clock lives in state, starts at 0, and is set from an effect
  (`useServerClock`), which only runs in the browser.
- `app/page.tsx` is a **Server Component** that just renders the client
  `<Dashboard/>`. The build shows `○ /` (static): a tiny prerendered shell, with
  everything live happening client-side over the WebSocket.

---

## 7. Design: why it looks the way it does

The brief: Exa engineers will watch a 60–90 second video. The dashboard's job is
to make the crawler's *ideas* visible, not to show every metric.

### The hero: domain lanes
One row per site, one mark per request, the last 60 seconds scrolling left. This
turns the Phase 1 lesson into a picture:
- **Politeness:** marks within a row are evenly spaced.
- **Breadth = throughput:** many rows active in parallel.
- **Crawl-delay:** Hacker News has two marks 30s apart while everyone else has dozens.
- **Render cost:** marks are drawn as wide as the request took, so a browser
  render is a fat orange bar beside thin blue ticks.
- **Bot walls:** one red mark, then silence.

**The rendering trick:** each mark is positioned by *absolute* time on a long
track (`left = (t − crawlStart) / 60s`). As time passes, only the track's CSS
`transform` changes, once per second, with `transition: transform 1s linear`. The
browser interpolates smoothly between updates, React re-renders once per second
instead of 60 times, and the marks never move in the DOM. Reduced-motion users get
the once-per-second step without the glide.

### Data-viz rules applied
- **No dual-axis charts.** "Sites reached" (0–12) and "pages crawled" (0–700)
  have different scales. Putting both on one chart with two y-axes invents a
  visual relationship, because the alignment of the scales is arbitrary. They get
  two small charts on a shared time axis instead.
- **No donut for static vs. rendered.** A two-part whole is a single segmented
  bar with direct labels. Comparing lengths beats comparing angles.
- **Color has jobs, and they don't mix.** Blue = static, orange = rendered (both
  checked with a colorblind-safety validator against the navy background). Green,
  amber and red are *reserved* for status (HTTP codes, site state) and always sit
  next to a text label, so color is never the only signal. Single-series lines are
  neutral light gray, so a throughput line is never mistaken for "static".
- **Failed requests are hollow,** a shape difference that works without color.
- **Text carries the numbers.** Bars show their values as text; charts have hover
  tooltips; no number on every point.

### Avoiding the generic look
A default "ops dashboard" is a grid of identical rounded cards on near-black,
with a donut and a monospace font. Instead: sections divided by hairlines rather
than boxed, deep navy instead of black, one variable typeface (Bricolage
Grotesque) whose condensed display cut forms the wordmark, sentence-case labels,
and copy that says what each panel shows. Boldness is spent in one place, the
lanes. Everything else is quiet.

### The pitch, computed live
"From this machine to 100 million pages a day" takes this run's own peak rate,
divides by active sites to get the per-site pace, and computes how many sites
must be in flight to hit 1,157 pages/s. That number (~1,300 at a 1 s/site delay)
is the argument for sharding by domain, calculated on screen from real data.

---

## 8. Exercises

1. Open the dashboard, start a crawl, then **kill the crawler** (Ctrl-C twice).
   Watch the status pill count down retries. Restart the crawler. Does the
   dashboard recover on its own? Which part of the code makes that happen?
2. In Chrome DevTools → Network → WS, click the `/ws` connection and watch the
   frames. Estimate bytes per second. What would it be at 1,000 pages/s with the
   per-page events uncapped?
3. Simulate a slow client: in `server.ts`, log whenever a send is skipped for
   backpressure, then throttle the tab with DevTools' network throttling.
4. Add a `/metrics` endpoint in Prometheus text format (one of the design doc's
   stretch goals): `crawlscope_pages_total 700`, and so on.
5. Change `WINDOW_MS` in `DomainLanes.tsx` to 15 seconds. What becomes easier to
   see, and what gets lost?
6. The scale-out panel assumes per-site pace stays constant. Name two reasons
   real crawls at scale would differ (hint: robots Crawl-delay distribution,
   render fraction).
