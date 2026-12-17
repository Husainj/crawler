/**
 * fetchRender.ts — tier 2: load the page in headless Chromium and let its JavaScript run.
 *
 * Two layers of browser control:
 *
 *  - Playwright: the high-level API (launch, newPage, goto, content).
 *  - CDP, the Chrome DevTools Protocol: the low-level wire protocol Playwright
 *    itself speaks to Chromium. It's the same protocol the DevTools panel uses.
 *    We open our own CDP session on each page to:
 *       • Fetch.enable + Fetch.requestPaused → intercept image/font/media
 *         requests and fail them (faster renders, less load on the site)
 *       • Network.requestWillBeSent / loadingFinished → count every request
 *         the page triggers and the bytes it transfers
 *
 * Resource management is the real engineering here: a browser is heavy, so
 *  - launch it lazily (only if some page actually needs rendering),
 *  - keep a small pool of reusable browser contexts (like incognito profiles),
 *  - cap concurrent renders with a semaphore,
 *  - put a timeout on everything, and survive browser crashes.
 */
import { chromium, type Browser, type BrowserContext } from 'playwright';
import type { CrawlConfig } from './config.js';
import { Semaphore } from './semaphore.js';
import type { FetchResult } from './types.js';

/** CDP resource types we refuse to download: they never contain links or text. */
const BLOCKED_TYPES = ['Image', 'Media', 'Font'] as const;

export class RenderPool {
  private browserPromise: Promise<Browser> | null = null;
  private readonly freeContexts: BrowserContext[] = [];
  private readonly sem: Semaphore;
  private active = 0;
  private closed = false;

  constructor(private readonly cfg: CrawlConfig) {
    this.sem = new Semaphore(cfg.renderConcurrency);
  }

  get inFlight(): number { return this.active; }
  get queued(): number { return this.sem.waiting; }

  /** Lazily launch Chromium once; concurrent callers share the same promise. */
  private browser(): Promise<Browser> {
    if (!this.browserPromise) {
      this.browserPromise = chromium.launch({ headless: true }).then((b) => {
        // If Chromium crashes, forget it so the next render relaunches.
        b.on('disconnected', () => {
          this.browserPromise = null;
          this.freeContexts.length = 0;
        });
        return b;
      });
      this.browserPromise.catch(() => { this.browserPromise = null; });
    }
    return this.browserPromise;
  }

  private async takeContext(): Promise<BrowserContext> {
    const reused = this.freeContexts.pop();
    if (reused) return reused;
    const browser = await this.browser();
    return browser.newContext({
      userAgent: this.cfg.userAgent, // honest: same bot UA as the static tier
      javaScriptEnabled: true,
      serviceWorkers: 'block',        // service workers can cache/replay; keep renders deterministic
      viewport: { width: 1280, height: 900 },
    });
  }

  private async returnContext(ctx: BrowserContext): Promise<void> {
    // Wipe state so one site's cookies never leak into the next render.
    try {
      await ctx.clearCookies();
      if (!this.closed) this.freeContexts.push(ctx);
      else await ctx.close();
    } catch {
      /* context died with the browser; drop it */
    }
  }

  async render(url: string): Promise<FetchResult> {
    return this.sem.with(async () => {
      this.active++;
      const ctx = await this.takeContext();
      const page = await ctx.newPage();
      const start = performance.now();
      const host = new URL(url).hostname;
      let subrequests = 0, sameSiteRequests = 0, blockedRequests = 0, bytes = 0;

      try {
        // ---- CDP: raw protocol access -------------------------------------
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Network.enable');
        cdp.on('Network.requestWillBeSent', (e) => {
          if (!e.request.url.startsWith('http')) return; // data:, blob:
          subrequests++;
          try { if (new URL(e.request.url).hostname === host) sameSiteRequests++; } catch { /* ignore */ }
        });
        cdp.on('Network.loadingFinished', (e) => { bytes += e.encodedDataLength; });

        // Only the listed resource types get paused, so normal requests
        // (HTML, JS, XHR) pay no interception overhead.
        await cdp.send('Fetch.enable', {
          patterns: BLOCKED_TYPES.map((resourceType) => ({ resourceType, requestStage: 'Request' as const })),
        });
        cdp.on('Fetch.requestPaused', (e) => {
          blockedRequests++;
          cdp.send('Fetch.failRequest', { requestId: e.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        });

        // ---- Navigate -----------------------------------------------------
        const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.cfg.renderTimeoutMs });
        // SPAs fetch their data AFTER DOMContentLoaded. Wait for the network
        // to go quiet, but cap it: chat widgets and analytics can keep a page
        // "busy" forever, so 'networkidle' alone could hang.
        await page.waitForLoadState('networkidle', { timeout: this.cfg.renderIdleMs }).catch(() => {});

        const html = await page.content(); // the DOM *after* JavaScript ran, serialized back to HTML
        const headers = response?.headers() ?? {};
        const finalUrl = page.url();
        const finalHost = new URL(finalUrl).hostname;

        return {
          url,
          finalUrl,
          status: response?.status() ?? 0,
          headers,
          contentType: headers['content-type'] ?? 'text/html',
          html,
          latencyMs: performance.now() - start,
          bytes,
          truncated: false,
          renderedWithJs: true,
          // A JS redirect to another site → hand it to the scheduler like any redirect.
          redirectTo: finalHost !== host ? finalUrl : undefined,
          subrequests,
          sameSiteRequests,
          blockedRequests,
        };
      } finally {
        await page.close().catch(() => {});
        await this.returnContext(ctx);
        this.active--;
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const p = this.browserPromise;
    this.browserPromise = null;
    if (!p) return;
    try {
      await (await p).close();
    } catch {
      /* never launched successfully, or already gone */
    }
  }
}
