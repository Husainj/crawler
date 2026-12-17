import { C } from '@/lib/colors';
import { fmtClock, fmtMs } from '@/lib/format';
import type { CrawlMeta, CrawlStatus, MetricsSnapshot } from '@/lib/protocol';
import type { Connection } from '@/lib/useCrawlStream';

function describeTarget(meta: CrawlMeta): string {
  if (meta.seeds.length === 1) {
    let host = meta.seeds[0];
    try { host = new URL(meta.seeds[0]).hostname; } catch { /* keep the raw seed */ }
    return meta.stayOnSeedDomains ? `${host}, staying on that site,` : `${host} and the sites it links to,`;
  }
  return `${meta.seeds.length} seed sites`;
}

export function Header({
  meta, snapshot, status, connection, retryInSec, controls,
}: {
  meta: CrawlMeta; snapshot: MetricsSnapshot; status: CrawlStatus | null; connection: Connection; retryInSec: number;
  controls?: React.ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-10 gap-y-4 pt-10 pb-7">
      <div>
        <h1 className="wordmark text-[64px] leading-[0.9] text-ink sm:text-[80px]">Crawlscope</h1>
        <p className="mt-3 max-w-[68ch] text-[16px] leading-snug text-ink-2">
          A polite crawl of {describeTarget(meta)} with {meta.globalConcurrency} workers.
          Each site gets {meta.perDomainConcurrency} request at a time, at least {fmtMs(meta.defaultCrawlDelayMs)} apart
          {meta.renderEnabled ? `, and pages that need JavaScript go to ${meta.renderConcurrency} headless browser tabs.` : '. Browser rendering is off.'}
        </p>
        <p className="mt-1.5 text-[13px] text-ink-3">Pages are saved to {meta.outputFile}</p>
      </div>
      <div className="flex flex-wrap items-center gap-4 pb-1">
        <span className="tnum text-[28px] font-semibold text-ink" aria-label="Elapsed time">{fmtClock(snapshot.elapsedSec)}</span>
        <StatusPill status={status} connection={connection} retryInSec={retryInSec} />
        {controls}
      </div>
    </header>
  );
}

function StatusPill({ status, connection, retryInSec }: { status: CrawlStatus | null; connection: Connection; retryInSec: number }) {
  let label: string;
  let color: string;
  let pulse = false;
  if (connection !== 'open') {
    label = `Disconnected. Retrying in ${retryInSec} s`;
    color = C.critical;
  } else if (status === 'done') {
    label = 'Finished';
    color = C.neutral;
  } else if (status === 'stopping') {
    label = 'Stopping';
    color = C.warning;
  } else {
    label = 'Live';
    color = C.good;
    pulse = true;
  }
  return (
    <span role="status" className="flex items-center gap-2 rounded-full border border-hair px-3.5 py-1.5 text-[14px] text-ink">
      <span className={`h-2.5 w-2.5 rounded-full ${pulse ? 'live-dot' : ''}`} style={{ background: color }} aria-hidden />
      {label}
    </span>
  );
}
