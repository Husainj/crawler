import { C } from '@/lib/colors';
import { fmtBytes, fmtInt, fmtMs, fmtRate } from '@/lib/format';
import type { CrawlMeta, MetricsSnapshot } from '@/lib/protocol';

/** A single row of headline numbers, divided by hairlines (not a grid of cards). */
export function KpiStrip({ meta, snapshot: s }: { meta: CrawlMeta; snapshot: MetricsSnapshot }) {
  const progress = Math.min(1, s.totalFetched / meta.maxPages);
  return (
    <dl className="grid grid-cols-2 border-y border-hair sm:grid-cols-3 lg:grid-cols-6">
      <Kpi label="Pages per second, last 10 s" value={fmtRate(s.pagesPerSec)} />
      <Kpi label={`Pages crawled of ${fmtInt(meta.maxPages)}`} value={fmtInt(s.totalFetched)}>
        <span className="mt-2 block h-1 w-full max-w-[140px] rounded-full" style={{ background: C.hair }} aria-hidden>
          <span className="block h-full rounded-full" style={{ width: `${progress * 100}%`, background: C.line }} />
        </span>
      </Kpi>
      <Kpi label="Sites crawled" value={fmtInt(s.uniqueDomains)} />
      <Kpi label="URLs waiting in the queue" value={fmtInt(s.queueDepth)} />
      <Kpi
        label={s.renderInFlight ? `In flight, ${s.renderInFlight} rendering` : 'Requests in flight'}
        value={fmtInt(s.inFlight)}
      />
      <Kpi
        label={s.renderP50 ? `Median fetch, render ${fmtMs(s.renderP50)}` : 'Median fetch time'}
        value={fmtMs(s.p50)}
        sub={`${fmtBytes(s.bytes)} downloaded`}
      />
    </dl>
  );
}

function Kpi({ label, value, sub, children }: { label: string; value: string; sub?: string; children?: React.ReactNode }) {
  return (
    <div className="border-hair py-4 pr-4 lg:border-l lg:pl-4 lg:first:border-l-0 lg:first:pl-0">
      <dd className="tnum text-[30px] font-semibold leading-none text-ink">{value}</dd>
      <dt className="mt-2 text-[13px] leading-snug text-ink-2">{label}</dt>
      {sub && <p className="mt-0.5 text-[13px] text-ink-3">{sub}</p>}
      {children}
    </div>
  );
}
