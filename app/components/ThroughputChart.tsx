'use client';
import { fmtRate } from '@/lib/format';
import type { SeriesPoint } from '@/lib/protocol';
import { LineSeries } from './LineSeries';
import { Section } from './Section';

export function ThroughputChart({ series }: { series: SeriesPoint[] }) {
  const peak = series.reduce((m, p) => Math.max(m, p.pagesPerSec), 0);
  return (
    <Section title="Pages per second" note={peak ? `Rolling 10-second rate. Peak so far: ${fmtRate(peak)} pages/s.` : 'Rolling 10-second rate.'}>
      <LineSeries data={series} dataKey="pagesPerSec" label="Pages/s" format={fmtRate} height={240} />
    </Section>
  );
}
