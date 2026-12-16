import { statusColor } from '@/lib/colors';
import { Section } from './Section';
import { Bars } from './Bars';

const NAMES: Record<string, string> = {
  '200': 'OK', '204': 'No content', '301': 'Moved permanently', '302': 'Found (redirect)',
  '303': 'See other', '304': 'Not modified', '307': 'Temporary redirect', '308': 'Permanent redirect',
  '401': 'Unauthorized', '403': 'Forbidden', '404': 'Not found', '410': 'Gone',
  '429': 'Too many requests', '500': 'Server error', '502': 'Bad gateway', '503': 'Unavailable',
  '504': 'Gateway timeout', error: 'Network error or timeout',
};

export function StatusCodes({ histogram }: { histogram: Record<string, number> }) {
  const rows = Object.entries(histogram)
    .sort(([a], [b]) => (a === 'error' ? 1 : b === 'error' ? -1 : Number(a) - Number(b)))
    .map(([code, n]) => ({
      key: code,
      label: code === 'error' ? NAMES.error : `${code} ${NAMES[code] ?? ''}`,
      value: n,
      color: statusColor(code),
    }));
  return (
    <Section title="Responses by HTTP status" note="Redirects are queued as new links. 429 and 503 slow the site down and retry later.">
      <Bars rows={rows} empty="No responses yet." />
    </Section>
  );
}
