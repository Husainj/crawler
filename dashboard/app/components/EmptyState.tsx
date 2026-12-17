import type { Connection } from '@/lib/useCrawlStream';
import { StartCrawlForm } from './StartCrawlForm';

/**
 * Shown before any crawl data exists. Tells you what to do next:
 * connected to the service → the start form; not connected → how to start it.
 */
export function EmptyState({
  url, apiBase, connection, retryInSec, canControl,
}: { url: string; apiBase: string; connection: Connection; retryInSec: number; canControl: boolean }) {
  return (
    <main className="mx-auto flex min-h-screen max-w-[720px] flex-col justify-center px-6">
      <h1 className="wordmark text-[64px] leading-[0.9] text-ink sm:text-[80px]">Crawlscope</h1>

      {connection === 'open' && canControl ? (
        <div className="mt-8">
          <StartCrawlForm apiBase={apiBase} />
        </div>
      ) : connection === 'open' ? (
        <p className="mt-6 text-[17px] leading-relaxed text-ink">
          Connected. Waiting for the crawl to report its first numbers.
        </p>
      ) : (
        <>
          <p className="mt-6 text-[17px] leading-relaxed text-ink">The crawl service isn&rsquo;t running. Start it from the project root:</p>
          <pre className="mt-3 overflow-x-auto rounded-md border border-hair px-4 py-3 text-[15px] text-ink">npm run app</pre>
          <p className="mt-4 text-[15px] leading-relaxed text-ink-2">
            This page connects to <span className="text-ink">{url}</span> and fills in on its own.{' '}
            {connection === 'retrying' ? `Next connection attempt in ${retryInSec} s.` : 'Connecting now.'}
          </p>
        </>
      )}
    </main>
  );
}
