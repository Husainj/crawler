/**
 * ringDemo.ts — measure the two claims behind consistent hashing.
 *   npm run ring-demo
 *
 * 1. Balance: with virtual nodes, each shard owns close to 1/N of domains.
 * 2. Stability: adding a shard moves only ~1/(N+1) of domains,
 *    while `hash % N` moves most of them.
 */
import { HashRing, hash32, shardName } from '../src/shard.js';

const domains = Array.from({ length: 100_000 }, (_, i) => `site${i}.example.com`);
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

function balance(owner: (d: string) => string, n: number): string {
  const counts = new Map<string, number>();
  for (const d of domains) counts.set(owner(d), (counts.get(owner(d)) ?? 0) + 1);
  const shares = [...counts.values()].map((c) => c / domains.length);
  return `min ${pct(Math.min(...shares))}  max ${pct(Math.max(...shares))}  (ideal ${pct(1 / n)})`;
}

function moved(before: (d: string) => string, after: (d: string) => string): number {
  let m = 0;
  for (const d of domains) if (before(d) !== after(d)) m++;
  return m / domains.length;
}

for (const N of [4, 8]) {
  const nodes = Array.from({ length: N }, (_, i) => shardName(i));
  const ring = new HashRing(nodes);
  const ring1 = new HashRing(nodes, 1);
  const ringPlus = new HashRing([...nodes, shardName(N)]);
  const mod = (n: number) => (d: string) => shardName(hash32(d) % n);

  console.log(`\n=== ${N} shards → ${N + 1} shards, ${domains.length.toLocaleString('en-US')} domains`);
  console.log(`balance, ring with 1 vnode     ${balance((d) => ring1.ownerOf(d), N)}`);
  console.log(`balance, ring with 128 vnodes  ${balance((d) => ring.ownerOf(d), N)}`);
  console.log(`balance, hash % N              ${balance(mod(N), N)}`);
  console.log(`moved when adding a shard:  ring ${pct(moved((d) => ring.ownerOf(d), (d) => ringPlus.ownerOf(d)))}` +
    `   hash % N ${pct(moved(mod(N), mod(N + 1)))}   (ideal ${pct(1 / (N + 1))})`);
}
