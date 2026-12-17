'use client';
import { fmtInt } from '@/lib/format';
import type { SeriesPoint } from '@/lib/protocol';
import { LineSeries } from './LineSeries';
import { Section } from './Section';

/** Two measures with different scales → two small charts on the same time axis. */
export function CoverageCharts({ series }: { series: SeriesPoint[] }) {
  return (
    <Section title="Coverage over time" note="Sites reached and pages crawled, on the same time axis.">
      <p className="text-[13px] text-ink-2">Sites with at least one page</p>
      <LineSeries data={series} dataKey="uniqueDomains" label="Sites" format={fmtInt} height={100} step />
      <p className="mt-3 text-[13px] text-ink-2">Pages crawled</p>
      <LineSeries data={series} dataKey="totalFetched" label="Pages" format={fmtInt} height={100} />
    </Section>
  );
}
