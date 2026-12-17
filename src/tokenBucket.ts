/**
 * tokenBucket.ts — the classic rate-limiting algorithm.
 *
 * Picture a bucket that holds up to `capacity` tokens and is refilled at
 * `refillPerSec` tokens per second. Each request must take one token. If the
 * bucket is empty, you wait.
 *
 *   - Long-run rate is capped at refillPerSec.
 *   - capacity controls burstiness: capacity 5 lets 5 requests fire at once
 *     after an idle period. For politeness we use capacity 1 = no bursts,
 *     requests are evenly spaced.
 *
 * Note: we don't run a timer to add tokens. We compute them lazily from the
 * elapsed time whenever someone asks. Thousands of domains → zero timers.
 */
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;

  constructor(
    private capacity: number,
    private refillPerSec: number,
    now = Date.now(),
  ) {
    this.tokens = capacity;
    this.lastRefill = now;
  }

  private refill(now: number): void {
    const elapsedSec = Math.max(0, now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSec);
    this.lastRefill = now;
  }

  /** Take a token if one is available. */
  tryTake(now = Date.now()): boolean {
    this.refill(now);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return true;
    }
    return false;
  }

  /**
   * Take n tokens unconditionally, letting the balance go NEGATIVE (debt).
   * Used after a browser render: one "page" was really many requests to the
   * site, so we pay for the extras by waiting longer before the next fetch.
   */
  charge(n: number, now = Date.now()): void {
    this.refill(now);
    this.tokens -= n;
  }

  /** How long until a token will be available (0 = now). Lets the scheduler sleep exactly long enough. */
  msUntilToken(now = Date.now()): number {
    this.refill(now);
    if (this.tokens >= 1) return 0;
    return Math.ceil(((1 - this.tokens) / this.refillPerSec) * 1000);
  }

  /** Change the rate (used by adaptive backoff). Refill first so past time is credited at the old rate. */
  setRate(refillPerSec: number, now = Date.now()): void {
    this.refill(now);
    this.refillPerSec = refillPerSec;
  }

  get rate(): number {
    return this.refillPerSec;
  }
}
