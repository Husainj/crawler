/**
 * api.ts — talking to the crawl service's HTTP endpoints (POST /crawl, POST /stop).
 * The service runs on the same host/port as the WebSocket, so derive one from the other:
 *   ws://127.0.0.1:4000/ws  →  http://127.0.0.1:4000
 */
export function apiBaseFrom(wsUrl: string): string {
  return wsUrl.replace(/^ws(s?):/, 'http$1:').replace(/\/ws\/?$/, '');
}

export type ApiResult = { ok: true; data: Record<string, unknown> } | { ok: false; error: string };

export async function postJson(base: string, path: string, body?: unknown): Promise<ApiResult> {
  try {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) return { ok: false, error: String(data.error ?? `The service answered ${res.status}.`) };
    return { ok: true, data };
  } catch {
    return { ok: false, error: 'The crawl service isn\'t reachable. Start it with npm run app.' };
  }
}
