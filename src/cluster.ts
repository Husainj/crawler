/**
 * cluster.ts — run N crawler shards as separate processes, and decide when
 * the whole crawl is finished.
 *
 *   npm run cluster -- --shards 4 --max-pages 2000 [any other crawl flags]
 *
 * Each shard is a normal crawler process (src/index.ts) that owns the domains
 * the consistent-hash ring assigns to it (see shard.ts, peer.ts). On one
 * machine, N shards also means N CPU cores: Node runs JavaScript on one
 * thread per process. Across machines, the same code would just use
 * different hosts instead of different ports.
 *
 * ── Termination detection ─────────────────────────────────────────────
 * A single crawler is done when its queue is empty and nothing is in
 * flight. A cluster is harder: shard A can be idle right now and still
 * receive URLs from shard B a moment later. And we can't observe all shards
 * at the same instant; we poll them one after another.
 *
 * The counting method (Mattern, 1987):
 *   every shard reports idle, AND total URLs sent == total URLs received,
 *   AND the same totals are seen in two consecutive polling rounds.
 * A batch "in transit" shows up as sent ≠ received (or as a non-idle
 * sender, since unconfirmed URLs count as pending). Requiring two identical
 * rounds rules out a message that slipped between our polls of two shards.
 * Only then do we tell every shard to stop.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fetch } from 'undici';
import type { PeerStatus } from './peer.js';

// ---- arguments: take ours, pass the rest through to every shard ----
const argv = process.argv.slice(2);
function take(name: string, fallback: string): string {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const [, value] = argv.splice(i, 2);
  return value;
}
const SHARDS = Number(take('shards', '2'));
const TOTAL_PAGES = Number(take('max-pages', '300'));
const OUT_PREFIX = take('out', 'data/pages').replace(/\.jsonl$/, '');
const PEER_PORT = Number(take('peer-port', '4100'));
const METRICS_PORT = Number(take('port', '4000'));
const perShard = Math.ceil(TOTAL_PAGES / SHARDS);
const shardLogsIdx = argv.indexOf('--shard-logs'); // let shards print their own progress lines (debugging)
const SHARD_LOGS = shardLogsIdx !== -1;
if (SHARD_LOGS) argv.splice(shardLogsIdx, 1);

console.log(`Cluster: ${SHARDS} shards × ${perShard} pages. Dashboards on ports ${METRICS_PORT}–${METRICS_PORT + SHARDS - 1} ` +
  `(open http://localhost:3000/?shard=N).\n`);

// ---- start the shards ----
const children: ChildProcess[] = [];
const outFile = (i: number) => `${OUT_PREFIX}.shard-${i}.jsonl`;
for (let i = 0; i < SHARDS; i++) {
  const child = spawn(process.execPath, [
    '--import', 'tsx', 'src/index.ts', ...argv,
    '--shard', String(i), '--shards', String(SHARDS), '--peer-port', String(PEER_PORT),
    '--max-pages', String(perShard), '--out', outFile(i), '--port', String(METRICS_PORT + i),
    '--exit', ...(SHARD_LOGS ? [] : ['--quiet']),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = (line: string) => line && console.log(`[shard ${i}] ${line}`);
  child.stdout!.setEncoding('utf8').on('data', (d: string) => d.split('\n').forEach(prefix));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => d.split('\n').forEach(prefix));
  children.push(child);
}

const stopAll = () => children.forEach((c) => c.exitCode === null && c.kill('SIGINT'));
process.once('SIGINT', () => {
  console.log('\nStopping all shards…');
  stopAll();
});

// ---- watch them ----
const started = Date.now();
let previous: { sent: number; received: number } | null = null;
let lastPrint = 0;
let finishedAt = 0;
let mismatchSince = 0;
let warned = false;

async function poll(): Promise<PeerStatus[] | null> {
  try {
    return await Promise.all(children.map(async (_, i) => {
      const res = await fetch(`http://127.0.0.1:${PEER_PORT + i}/status`, { signal: AbortSignal.timeout(2000) });
      return (await res.json()) as PeerStatus;
    }));
  } catch {
    return null; // a shard isn't up yet
  }
}

while (!finishedAt) {
  await new Promise((r) => setTimeout(r, 500));
  if (children.some((c) => c.exitCode !== null)) break; // a shard died or was stopped
  const statuses = await poll();
  if (!statuses) continue;

  const sent = statuses.reduce((n, s) => n + s.sent, 0);
  const received = statuses.reduce((n, s) => n + s.received, 0);
  const pages = statuses.reduce((n, s) => n + Number(s.pages), 0);
  const rate = statuses.reduce((n, s) => n + Number(s.pagesPerSec), 0);

  if (Date.now() - lastPrint > 2000) {
    lastPrint = Date.now();
    const per = statuses.map((s) => `${s.pages}${s.idle ? ' idle' : ''}`).join(' | ');
    console.log(`[cluster ${((Date.now() - started) / 1000).toFixed(0).padStart(3)}s] pages=${pages} (${rate.toFixed(0)}/s)  ` +
      `per shard: ${per}  handoffs sent=${sent} received=${received}`);
  }

  const allIdle = statuses.every((s) => s.idle);
  const quiet = allIdle && sent === received;
  // Diagnostic: idle everywhere but the counts disagree for a long time means
  // a lost or double-counted batch: a bug in delivery, not a slow crawl.
  if (allIdle && sent !== received) {
    mismatchSince ||= Date.now();
    if (Date.now() - mismatchSince > 30_000 && !warned) {
      warned = true;
      console.log(`[cluster] WARNING: all shards idle for 30 s but sent=${sent} ≠ received=${received}. Delivery bug?`);
    }
  } else mismatchSince = 0;
  if (quiet && previous && previous.sent === sent && previous.received === received) {
    finishedAt = Date.now();
    console.log(`\n[cluster] All shards idle, ${sent} handoffs sent = ${received} received, stable across two rounds → stopping.`);
  }
  previous = quiet ? { sent, received } : null;
}

stopAll();
await Promise.all(children.map((c) => (c.exitCode !== null ? null : new Promise((r) => c.once('exit', r)))));

// ---- verify the core property: every domain was crawled by exactly one shard ----
const owners = new Map<string, Set<number>>();
const pagesPerShard: number[] = [];
for (let i = 0; i < SHARDS; i++) {
  const lines = existsSync(outFile(i)) ? readFileSync(outFile(i), 'utf8').trim().split('\n').filter(Boolean) : [];
  pagesPerShard.push(lines.length);
  for (const line of lines) {
    const host = new URL((JSON.parse(line) as { url: string }).url).hostname;
    if (!owners.has(host)) owners.set(host, new Set());
    owners.get(host)!.add(i);
  }
}
const shared = [...owners].filter(([, s]) => s.size > 1);
const elapsed = ((finishedAt || Date.now()) - started) / 1000;
const total = pagesPerShard.reduce((a, b) => a + b, 0);

console.log('\n=== Cluster finished ===');
console.log(`time            ${elapsed.toFixed(1)}s (including startup)`);
console.log(`pages stored    ${total}  (${(total / elapsed).toFixed(0)} pages/s overall)`);
console.log(`per shard       ${pagesPerShard.map((n, i) => `shard ${i}: ${n}`).join(', ')}`);
console.log(`domains         ${owners.size} crawled; ${shared.length} crawled by more than one shard` +
  (shared.length ? `: ${shared.slice(0, 5).map(([d]) => d).join(', ')}` : ' (disjoint, as designed)'));
