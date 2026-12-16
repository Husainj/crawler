import { C, statusColor } from '@/lib/colors';
import { fmtMs, shortUrl } from '@/lib/format';
import type { CrawlEvent } from '@/lib/protocol';
import { Section } from './Section';

const SHOW = 40; // on wide screens the column clips to the height of the panels beside it

export function Feed({ events }: { events: CrawlEvent[] }) {
  const recent = events.slice(-SHOW).reverse();
  return (
    <Section title="Latest pages" note="Newest first. Hover a row for the full URL.">
      <ol className="divide-y divide-hair">
        {recent.map((e, i) => (
          <li key={`${e.t}-${i}`} className="grid grid-cols-[44px_minmax(0,1fr)_56px] items-baseline gap-x-3 py-1.5 text-[13px]" title={e.url}>
            <span className="tnum flex items-center gap-1.5 text-ink">
              <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: statusColor(e.status === null ? 'error' : String(e.status)) }} aria-hidden />
              {e.status ?? 'ERR'}
            </span>
            <span className="min-w-0">
              <span className="block truncate text-ink">{e.title || shortUrl(e.url)}</span>
              <span className="block truncate text-ink-3">
                {e.title ? shortUrl(e.url) : ''}
                <Tags e={e} />
              </span>
            </span>
            <span className="tnum text-right text-ink-2">
              {e.tier === 'render' && <span style={{ color: C.render }}>JS </span>}
              {fmtMs(e.latencyMs)}
            </span>
          </li>
        ))}
      </ol>
      {recent.length === 0 && <p className="text-[14px] text-ink-3">Pages appear here as they&rsquo;re crawled.</p>}
    </Section>
  );
}

function Tags({ e }: { e: CrawlEvent }) {
  const tags = [
    e.challenge && `bot wall (${e.challenge}), site dropped`,
    e.escalated && `rendered: ${e.escalated}`,
    e.duplicate && 'duplicate content',
    e.error,
    e.newLinks ? `${e.newLinks} new links` : null,
  ].filter(Boolean);
  if (!tags.length) return null;
  return <span className="text-ink-2">{e.title ? ', ' : ''}{tags.join(', ')}</span>;
}
