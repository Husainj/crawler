/**
 * dedup.ts — two kinds of "have we seen this?" checks.
 *
 * 1. UrlSeen: have we already queued this exact (canonical) URL?
 * 2. ContentSeen: have we already crawled a page with this exact text,
 *    even under a different URL? (Mirrors, ?sort= variants, print views...)
 */
import { createHash } from 'node:crypto';
import { BloomFilter } from './bloom.js';

/**
 * Bloom filter in front of an exact Set.
 *
 * At demo scale we can afford the exact Set, so we get zero false positives:
 * the bloom filter handles the common "definitely new" case without touching
 * the Set, and the Set settles "maybe" answers. We also count how often the
 * bloom said "maybe" wrongly — a live check that the math above holds.
 *
 * At 100M+ URLs you'd drop the in-memory Set and either accept the bloom's
 * ~1% false positives (skip a few new URLs) or confirm "maybe"s against a
 * shared key-value store.
 */
export class UrlSeen {
  private readonly bloom: BloomFilter;
  private readonly exact = new Set<string>();
  bloomFalsePositives = 0;

  constructor(expectedUrls: number) {
    this.bloom = new BloomFilter(expectedUrls, 0.01);
  }

  /** Returns true if the URL is new (and records it), false if already seen. */
  addIfNew(url: string): boolean {
    if (this.bloom.has(url)) {
      if (this.exact.has(url)) return false;
      this.bloomFalsePositives++;
    }
    this.bloom.add(url);
    this.exact.add(url);
    return true;
  }

  get size(): number {
    return this.exact.size;
  }
}

/** Exact-duplicate detection on page text via SHA-1 fingerprints. */
export class ContentSeen {
  private readonly hashes = new Set<string>();

  addIfNew(hash: string): boolean {
    if (this.hashes.has(hash)) return false;
    this.hashes.add(hash);
    return true;
  }
}

/**
 * Normalize before hashing so trivial differences (case, whitespace) don't
 * make two identical articles look different.
 */
export function hashContent(text: string): string {
  return hashNormalized(text.replace(/\s+/g, ' ').trim());
}

/** Same, for text whose whitespace is already collapsed (skips a full regex pass). */
export function hashNormalized(collapsed: string): string {
  return createHash('sha1').update(collapsed.toLowerCase()).digest('hex');
}
