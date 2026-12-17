/**
 * Bars — labeled horizontal bars in plain HTML. Each row shows its name and
 * value as text, so color is never the only carrier of meaning, and the
 * numbers are readable without hovering.
 */
import { fmtInt } from '@/lib/format';

export interface BarRow {
  key: string;
  label: string;
  value: number;
  color: string;
  hint?: string; // shown on hover
}

export function Bars({ rows, empty = 'Nothing yet.' }: { rows: BarRow[]; empty?: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (!rows.length) return <p className="text-[14px] text-ink-3">{empty}</p>;
  return (
    <ul className="space-y-2.5">
      {rows.map((r) => (
        <li key={r.key} title={r.hint} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3">
          <span className="truncate text-[14px] text-ink-2">{r.label}</span>
          <span className="tnum text-[14px] text-ink">{fmtInt(r.value)}</span>
          <span className="col-span-2 mt-1 block h-1.5 rounded-full bg-hair" aria-hidden>
            <span
              className="block h-full rounded-full"
              style={{ width: `max(${r.value ? 4 : 0}px, ${(r.value / max) * 100}%)`, background: r.color }}
            />
          </span>
        </li>
      ))}
    </ul>
  );
}
