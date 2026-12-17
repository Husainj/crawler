/**
 * originPool.ts — an HTTP dispatcher built for MANY origins.
 *
 * Why this exists (a real bug found while benchmarking 20,000 domains):
 * undici's Agent keeps one connection pool per origin, and on EVERY socket
 * disconnect it loops over ALL its origins (agent.js, closeClientIfUnused).
 * A normal app talks to a handful of origins, so that loop is free. A crawler
 * talks to tens of thousands: when a wave of idle keep-alive sockets expires
 * together (≈10 s after thousands of first visits), each disconnect scans
 * ~20,000 entries → hundreds of millions of comparisons on the one JS thread.
 * The event loop froze for minutes, in-flight requests timed out, which
 * caused more disconnects: a death spiral. Cost per event O(n) → total O(n²).
 *
 * This dispatcher does the same job with the cost moved off the hot path:
 *   - dispatch():  Map lookup, O(1)
 *   - idle pools:  evicted by a sweep every 15 s, O(n) once per sweep,
 *                  never per disconnect
 *
 * Lesson: libraries are tuned for typical workloads. A crawler is an
 * atypical HTTP client (huge number of origins, few requests each), so
 * benchmark at the scale you claim.
 */
import { Dispatcher, Pool } from 'undici';

const SWEEP_EVERY_MS = 15_000;
const IDLE_EVICT_MS = 30_000;

interface Entry { pool: Pool; lastUsed: number }

export class OriginPool extends Dispatcher {
  private readonly pools = new Map<string, Entry>();
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly poolOptions: Pool.Options) {
    super();
    this.timer = setInterval(() => this.sweep(), SWEEP_EVERY_MS);
    this.timer.unref(); // never keep the process alive just for sweeping
  }

  get size(): number {
    return this.pools.size;
  }

  dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const origin = String(opts.origin);
    let entry = this.pools.get(origin);
    if (!entry || entry.pool.closed || entry.pool.destroyed) {
      entry = { pool: new Pool(origin, this.poolOptions), lastUsed: 0 };
      this.pools.set(origin, entry);
    }
    entry.lastUsed = Date.now();
    return entry.pool.dispatch(opts, handler);
  }

  /** Close pools nobody has used for a while (their sockets are long gone anyway). */
  private sweep(): void {
    const cutoff = Date.now() - IDLE_EVICT_MS;
    for (const [origin, { pool, lastUsed }] of this.pools) {
      const s = pool.stats;
      if (lastUsed < cutoff && s.running === 0 && s.pending === 0) {
        this.pools.delete(origin);
        void pool.close();
      }
    }
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await Promise.all([...this.pools.values()].map((e) => e.pool.close()));
    this.pools.clear();
  }

  async destroy(): Promise<void> {
    clearInterval(this.timer);
    await Promise.all([...this.pools.values()].map((e) => e.pool.destroy()));
    this.pools.clear();
  }
}
