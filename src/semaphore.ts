/**
 * semaphore.ts — limit how many async operations run at once.
 *
 * A semaphore holds N "permits". acquire() takes one (or waits in a FIFO line
 * until one is free); release() gives it back to the next in line.
 * We use it to cap concurrent browser renders: 16 workers may all want to
 * render, but only 2 browser tabs may be open at a time.
 */
export class Semaphore {
  private readonly waiters: Array<() => void> = [];

  constructor(private permits: number) {}

  async acquire(): Promise<void> {
    if (this.permits > 0) {
      this.permits--;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next(); // hand the permit straight to the next waiter
    else this.permits++;
  }

  /** Run fn while holding a permit; always releases, even on error. */
  async with<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }

  get waiting(): number {
    return this.waiters.length;
  }
}
