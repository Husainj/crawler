'use client';
/**
 * LineSeries — one measure over crawl time. Deliberately simple:
 *   - ONE series, ONE y-axis. Two measures with different scales get two
 *     charts sharing an x-axis, never a dual-axis chart (the alignment of two
 *     scales is arbitrary and invents correlations).
 *   - 2px line, hairline grid, recessive axes, no animation (it's live data;
 *     animating every update would make the chart swim).
 *   - Hover crosshair + tooltip for exact values.
 */
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { C } from '@/lib/colors';
import { fmtClock } from '@/lib/format';
import type { SeriesPoint } from '@/lib/protocol';

type NumericKey = { [K in keyof SeriesPoint]: SeriesPoint[K] extends number ? K : never }[keyof SeriesPoint];

export function LineSeries({
  data, dataKey, label, format, height = 170, step = false,
}: {
  data: SeriesPoint[];
  dataKey: NumericKey;
  label: string;
  format: (v: number) => string;
  height?: number;
  step?: boolean;
}) {
  return (
    <div style={{ height }} aria-label={`${label} over time`} role="img">
      <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 400, height }}>
        <LineChart data={data} margin={{ top: 6, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} stroke={C.hair} />
          <XAxis
            dataKey="elapsedSec" type="number" domain={['dataMin', 'dataMax']}
            tickFormatter={fmtClock} stroke={C.axis} tick={{ fill: C.ink3, fontSize: 12 }}
            tickLine={false} minTickGap={40}
          />
          <YAxis
            width={44} stroke="none" tick={{ fill: C.ink3, fontSize: 12 }}
            tickFormatter={(v: number) => format(v)} allowDecimals={false}
          />
          <Tooltip
            cursor={{ stroke: C.axis, strokeWidth: 1 }}
            isAnimationActive={false}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const p = payload[0].payload as SeriesPoint;
              return (
                <div className="rounded-md border border-hair bg-surface px-3 py-2 text-[13px] shadow-lg">
                  <div className="text-ink-3">at {fmtClock(p.elapsedSec)}</div>
                  <div className="tnum text-ink">{label}: {format(p[dataKey])}</div>
                </div>
              );
            }}
          />
          <Line
            type={step ? 'stepAfter' : 'monotone'} dataKey={dataKey} stroke={C.line} strokeWidth={2}
            dot={false} activeDot={{ r: 4, fill: C.line, stroke: C.page, strokeWidth: 2 }} isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
