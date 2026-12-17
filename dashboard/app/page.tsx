import { Dashboard } from './components/Dashboard';

// Server Component shell. Everything live happens in the client <Dashboard/>.
// Override the stream URL with NEXT_PUBLIC_CRAWL_WS if the crawler runs elsewhere.
export default function Page() {
  const url = process.env.NEXT_PUBLIC_CRAWL_WS ?? 'ws://127.0.0.1:4000/ws';
  return <Dashboard url={url} />;
}
