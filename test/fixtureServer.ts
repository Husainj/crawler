/**
 * fixtureServer.ts — a tiny local "internet" built to exercise every crawler feature.
 *
 *   npm run fixture                                                  # terminal 1
 *   npm run crawl -- --seeds test/seeds.local.json --delay 200 -v    # terminal 2
 *
 * One server, three hostnames (the crawler treats each as a separate domain):
 *
 *   localhost    normal site: robots.txt, redirects, 429s, duplicates, plus
 *                /spa (needs JS → should escalate) and /ssr (Next.js-style
 *                server-rendered → should NOT escalate)
 *   [::1]        a pure single-page app: every URL is an empty JS shell
 *                → after a few pages, render affinity kicks in
 *   127.0.0.1    behind a fake bot wall: every page is a "Just a moment..."
 *                challenge → domain should be abandoned after ONE request
 *
 * Watch this server's log: timestamps show politeness spacing, /private and
 * /big.png should NEVER appear (robots.txt / CDP blocking).
 */
import { createServer } from 'node:http';

const PORT = 4321;
const start = Date.now();
let flakyHits = 0;

type Reply = { status: number; headers?: Record<string, string>; body?: string };

const page = (title: string, body: string) =>
  `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1>${body}</main></body></html>`;

/** The SPA shell: no content until JavaScript fetches it from /api/page. */
const SPA_SHELL = `<!doctype html><html><head><title>Loading…</title></head><body>
<div id="root"></div>
<img src="/big.png" alt="">
<script>
  fetch('/api/page?path=' + encodeURIComponent(location.pathname))
    .then((r) => r.json())
    .then((d) => {
      document.title = d.title;
      document.getElementById('root').innerHTML =
        '<main><h1>' + d.title + '</h1><p>' + d.text + '</p>' +
        d.links.map((l) => '<a href="' + l + '">' + l + '</a>').join(' ') + '</main>';
    });
</script></body></html>`;

/** Content the SPA's API serves, per path. */
function apiPage(path: string): { title: string; text: string; links: string[] } {
  const m = /^\/item\/(\d+)$/.exec(path);
  if (m) {
    const n = Number(m[1]);
    return {
      title: `Item ${n}`,
      text: `This text only exists after JavaScript runs. Unique details about item number ${n}.`,
      links: n < 8 ? [`/item/${n + 1}`, `/item/${n + 2}`] : [],
    };
  }
  if (path === '/spa') {
    return { title: 'SPA page on localhost', text: 'Rendered client-side by JavaScript.', links: ['/page/6'] };
  }
  return { title: 'SPA home', text: 'Welcome to the single-page app.', links: ['/item/1', '/item/2'] };
}

const ROBOTS: Reply = { status: 200, headers: { 'content-type': 'text/plain' }, body: 'User-agent: *\nDisallow: /private\n' };

function localhostRoutes(path: string): Reply | undefined {
  switch (path) {
    case '/robots.txt': return ROBOTS;
    case '/': return {
      status: 200,
      body: page('Home', `
        <a href="/page/1">page 1</a>
        <a href="/page/1#section">page 1 again (fragment)</a>
        <a href="/page/1?utm_source=newsletter">page 1 again (tracking param)</a>
        <a href="/private/secret">disallowed by robots.txt</a>
        <a href="/dup-a">dup a</a> <a href="/dup-b">dup b</a>
        <a href="/flaky">flaky (429s)</a>
        <a href="/old-page">redirects</a>
        <a href="/spa">client-side rendered page</a>
        <a href="/ssr">server-side rendered Next.js-style page</a>
        <a href="/js-redirect">one-line JS redirect (should NOT need a browser)</a>
        <a href="/logo.png">an image</a>
        <a href="/nofollow" rel="nofollow">nofollow link</a>
        <a href="mailto:hi@example.com">email</a>`),
    };
    case '/dup-a':
    case '/dup-b': return { status: 200, body: page('Same', '<p>Identical content on two URLs.</p>') };
    case '/flaky':
      flakyHits++;
      if (flakyHits <= 2) return { status: 429, headers: { 'retry-after': '1' }, body: 'slow down' };
      return { status: 200, body: page('Flaky', `<p>Worked on attempt ${flakyHits}.</p>`) };
    case '/old-page': return { status: 301, headers: { location: '/page/2' } };
    case '/nofollow': return { status: 200, body: page('Should not be crawled', '') };
    case '/private/secret': return { status: 200, body: page('SECRET — robots.txt violated!', '') };
    case '/spa': return { status: 200, body: SPA_SHELL };
    case '/js-redirect': return { status: 200, body: '<script>window.location.href="/page/7"</script>' };
    case '/ssr': return {
      status: 200,
      // Has framework markers (__next, __NEXT_DATA__) but the content is already in the HTML.
      body: `<!doctype html><html><head><title>SSR page</title></head><body><div id="__next"><main>
        <h1>Server-rendered page</h1>
        ${'<p>This paragraph was rendered on the server, so a static fetch already sees it. </p>'.repeat(20)}
        </main></div><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}}}</script>
        <script src="/_next/static/chunks/main.js"></script></body></html>`,
    };
  }
  const m = /^\/page\/(\d+)$/.exec(path);
  if (m) {
    const n = Number(m[1]);
    const links = n < 8 ? `<a href="/page/${n + 1}">next</a> <a href="/page/${n + 2}">skip</a>` : '';
    return { status: 200, body: page(`Page ${n}`, `<p>Unique content for page ${n}.</p>${links}`) };
  }
  if (path === '/api/page') return undefined; // handled below (needs the query string)
  return undefined;
}

function spaRoutes(path: string): Reply {
  if (path === '/robots.txt') return ROBOTS;
  return { status: 200, body: SPA_SHELL }; // every URL is the same empty shell
}

/** Imitates a Cloudflare-style interstitial. (Markup is a simplified look-alike.) */
function botWall(): Reply {
  return {
    status: 403,
    body: `<!doctype html><html><head><title>Just a moment...</title></head><body>
      <div id="challenge-body">Checking if the site connection is secure</div>
      <script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></body></html>`,
  };
}

createServer((req, res) => {
  const url = req.url ?? '/';
  const [path, query = ''] = url.split('?');
  const host = req.headers.host ?? '';
  const t = ((Date.now() - start) / 1000).toFixed(2).padStart(7);
  console.log(`${t}s  ${host.padEnd(16)} ${req.method} ${url}`);

  let r: Reply | undefined;
  if (path === '/api/page') {
    const p = new URLSearchParams(query).get('path') ?? '/';
    r = { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(apiPage(p)) };
  } else if (host.startsWith('127.0.0.1')) {
    r = path === '/robots.txt' ? ROBOTS : botWall();
  } else if (host.startsWith('[::1]')) {
    r = spaRoutes(path);
  } else {
    r = localhostRoutes(path);
  }
  r ??= { status: 404, body: page('Not found', '') };

  res.writeHead(r.status, { 'content-type': 'text/html; charset=utf-8', ...r.headers });
  res.end(r.body ?? '');
}).listen(PORT, () => {
  console.log(`fixture "internet" on port ${PORT}:`);
  console.log(`  http://localhost:${PORT}/   normal site`);
  console.log(`  http://[::1]:${PORT}/       single-page app (JS only)`);
  console.log(`  http://127.0.0.1:${PORT}/   behind a bot wall`);
});
