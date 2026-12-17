import { C } from '@/lib/colors';
import { fmtInt, fmtMs } from '@/lib/format';
import type { MetricsSnapshot } from '@/lib/protocol';
import { Bars } from './Bars';
import { Section } from './Section';

const REASON_LABEL: Record<string, string> = {
  'empty-body': 'Page body was empty without JavaScript',
  'spa-shell': 'Empty app mount point (e.g. <div id="root">)',
  'noscript-warning': 'Page asks the visitor to enable JavaScript',
  'script-heavy': 'Mostly inline script, almost no text',
  'render-failed': 'Render failed, kept the static version',
};

/**
 * Part-to-whole with two parts → one segmented bar with direct labels
 * (a donut would make you compare angles; a bar compares lengths).
 */
export function TierSplit({ snapshot: s, renderEnabled }: { snapshot: MetricsSnapshot; renderEnabled: boolean }) {
  const total = s.staticCount + s.renderCount;
  const staticPct = total ? (s.staticCount / total) * 100 : 0;
  const renderPct = total ? (s.renderCount / total) * 100 : 0;
  const ratio = s.p50 && s.renderP50 ? Math.round(s.renderP50 / s.p50) : 0;

  const reasons = Object.entries(s.escalations)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => ({ key: k, label: REASON_LABEL[k] ?? k, value: v, color: C.render }));

  return (
    <Section
      title="Static HTML or browser render"
      note={renderEnabled
        ? 'Every page is fetched as plain HTML first. Only pages that come back empty go to a headless browser.'
        : 'Browser rendering is turned off for this crawl.'}
    >
      <div className="flex justify-between text-[14px]">
        <span><span className="text-ink-2">Static </span><span className="tnum text-ink">{fmtInt(s.staticCount)}</span></span>
        <span><span className="text-ink-2">Rendered </span><span className="tnum text-ink">{fmtInt(s.renderCount)}</span></span>
      </div>
      <div className="mt-2 flex h-3 gap-[2px]" role="img" aria-label={`${Math.round(staticPct)}% static, ${Math.round(renderPct)}% rendered`}>
        {s.staticCount > 0 && <span className="rounded-l-[4px] last:rounded-r-[4px]" style={{ width: `${staticPct}%`, background: C.static }} />}
        {s.renderCount > 0 && <span className="min-w-[4px] rounded-r-[4px] first:rounded-l-[4px]" style={{ width: `${renderPct}%`, background: C.render }} />}
        {total === 0 && <span className="w-full rounded-[4px] bg-hair" />}
      </div>

      {ratio > 1 && (
        <p className="mt-3 text-[14px] leading-snug text-ink-2">
          A render takes <span className="tnum text-ink">{fmtMs(s.renderP50)}</span> at the median,
          about <span className="tnum text-ink">{ratio}×</span> a static fetch ({fmtMs(s.p50)}).
        </p>
      )}

      <h3 className="mt-5 mb-2.5 text-[14px] font-semibold text-ink">Why pages were rendered</h3>
      <Bars rows={reasons} empty="No page has needed a browser yet." />

      <p className="mt-4 text-[13px] leading-snug text-ink-3">
        {fmtInt(s.renderFirstCount)} rendered directly because their site had already proven to need JavaScript.{' '}
        {fmtInt(s.blockedSubrequests)} images, fonts and media blocked inside the browser.
      </p>
    </Section>
  );
}
