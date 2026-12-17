import { fmtInt, fmtRate } from '@/lib/format';
import type { MetricsSnapshot, SeriesPoint } from '@/lib/protocol';
import { Section } from './Section';

const TARGET_PER_DAY = 100_000_000;
const TARGET_PER_SEC = TARGET_PER_DAY / 86_400; // ≈ 1,157

/**
 * The pitch, computed live from this run's own numbers. The honest framing:
 * politeness caps each SITE, so throughput scales with how many sites are in
 * flight, and that's what sharding by domain buys.
 */
export function ScaleOut({ series, snapshot: s }: { series: SeriesPoint[]; snapshot: MetricsSnapshot }) {
  const peak = series.reduce((m, p) => Math.max(m, p.pagesPerSec), s.pagesPerSec);
  const activeSites = s.domains.filter((d) => d.fetched > 0 && d.state !== 'abandoned').length;
  const perSite = activeSites ? peak / activeSites : 0;
  const sitesNeeded = perSite ? Math.ceil(TARGET_PER_SEC / perSite) : 0;

  return (
    <Section title="From this machine to 100 million pages a day">
      <p className="max-w-[62ch] text-[15px] leading-relaxed text-ink-2">
        100 million pages a day is <span className="tnum text-ink">{fmtInt(TARGET_PER_SEC)}</span> pages per second, sustained.
        {perSite > 0 && (
          <>
            {' '}This run peaked at <span className="tnum text-ink">{fmtRate(peak)}</span> pages/s across{' '}
            <span className="tnum text-ink">{activeSites}</span> sites, about{' '}
            <span className="tnum text-ink">{perSite.toFixed(2)}</span> pages/s per site. Politeness caps each site, not the machine.
          </>
        )}
      </p>

      {sitesNeeded > 0 && (
        <div className="mt-5 flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <span className="wordmark tnum text-[56px] leading-none text-ink">{fmtInt(sitesNeeded)}</span>
          <span className="max-w-[34ch] text-[15px] leading-snug text-ink-2">
            sites would need to be in flight at once to reach {fmtInt(TARGET_PER_SEC)} pages/s at this per-site pace.
          </span>
        </div>
      )}

      <p className="mt-5 max-w-[62ch] text-[15px] leading-relaxed text-ink-2">
        So the frontier is sharded by domain: a consistent hash assigns each site to exactly one machine.
        Every site&rsquo;s rate limit then lives in one place, and machines never have to coordinate to stay polite.
      </p>
    </Section>
  );
}
