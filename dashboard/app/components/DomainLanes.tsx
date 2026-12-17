'use client';
/**
 * DomainLanes — the hero. One lane per site; every request is a mark on a
 * timeline of the last 60 seconds that scrolls left as time passes.
 *
 * What it makes visible:
 *   - politeness: marks within a lane are evenly spaced (≥ the site's delay)
 *   - breadth: many lanes active at once is where throughput comes from
 *   - cost: a browser render is drawn as wide as it took (orange bar vs. thin tick)
 *
 * Rendering trick: marks are positioned by ABSOLUTE time on a long track
 * (left = (t − crawlStart) / window). Only the track's transform changes as
 * time passes, once per second, with a 1s linear CSS transition, so the
 * motion is continuous while React re-renders just once a second and the
 * marks themselves never move in the DOM.
 */
import { useMemo } from 'react';
import { C } from '@/lib/colors';
import { fmtMs, shortUrl } from '@/lib/format';
import type { CrawlEvent, DomainRow, DomainState } from '@/lib/protocol';
import { Section } from './Section';

const WINDOW_MS = 60_000;
const MAX_LANES = 14;

const STATE_LABEL: Record<DomainState, { label: string; color: string }> = {
  fetching: { label: 'Fetching', color: C.good },
  waiting: { label: 'Waiting its turn', color: C.neutral },
  backoff: { label: 'Backing off', color: C.warning },
  'robots-pending': { label: 'Reading robots.txt', color: C.neutral },
  abandoned: { label: 'Bot wall, stopped', color: C.critical },
};

// Phones: [site | delay | pages] on one line, the lane full-width below.
// Wider screens: one line per site with every column.
const COLS = 'grid-cols-[minmax(0,1fr)_64px_44px] md:grid-cols-[200px_minmax(0,1fr)_150px_64px_56px_96px]';

export function DomainLanes({
  domains, events, now, startedAt,
}: { domains: DomainRow[]; events: CrawlEvent[]; now: number; startedAt: number }) {
  // Busiest sites first for selection, then alphabetical so rows don't jump around.
  const lanes = useMemo(
    () => [...domains].slice(0, MAX_LANES).sort((a, b) => a.domain.localeCompare(b.domain)),
    [domains],
  );
  const byDomain = useMemo(() => {
    const m = new Map<string, CrawlEvent[]>();
    for (const e of events) {
      const list = m.get(e.domain);
      if (list) list.push(e);
      else m.set(e.domain, [e]);
    }
    return m;
  }, [events]);

  // Shift so that `now` sits at the right edge of the lane.
  const shiftPct = now ? -((now - WINDOW_MS - startedAt) / WINDOW_MS) * 100 : 0;

  return (
    <Section
      title="Requests per site, last 60 seconds"
      note="Each row is one site. Marks within a row stay evenly spaced because every site gets its own rate limit; the crawl is fast only because many rows run in parallel."
    >
      <Legend />

      <div role="table" aria-label="Per-site crawl activity" className="mt-4">
        <div role="row" className={`hidden md:grid ${COLS} gap-x-4 pb-2 text-[13px] text-ink-3`}>
          <span role="columnheader">Site</span>
          <span role="columnheader" className="flex justify-between">
            <span>60 s ago</span><span>45</span><span>30</span><span>15</span><span>now</span>
          </span>
          <span role="columnheader">State</span>
          <span role="columnheader" className="text-right">Delay</span>
          <span role="columnheader" className="text-right">Pages</span>
          <span role="columnheader">Rendered</span>
        </div>

        {lanes.map((d) => (
          <Lane key={d.domain} d={d} events={byDomain.get(d.domain) ?? []} now={now} startedAt={startedAt} shiftPct={shiftPct} />
        ))}
      </div>

      {domains.length > MAX_LANES && (
        <p className="mt-3 text-[13px] text-ink-3">{domains.length - MAX_LANES} more sites not shown.</p>
      )}
    </Section>
  );
}

function Lane({
  d, events, now, startedAt, shiftPct,
}: { d: DomainRow; events: CrawlEvent[]; now: number; startedAt: number; shiftPct: number }) {
  const visible = now ? events.filter((e) => e.t >= now - WINDOW_MS - 5_000) : [];
  const state = STATE_LABEL[d.state];
  const decided = d.rendered + d.staticOk;
  const renderShare = decided ? d.rendered / decided : 0;

  return (
    <div role="row" className={`grid ${COLS} items-center gap-x-4 gap-y-1 border-t border-hair py-1.5 md:py-0`}>
      <span role="cell" className="truncate text-[14px] text-ink" title={d.domain}>{d.domain}</span>

      <div
        role="cell"
        aria-label={`${visible.length} requests in the last minute`}
        className="relative order-last col-span-3 h-7 overflow-hidden md:order-none md:col-span-1"
        // Fixed gridlines every 15 s. They mark "seconds ago", so they don't scroll.
        style={{ backgroundImage: `linear-gradient(to right, ${C.hair} 1px, transparent 1px)`, backgroundSize: '25% 100%' }}
      >
        <div
          className="lane-track absolute inset-0"
          style={{ transform: `translateX(${shiftPct}%)`, transition: 'transform 1000ms linear' }}
        >
          {visible.map((e, i) => <Mark key={`${e.t}-${i}`} e={e} startedAt={startedAt} />)}
        </div>
        {d.inFlight > 0 && (
          <span className="live-dot absolute right-0.5 top-1/2 h-2 w-2 -translate-y-1/2 rounded-full" style={{ background: C.good }} title="Request in flight" />
        )}
      </div>

      <span role="cell" className="hidden items-center gap-2 text-[13px] text-ink-2 md:flex">
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: state.color }} aria-hidden />
        {state.label}
      </span>
      <span role="cell" className="tnum text-right text-[13px] text-ink-2" title={d.backoffFactor > 1 ? `Backoff ×${d.backoffFactor}` : undefined}>
        {fmtMs(d.delayMs)}
      </span>
      <span role="cell" className="tnum text-right text-[14px] text-ink">{d.fetched}</span>
      <span role="cell" className="hidden items-center gap-2 text-[13px] text-ink-2 md:flex">
        <span className="relative h-1.5 w-12 rounded-full" style={{ background: C.hair }} aria-hidden>
          <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${renderShare * 100}%`, background: C.render }} />
        </span>
        <span className="tnum">{decided ? `${Math.round(renderShare * 100)}%` : '–'}</span>
      </span>
    </div>
  );
}

/** One request. Width = how long it took (min 2px), right edge = when it finished. */
function Mark({ e, startedAt }: { e: CrawlEvent; startedAt: number }) {
  const left = ((e.t - e.latencyMs - startedAt) / WINDOW_MS) * 100;
  const width = (e.latencyMs / WINDOW_MS) * 100;
  const ok = e.status !== null && e.status < 400;
  const color = e.challenge ? C.critical : e.tier === 'render' ? C.render : C.static;
  const title = `${e.status ?? 'network error'}, ${fmtMs(e.latencyMs)}, ${shortUrl(e.url)}` +
    (e.challenge ? `, bot wall (${e.challenge})` : e.escalated ? `, rendered: ${e.escalated}` : '');

  return (
    <span
      title={title}
      className="absolute top-1.5 bottom-1.5 rounded-[2px]"
      style={{
        left: `${left}%`,
        width: `max(2px, ${width}%)`,
        // Failed requests are hollow, so they're distinguishable without color.
        background: ok || e.challenge ? color : 'transparent',
        boxShadow: ok || e.challenge ? undefined : `inset 0 0 0 1.5px ${color}`,
        minWidth: e.challenge ? 4 : undefined,
      }}
    />
  );
}

function Legend() {
  const item = (swatch: React.ReactNode, label: string) => (
    <span className="flex items-center gap-2">{swatch}<span>{label}</span></span>
  );
  return (
    <div className="flex flex-wrap gap-x-6 gap-y-2 text-[13px] text-ink-2">
      {item(<span className="h-3.5 w-[3px] rounded-sm" style={{ background: C.static }} />, 'Static fetch')}
      {item(<span className="h-3.5 w-5 rounded-sm" style={{ background: C.render }} />, 'Browser render')}
      {item(<span className="h-3.5 w-1.5 rounded-sm" style={{ boxShadow: `inset 0 0 0 1.5px ${C.static}` }} />, 'Error or 4xx/5xx')}
      {item(<span className="h-3.5 w-1 rounded-sm" style={{ background: C.critical }} />, 'Bot wall detected')}
      <span className="text-ink-3">Each mark is as wide as the request took.</span>
    </div>
  );
}
