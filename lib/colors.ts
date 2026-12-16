/**
 * The same tokens as globals.css, for places that need literal values
 * (Recharts sets SVG attributes, which can't reliably resolve CSS variables).
 */
export const C = {
  page: '#0c1726',
  surface: '#12213a',
  hair: '#1f3049',
  axis: '#34496a',
  ink: '#e8eef7',
  ink2: '#8fa3bf',
  ink3: '#5f7493',
  line: '#c9d6e8',     // single-series lines: neutral, so they never read as "static" or "render"
  static: '#338ced',
  render: '#e76624',
  good: '#0aac23',
  warning: '#fbb315',
  serious: '#f18a59',
  critical: '#dc3c3d',
  neutral: '#6f86a6',
} as const;

/** HTTP status → status color. Color is secondary: every use also shows the code and a name. */
export function statusColor(code: string): string {
  if (code === 'error') return C.critical;
  const n = Number(code);
  if (n >= 200 && n < 300) return C.good;
  if (n >= 300 && n < 400) return C.neutral;
  if (n >= 400 && n < 500) return C.warning;
  return C.serious;
}
