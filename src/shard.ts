/**
 * shard.ts — consistent hashing: which machine owns which domain?
 *
 * The obvious approach is `owner = hash(domain) % N`. It spreads domains
 * evenly, but change N (add a machine, or one dies) and almost EVERY domain
 * moves to a different owner: with N → N+1, about N/(N+1) of keys move.
 * For a crawler that means every machine's frontier, robots.txt cache and
 * politeness state get reshuffled at once.
 *
 * Consistent hashing (Karger et al., 1997) fixes that:
 *   - Hash every NODE onto a circle of 2³² positions.
 *   - Hash every KEY onto the same circle.
 *   - A key belongs to the first node clockwise from it.
 *   - Add a node: it takes over only the arc just before it, ~1/(N+1) of keys.
 *     Everything else stays put.
 *
 * Virtual nodes: with only a few points on the circle, arcs come out very
 * uneven (one node might own 40%). So each node is placed many times
 * ("shard-2#0", "shard-2#1", ...): 128 small arcs per node average out to
 * an even share.
 *
 * Lookup is a binary search over the sorted positions: O(log(N·vnodes)).
 *
 * Run `npm run ring-demo` to see both properties measured.
 */
import { createHash } from 'node:crypto';

export function hash32(key: string): number {
  return createHash('md5').update(key).digest().readUInt32BE(0);
}

export class HashRing {
  private points: Array<{ pos: number; node: string }> = [];

  constructor(nodes: string[] = [], private readonly vnodes = 128) {
    for (const n of nodes) this.add(n);
  }

  add(node: string): void {
    for (let i = 0; i < this.vnodes; i++) this.points.push({ pos: hash32(`${node}#${i}`), node });
    this.points.sort((a, b) => a.pos - b.pos);
  }

  remove(node: string): void {
    this.points = this.points.filter((p) => p.node !== node);
  }

  /** The node owning `key`: first point clockwise from hash(key), wrapping around. */
  ownerOf(key: string): string {
    if (!this.points.length) throw new Error('empty ring');
    const h = hash32(key);
    let lo = 0;
    let hi = this.points.length; // binary search for the first pos >= h
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.points[mid].pos < h) lo = mid + 1;
      else hi = mid;
    }
    return this.points[lo === this.points.length ? 0 : lo].node;
  }
}

export const shardName = (i: number) => `shard-${i}`;
