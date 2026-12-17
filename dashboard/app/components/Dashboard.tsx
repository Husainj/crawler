'use client';
/**
 * Dashboard — the page layout. Owns the stream and the clock; panels are
 * plain components that receive data as props (easy to read, easy to test).
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { apiBaseFrom, postJson } from '@/lib/api';
import { useCrawlStream, type StreamState } from '@/lib/useCrawlStream';
import { CoverageCharts } from './CoverageCharts';
import { DomainLanes } from './DomainLanes';
import { EmptyState } from './EmptyState';
import { Feed } from './Feed';
import { Gatekeeping } from './Gatekeeping';
import { Header } from './Header';
import { KpiStrip } from './KpiStrip';
import { ScaleOut } from './ScaleOut';
import { StatusCodes } from './StatusCodes';
import { ThroughputChart } from './ThroughputChart';
import { TierSplit } from './TierSplit';

/**
 * The crawler's "now", ticking once per second. Lives in state and is set
 * from an effect: never call Date.now() during render, because the page is
 * prerendered on the server and the time there is meaningless here.
 * When the crawl is done, the clock freezes at the final snapshot.
 */
function useServerClock(s: StreamState): number {
  const [now, setNow] = useState(0);
  const ref = useRef(s);
  useEffect(() => { ref.current = s; }, [s]);

  useEffect(() => {
    const tick = () => {
      const { status, snapshot, clockOffsetMs } = ref.current;
      setNow(status === 'done' && snapshot ? snapshot.t : Date.now() + clockOffsetMs);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/**
 * Which stream to watch. `?shard=N` → port 4000+N (one shard of `npm run cluster`),
 * `?ws=ws://…` → any URL.
 *
 * useSyncExternalStore reads state that lives outside React (here: the URL)
 * with separate client and server snapshots. During prerender the server
 * snapshot is null ("not known yet"), so nothing connects until the browser
 * knows the real query string.
 */
const noSubscribe = () => () => {};
function useStreamUrl(defaultUrl: string): string | null {
  const search = useSyncExternalStore(noSubscribe, () => window.location.search, () => null);
  if (search === null) return null;
  const params = new URLSearchParams(search);
  const custom = params.get('ws');
  const shard = params.get('shard');
  if (custom) return custom;
  if (shard) return defaultUrl.replace(/:(\d+)\//, (_, port: string) => `:${Number(port) + Number(shard)}/`);
  return defaultUrl;
}

export function Dashboard({ url: defaultUrl }: { url: string }) {
  const url = useStreamUrl(defaultUrl);
  const s = useCrawlStream(url);
  const now = useServerClock(s);
  const [busy, setBusy] = useState(false);
  const [controlError, setControlError] = useState<string | null>(null);
  const apiBase = apiBaseFrom(url ?? defaultUrl);

  if (!s.snapshot || !s.meta) {
    return <EmptyState url={url ?? defaultUrl} apiBase={apiBase} connection={s.connection} retryInSec={s.retryInSec} canControl={s.canControl} />;
  }
  const { snapshot, meta } = s;
  const running = s.status === 'running' || s.status === 'stopping';

  async function control(path: '/stop' | '/reset') {
    setBusy(true);
    setControlError(null);
    const r = await postJson(apiBase, path);
    setBusy(false);
    if (!r.ok) setControlError(r.error);
    // On success there's nothing to do here: the service broadcasts the new
    // state (a 'stopping' snapshot, or an empty `hello` after a reset), and the
    // stream hook updates the page. After a reset that means the start screen.
  }

  // Start/stop controls appear only when the service accepts them (npm run app).
  const controls = s.canControl && s.connection === 'open' ? (
    running ? (
      <button
        type="button"
        onClick={() => control('/stop')}
        disabled={busy || s.status === 'stopping'}
        className="rounded-md border border-axis px-4 py-1.5 text-[14px] text-ink transition-colors hover:border-ink-2 disabled:opacity-60"
      >
        {s.status === 'stopping' ? 'Stopping…' : 'Stop crawl'}
      </button>
    ) : (
      <button
        type="button"
        onClick={() => control('/reset')}
        disabled={busy}
        title="Clear these results and go back to the start screen. The saved pages file is kept."
        className="flex items-center gap-2 rounded-md bg-ink px-4 py-1.5 text-[14px] font-semibold text-page transition-opacity hover:opacity-90 disabled:opacity-60"
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
          <path d="M13.5 8a5.5 5.5 0 1 1-1.61-3.89" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M13.5 2.5v3.5H10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {busy ? 'Clearing…' : 'Start over'}
      </button>
    )
  ) : null;

  return (
    <main className="mx-auto max-w-[1480px] px-5 pb-20 sm:px-8 lg:px-10">
      <Header meta={meta} snapshot={snapshot} status={s.status} connection={s.connection} retryInSec={s.retryInSec} controls={controls} />
      {controlError && <p role="alert" className="-mt-4 mb-4 text-[14px]" style={{ color: 'var(--serious)' }}>{controlError}</p>}
      <KpiStrip meta={meta} snapshot={snapshot} />

      <DomainLanes domains={snapshot.domains} events={s.events} now={now} startedAt={meta.startedAt} />

      {/* Left: four panels in their own 2×2 grid. Right: the feed, as tall as the left side.
          (Putting a row-spanning feed in one big grid would stretch the chart rows.) */}
      <div className="grid gap-x-10 lg:grid-cols-12">
        <div className="grid gap-x-10 md:grid-cols-2 lg:col-span-8">
          <ThroughputChart series={s.series} />
          <CoverageCharts series={s.series} />
          <TierSplit snapshot={snapshot} renderEnabled={meta.renderEnabled} />
          <StatusCodes histogram={snapshot.statusHistogram} />
        </div>
        <div className="relative lg:col-span-4">
          <div className="lg:absolute lg:inset-0 lg:overflow-hidden"><Feed events={s.events} /></div>
        </div>
      </div>

      <div className="grid gap-x-10 lg:grid-cols-2">
        <Gatekeeping snapshot={snapshot} />
        <ScaleOut series={s.series} snapshot={snapshot} />
      </div>
    </main>
  );
}
