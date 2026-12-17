/** Small formatting helpers shared by the panels. */

const int = new Intl.NumberFormat('en-US');

export const fmtInt = (n: number) => int.format(Math.round(n));

export function fmtRate(n: number): string {
  return n >= 100 ? fmtInt(n) : n.toFixed(1);
}

/** 1234 ms → "1.2 s", 340 → "340 ms" */
export function fmtMs(ms: number): string {
  if (!ms) return '0 ms';
  return ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s` : `${Math.round(ms)} ms`;
}

/** 83 → "1:23" */
export function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

export function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 ** 2) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  return `${(b / 1024 ** 3).toFixed(2)} GB`;
}

/** "https://en.wikipedia.org/wiki/Web_crawler" → "en.wikipedia.org/wiki/Web_crawler" */
export function shortUrl(url: string): string {
  return url.replace(/^https?:\/\//, '');
}
