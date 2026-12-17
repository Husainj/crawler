/**
 * server.ts — streams live crawl metrics to the dashboard over WebSocket,
 * and (in service mode) lets the dashboard start and stop crawls.
 *
 * Why WebSocket and not "the dashboard polls GET /metrics every second"?
 *   - Polling: the client asks repeatedly; each ask is a full HTTP request.
 *     Most answers repeat what it already knew, and updates arrive late.
 *   - WebSocket: one long-lived TCP connection. After an HTTP "upgrade"
 *     handshake, either side can send messages any time. The server PUSHES
 *     when data changes. Ideal for live dashboards.
 *
 * Design choices worth noticing:
 *   1. Different data, different rates. Snapshots every 500ms, time-series
 *      points every 1s, crawl events batched every 250ms. Not one message
 *      per crawled page: at 1,000 pages/s that would flood the browser.
 *   2. Late joiners catch up. A dashboard opened mid-crawl gets a `hello`
 *      with the history (series ring buffer + recent events). Starting a new
 *      crawl sends every client a fresh `hello`, which resets its view.
 *   3. Backpressure. If a client can't keep up (slow network, background
 *      tab), its socket buffer grows. We skip sending to it until the buffer
 *      drains, so one slow viewer can't make the crawler buffer unbounded memory.
 *   4. Bound to 127.0.0.1 only, and control requests are accepted only from
 *      the dashboard's origin. A server on localhost is reachable by ANY web
 *      page open in your browser: without the Origin check, a malicious site
 *      could POST /crawl and make your machine crawl whatever it wants.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import type { CrawlConfig } from './config.js';
import type { Engine } from './engine.js';
import type { CrawlEvent } from './metrics.js';
import type { CrawlMeta, CrawlStatus, SeriesPoint, ServerMessage } from './protocol.js';

const SNAPSHOT_MS = 500;
const POINT_MS = 1000;
const EVENTS_MS = 250;
const MAX_SERIES = 3600;          // 1 hour at 1 point/s
const REPLAY_WINDOW_MS = 60_000;  // late joiners get the last minute of events (the lanes' window)...
const MAX_RECENT_EVENTS = 3000;   // ...capped, so a fast crawl can't make `hello` huge
const MAX_EVENTS_PER_BATCH = 200;
const MAX_BUFFERED_BYTES = 1 << 20; // 1 MiB of unsent data → client is too slow, skip it
const MAX_BODY_BYTES = 16 * 1024;

/** Origins allowed to control the service (the dashboard). Override with CRAWLSCOPE_ALLOWED_ORIGINS. */
const ALLOWED_ORIGINS = new Set(
  (process.env.CRAWLSCOPE_ALLOWED_ORIGINS ?? 'http://localhost:3000,http://127.0.0.1:3000').split(','),
);

export interface ControlResult { status: number; body: Record<string, unknown> }

/** Service mode: what to do when the dashboard asks to start, stop or clear a crawl. */
export interface CrawlControl {
  start(params: Record<string, unknown>): ControlResult;
  stop(): ControlResult;
  reset(): ControlResult;
}

export class MetricsServer {
  status: CrawlStatus = 'idle';
  private engine: Engine | null = null;
  private meta: CrawlMeta | null = null;
  private detach: (() => void) | null = null;
  private readonly http: Server;
  private readonly wss: WebSocketServer;
  private series: SeriesPoint[] = [];
  private recentEvents: CrawlEvent[] = [];
  private pendingEvents: CrawlEvent[] = [];
  private droppedEvents = 0;
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(private readonly port: number, private readonly control?: CrawlControl) {
    this.http = createServer((req, res) => this.onRequest(req, res));
    this.wss = new WebSocketServer({
      server: this.http,
      path: '/ws',
      // Browsers always send Origin on WebSocket upgrades; tools like curl don't.
      verifyClient: ({ origin }: { origin?: string }) => !origin || ALLOWED_ORIGINS.has(origin),
    });
    this.wss.on('connection', (ws) => this.onConnection(ws));
  }

  /** Start streaming a (new) crawl. Every connected dashboard gets a fresh `hello`. */
  attach(engine: Engine, cfg: CrawlConfig, seeds: string[]): void {
    this.detach?.();
    this.engine = engine;
    this.meta = {
      startedAt: engine.metrics.startedAt,
      seeds,
      maxPages: cfg.maxPages,
      globalConcurrency: cfg.globalConcurrency,
      perDomainConcurrency: cfg.perDomainConcurrency,
      defaultCrawlDelayMs: cfg.defaultCrawlDelayMs,
      renderEnabled: cfg.renderEnabled,
      renderConcurrency: cfg.renderConcurrency,
      userAgent: cfg.userAgent,
      stayOnSeedDomains: cfg.stayOnSeedDomains,
      outputFile: cfg.outputFile,
    };
    this.status = 'running';
    this.series = [];
    this.recentEvents = [];
    this.pendingEvents = [];
    this.droppedEvents = 0;

    const onCrawl = (e: CrawlEvent) => {
      this.recentEvents.push(e);
      while (
        this.recentEvents.length > MAX_RECENT_EVENTS ||
        (this.recentEvents.length && e.t - this.recentEvents[0].t > REPLAY_WINDOW_MS)
      ) this.recentEvents.shift();
      if (this.pendingEvents.length < MAX_EVENTS_PER_BATCH) this.pendingEvents.push(e);
      else this.droppedEvents++; // feed is a sample at high rates; counters stay exact
    };
    engine.metrics.on('crawl', onCrawl);
    this.detach = () => engine.metrics.off('crawl', onCrawl);

    this.broadcast(this.hello());
  }

  start(): Promise<void> {
    this.timers.push(
      setInterval(() => {
        if (this.engine) this.broadcast({ type: 'snapshot', status: this.status, snapshot: this.engine.snapshot() });
      }, SNAPSHOT_MS),
      setInterval(() => this.samplePoint(), POINT_MS),
      setInterval(() => this.flushEvents(), EVENTS_MS),
    );
    return new Promise((resolve) => this.http.listen(this.port, '127.0.0.1', resolve));
  }

  /** Mark the crawl finished and push one final state immediately. */
  markDone(): void {
    if (!this.engine) return;
    this.flushEvents();
    this.samplePoint(); // one final point, then the series stops growing
    this.status = 'done';
    this.broadcast({ type: 'snapshot', status: this.status, snapshot: this.engine.snapshot() });
  }

  /**
   * Forget the finished crawl and go back to "idle, nothing to show".
   * The reset happens HERE, not just in the browser: the server is the source
   * of truth, so a browser-only reset would come back on the next reconnect
   * or page reload (the `hello` would replay the old crawl). Broadcasting the
   * empty `hello` also resets every other open dashboard tab.
   */
  reset(): void {
    this.detach?.();
    this.detach = null;
    this.engine = null;
    this.meta = null;
    this.status = 'idle';
    this.series = [];
    this.recentEvents = [];
    this.pendingEvents = [];
    this.droppedEvents = 0;
    this.broadcast(this.hello());
  }

  markStopping(): void {
    if (this.status === 'running') this.status = 'stopping';
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    for (const ws of this.wss.clients) ws.close(1001, 'server shutting down');
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  get clientCount(): number {
    return this.wss.clients.size;
  }

  // ------------------------------------------------------------------ HTTP

  private onRequest(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    const originAllowed = !origin || ALLOWED_ORIGINS.has(origin);
    if (origin && originAllowed) {
      // CORS: tell the browser the dashboard may read our responses and send JSON.
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('vary', 'origin');
      res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
      res.setHeader('access-control-allow-headers', 'content-type');
    }
    const path = (req.url ?? '/').split('?')[0];

    // Preflight: a browser asks permission before a cross-origin JSON POST.
    if (req.method === 'OPTIONS') {
      res.statusCode = originAllowed ? 204 : 403;
      return void res.end();
    }

    if (req.method === 'GET' && path === '/snapshot') {
      return this.json(res, 200, { status: this.status, meta: this.meta, snapshot: this.engine?.snapshot() ?? null });
    }
    if (req.method === 'GET' && path === '/healthz') {
      return this.json(res, 200, { ok: true, status: this.status, canControl: Boolean(this.control) });
    }

    if (req.method === 'POST' && (path === '/crawl' || path === '/stop' || path === '/reset')) {
      if (!this.control) return this.json(res, 404, { error: 'This crawler was started from the command line, so it can\'t be controlled from the dashboard. Run `npm run app` instead.' });
      if (!originAllowed) return this.json(res, 403, { error: 'Requests from this origin are not allowed.' });
      if (path === '/stop' || path === '/reset') {
        const r = path === '/stop' ? this.control.stop() : this.control.reset();
        return this.json(res, r.status, r.body);
      }
      return this.readJson(req, (err, body) => {
        if (err) return this.json(res, 400, { error: err });
        const r = this.control!.start(body ?? {});
        this.json(res, r.status, r.body);
      });
    }

    this.json(res, 404, { error: `Not found. WebSocket endpoint: ws://127.0.0.1:${this.port}/ws` });
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  }

  private readJson(req: IncomingMessage, cb: (err: string | null, body?: Record<string, unknown>) => void): void {
    let raw = '';
    let tooBig = false;
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) tooBig = true;
    });
    req.on('end', () => {
      if (tooBig) return cb('Request body too large.');
      try {
        const parsed: unknown = raw ? JSON.parse(raw) : {};
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return cb('Expected a JSON object.');
        cb(null, parsed as Record<string, unknown>);
      } catch {
        cb('Request body is not valid JSON.');
      }
    });
  }

  // ------------------------------------------------------------- WebSocket

  private hello(): ServerMessage {
    return {
      type: 'hello',
      meta: this.meta,
      status: this.status,
      canControl: Boolean(this.control),
      snapshot: this.engine?.snapshot() ?? null,
      series: this.series,
      events: this.recentEvents,
    };
  }

  private onConnection(ws: WebSocket): void {
    this.send(ws, this.hello(), true);
  }

  private samplePoint(): void {
    if (!this.engine || this.status === 'done') return;
    const s = this.engine.snapshot();
    const point: SeriesPoint = {
      t: s.t, elapsedSec: s.elapsedSec, pagesPerSec: s.pagesPerSec, totalFetched: s.totalFetched,
      uniqueDomains: s.uniqueDomains, queueDepth: s.queueDepth, staticCount: s.staticCount,
      renderCount: s.renderCount, errors: s.errors, p50: s.p50, renderP50: s.renderP50,
    };
    this.series.push(point);
    if (this.series.length > MAX_SERIES) this.series.shift();
    this.broadcast({ type: 'point', point });
  }

  private flushEvents(): void {
    if (!this.pendingEvents.length) return;
    this.broadcast({ type: 'events', events: this.pendingEvents, dropped: this.droppedEvents });
    this.pendingEvents = [];
    this.droppedEvents = 0;
  }

  private broadcast(msg: ServerMessage): void {
    if (this.wss.clients.size === 0) return;
    const data = JSON.stringify(msg); // serialize once, send to all
    for (const ws of this.wss.clients) this.sendRaw(ws, data);
  }

  private send(ws: WebSocket, msg: ServerMessage, force = false): void {
    this.sendRaw(ws, JSON.stringify(msg), force);
  }

  private sendRaw(ws: WebSocket, data: string, force = false): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    // Backpressure: bufferedAmount = bytes queued but not yet sent over TCP.
    if (!force && ws.bufferedAmount > MAX_BUFFERED_BYTES) return;
    ws.send(data);
  }
}
