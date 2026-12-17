/**
 * bloom.ts — a Bloom filter, hand-rolled.
 *
 * A Bloom filter answers "have I seen this before?" using a tiny bit array
 * instead of storing every string. The trade-off:
 *   - "NO"    → definitely never added (no false negatives)
 *   - "MAYBE" → probably added, but could be a false positive
 *
 * How: to add an item, hash it k different ways to get k positions in an
 * m-bit array and set those bits to 1. To check, look at the same k bits —
 * if any is 0, the item was never added. If all are 1, it probably was
 * (or other items happened to set those bits).
 *
 * Sizing math (n = expected items, p = target false-positive rate):
 *   m = -n·ln(p) / (ln 2)²       bits
 *   k = (m / n)·ln 2             hash functions
 * For n = 1,000,000 and p = 1%: m ≈ 9.6M bits ≈ 1.2 MB, k = 7.
 * Storing 1M URLs (~70 bytes each) in a Set would be ~70+ MB.
 */
import { createHash } from 'node:crypto';

export class BloomFilter {
  readonly m: number; // number of bits
  readonly k: number; // number of hash functions
  private readonly bits: Uint8Array;
  private count = 0;

  constructor(expectedItems: number, falsePositiveRate = 0.01) {
    const n = Math.max(1, expectedItems);
    this.m = Math.ceil((-n * Math.log(falsePositiveRate)) / Math.LN2 ** 2);
    this.k = Math.max(1, Math.round((this.m / n) * Math.LN2));
    this.bits = new Uint8Array(Math.ceil(this.m / 8)); // 8 bits per byte
  }

  /**
   * We need k independent hashes but computing k real hashes is slow.
   * Trick (Kirsch–Mitzenmacher): compute two hashes h1, h2 once and derive
   * the i-th as h1 + i·h2. Proven to work as well as k independent hashes.
   */
  private positions(item: string): number[] {
    const digest = createHash('md5').update(item).digest(); // 16 bytes; not for security, just mixing
    const h1 = digest.readUInt32LE(0);
    // Force h2 odd so it never collapses to 0. Careful: `x | 1` makes a SIGNED
    // 32-bit int in JS (values ≥ 2^31 go negative → negative bit positions).
    // `>>> 0` converts back to unsigned. This bug really happened while building this!
    const h2 = (digest.readUInt32LE(4) | 1) >>> 0;
    const out = new Array<number>(this.k);
    for (let i = 0; i < this.k; i++) out[i] = (h1 + i * h2) % this.m;
    return out;
  }

  add(item: string): void {
    for (const pos of this.positions(item)) {
      this.bits[pos >> 3] |= 1 << (pos & 7); // byte = pos/8, bit = pos%8
    }
    this.count++;
  }

  has(item: string): boolean {
    for (const pos of this.positions(item)) {
      if ((this.bits[pos >> 3] & (1 << (pos & 7))) === 0) return false;
    }
    return true;
  }

  get sizeBytes(): number {
    return this.bits.byteLength;
  }

  get itemCount(): number {
    return this.count;
  }
}
