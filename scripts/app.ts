/**
 * app.ts — one command for the whole thing: the crawl service + the dashboard.
 *   npm run app      → open http://localhost:3000 and type a URL
 *
 * Starts both as child processes, prefixes their output, and stops both on Ctrl-C.
 */
import { spawn, type ChildProcess } from 'node:child_process';

const procs: Array<[string, ChildProcess]> = [
  ['service', spawn(process.execPath, ['--import', 'tsx', 'src/service.ts'], { stdio: ['ignore', 'pipe', 'pipe'] })],
  ['dashboard', spawn('npm', ['--prefix', 'dashboard', 'run', 'dev'], { stdio: ['ignore', 'pipe', 'pipe'] })],
];

for (const [name, p] of procs) {
  const print = (chunk: Buffer) => chunk.toString().split('\n').filter(Boolean).forEach((l) => console.log(`[${name}] ${l}`));
  p.stdout!.on('data', print);
  p.stderr!.on('data', print);
  p.on('exit', (code) => {
    console.log(`[${name}] exited${code ? ` with code ${code}` : ''}`);
    shutdown();
  });
}

console.log('Starting… then open http://localhost:3000 and enter a URL to crawl. Ctrl-C stops everything.\n');

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  for (const [, p] of procs) if (p.exitCode === null) p.kill('SIGINT');
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
