'use client';
/**
 * StartCrawlForm — type a URL, press Start crawl. Sends POST /crawl to the service;
 * the new crawl then arrives over the WebSocket as a fresh `hello`.
 */
import { useState } from 'react';
import { postJson } from '@/lib/api';

const PAGE_OPTIONS = [50, 100, 300, 1000];

export function StartCrawlForm({ apiBase, onStarted }: { apiBase: string; onStarted?: () => void }) {
  const [url, setUrl] = useState('');
  const [maxPages, setMaxPages] = useState(100);
  const [followExternal, setFollowExternal] = useState(false);
  const [render, setRender] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!url.trim()) {
      setError('Enter the address of the site to crawl, like https://example.com.');
      return;
    }
    setBusy(true);
    setError(null);
    const r = await postJson(apiBase, '/crawl', { url: url.trim(), maxPages, followExternal, render });
    setBusy(false);
    if (!r.ok) setError(r.error);
    else onStarted?.();
  }

  return (
    <form onSubmit={submit} noValidate className="w-full">
      <label htmlFor="crawl-url" className="block text-[14px] text-ink-2">Website to crawl</label>
      <div className="mt-2 flex flex-col gap-3 sm:flex-row">
        <input
          id="crawl-url"
          type="url"
          inputMode="url"
          autoComplete="url"
          autoFocus
          placeholder="https://example.com"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'crawl-error' : 'crawl-help'}
          className="min-w-0 flex-1 rounded-md border border-axis bg-transparent px-3.5 py-2.5 text-[16px] text-ink placeholder:text-ink-3 focus:border-static focus:outline-none"
        />
        <button
          type="submit"
          disabled={busy}
          className="rounded-md bg-ink px-5 py-2.5 text-[15px] font-semibold text-page transition-opacity hover:opacity-90 disabled:opacity-60"
        >
          {busy ? 'Starting…' : 'Start crawl'}
        </button>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-3 text-[14px] text-ink-2">
        <label className="flex items-center gap-2">
          Max pages
          <select
            value={maxPages}
            onChange={(e) => setMaxPages(Number(e.target.value))}
            className="rounded-md border border-axis bg-page px-2 py-1 text-ink focus:border-static focus:outline-none"
          >
            {PAGE_OPTIONS.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={followExternal} onChange={(e) => setFollowExternal(e.target.checked)} className="h-4 w-4 accent-[var(--static)]" />
          Follow links to other sites
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={render} onChange={(e) => setRender(e.target.checked)} className="h-4 w-4 accent-[var(--static)]" />
          Render pages that need JavaScript
        </label>
      </div>

      {error ? (
        <p id="crawl-error" role="alert" className="mt-3 text-[14px]" style={{ color: 'var(--serious)' }}>{error}</p>
      ) : (
        <p id="crawl-help" className="mt-3 text-[13px] text-ink-3">
          Crawls politely: one request at a time per site, at least a second apart, and robots.txt is obeyed.
        </p>
      )}
    </form>
  );
}
