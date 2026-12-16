import { C } from '@/lib/colors';
import { fmtInt } from '@/lib/format';
import type { MetricsSnapshot } from '@/lib/protocol';
import { Bars } from './Bars';
import { Section } from './Section';

/** Politeness and coverage at work: most discovered links are deliberately NOT crawled. */
export function Gatekeeping({ snapshot: s }: { snapshot: MetricsSnapshot }) {
  const g = s.gate;
  const rows = [
    { key: 'dup', label: 'Already seen (after URL normalization)', value: g.duplicateUrls },
    { key: 'scope', label: 'Outside the seed sites', value: g.outOfScope },
    { key: 'budget', label: 'Over the per-site page budget', value: g.budgetDropped },
    { key: 'robots', label: 'Disallowed by robots.txt', value: g.robotsBlocked },
    { key: 'abandoned', label: 'On a site that showed a bot wall', value: g.abandonedDropped },
  ]
    .filter((r) => r.value > 0)
    .sort((a, b) => b.value - a.value)
    .map((r) => ({ ...r, color: C.neutral }));

  return (
    <Section title="Links found but not crawled" note="Every discovered link passes these checks before it can enter the queue.">
      <Bars rows={rows} empty="No links filtered yet." />
      <p className="mt-4 text-[13px] leading-snug text-ink-3">
        Also skipped after download: {fmtInt(s.dupCount)} pages with duplicate content.{' '}
        {fmtInt(g.retries)} retries after 429/503 or network errors.{' '}
        The Bloom filter wrongly said &ldquo;maybe seen&rdquo; {fmtInt(g.bloomFalsePositives)} times, each caught by the exact set.
      </p>
    </Section>
  );
}
