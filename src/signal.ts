/**
 * signal.ts — let idle workers sleep until there's something to do.
 *
 * A worker with nothing to fetch calls `await signal.wait(ms)`. It wakes up
 * when EITHER the timeout passes (a rate-limited domain becomes ready) OR
 * someone calls notifyAll() (new URLs arrived, a fetch finished, robots.txt
 * loaded). This avoids busy-looping, which would burn 100% CPU doing nothing.
 */
export class Signal {
  private waiters = new Set<() => void>();

  wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(1, ms));
      this.waiters.add(done);
    });
  }

  /** Wake every waiter. Use when the answer changed for everyone (e.g. "the crawl is over"). */
  notifyAll(): void {
    for (const done of [...this.waiters]) done();
  }

  /**
   * Wake ONE waiter (the longest-waiting). Use when one unit of work appeared:
   * one new URL can only be taken by one worker. Waking all of them for it is
   * the "thundering herd" problem: N workers wake, N−1 find nothing, re-arm
   * their timers, and the CPU is spent on wake-ups instead of crawling.
   * Liveness doesn't depend on this: every wait also has a timeout.
   */
  notifyOne(): void {
    const first = this.waiters.values().next();
    if (!first.done) first.value();
  }
}
