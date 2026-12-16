'use client';
/**
 * useCrawlStream — a React hook that keeps a live WebSocket to the crawler.
 *
 * Concepts:
 *  - useReducer: every incoming message is an "action"; the reducer computes
 *    the next state. All state transitions live in one pure function, which
 *    makes them easy to reason about and test.
 *  - Reconnect with exponential backoff + jitter: if the crawler isn't running
 *    (or restarts), retry after 0.5s, 1s, 2s, 4s... capped at 10s. Jitter
 *    (randomizing each delay) stops many clients from retrying in lockstep
 *    and stampeding a server that just came back. Same idea as the crawler's
 *    own 429 backoff, from the client side.
 *  - Clock offset: event timestamps come from the crawler's clock. We record
 *    (serverTime - browserTime) so the lanes line up even if the clocks differ.
 */
import { useEffect, useReducer, useRef } from 'react';
import type { CrawlEvent, CrawlMeta, CrawlStatus, MetricsSnapshot, SeriesPoint, ServerMessage } from './protocol';

export type Connection = 'connecting' | 'open' | 'retrying';

export interface StreamState {
  connection: Connection;
  retryInSec: number;
  meta: CrawlMeta | null;
  status: CrawlStatus | null;
  canControl: boolean;      // the service accepts start/stop from the dashboard
  snapshot: MetricsSnapshot | null;
  series: SeriesPoint[];
  events: CrawlEvent[];     // recent, newest last
  clockOffsetMs: number;    // serverNow - browserNow
}

const MAX_EVENTS = 4000;
const EVENT_HORIZON_MS = 120_000;

type Action =
  | { kind: 'open' }
  | { kind: 'retrying'; inSec: number }
  | { kind: 'message'; msg: ServerMessage; receivedAt: number };

const initial: StreamState = {
  connection: 'connecting', retryInSec: 0, meta: null, status: null, canControl: false,
  snapshot: null, series: [], events: [], clockOffsetMs: 0,
};

function trimEvents(events: CrawlEvent[]): CrawlEvent[] {
  if (!events.length) return events;
  const horizon = events[events.length - 1].t - EVENT_HORIZON_MS;
  let start = Math.max(0, events.length - MAX_EVENTS);
  while (start < events.length && events[start].t < horizon) start++;
  return start ? events.slice(start) : events;
}

function reducer(state: StreamState, action: Action): StreamState {
  switch (action.kind) {
    case 'open':
      return { ...state, connection: 'open', retryInSec: 0 };
    case 'retrying':
      return { ...state, connection: 'retrying', retryInSec: action.inSec };
    case 'message': {
      const { msg, receivedAt } = action;
      switch (msg.type) {
        case 'hello': // a (re)connect or a NEW crawl: replace everything with the server's view
          return {
            ...state, meta: msg.meta, status: msg.status, canControl: msg.canControl, snapshot: msg.snapshot,
            series: msg.series, events: trimEvents(msg.events),
            clockOffsetMs: msg.snapshot ? msg.snapshot.t - receivedAt : state.clockOffsetMs,
          };
        case 'snapshot':
          return { ...state, status: msg.status, snapshot: msg.snapshot, clockOffsetMs: msg.snapshot.t - receivedAt };
        case 'point':
          return { ...state, series: [...state.series, msg.point].slice(-3600) };
        case 'events':
          return { ...state, events: trimEvents([...state.events, ...msg.events]) };
      }
    }
  }
  return state;
}

export function useCrawlStream(url: string | null): StreamState {
  const [state, dispatch] = useReducer(reducer, initial);
  const attempt = useRef(0);

  useEffect(() => {
    if (!url) return; // not decided yet (see Dashboard: it reads ?shard= after mount)
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;

    const connect = () => {
      ws = new WebSocket(url);
      ws.onopen = () => {
        attempt.current = 0;
        dispatch({ kind: 'open' });
      };
      ws.onmessage = (e) => {
        dispatch({ kind: 'message', msg: JSON.parse(e.data) as ServerMessage, receivedAt: Date.now() });
      };
      ws.onclose = () => {
        if (disposed) return;
        const base = Math.min(10_000, 500 * 2 ** attempt.current);
        const delay = base / 2 + Math.random() * (base / 2); // "equal jitter"
        attempt.current++;
        dispatch({ kind: 'retrying', inSec: Math.ceil(delay / 1000) });
        retryTimer = setTimeout(connect, delay);
      };
      // onerror is always followed by onclose, which handles the retry.
    };

    connect();
    return () => {
      // Cleanup when the component unmounts (or React re-runs the effect in dev).
      disposed = true;
      clearTimeout(retryTimer);
      ws?.close();
    };
  }, [url]);

  return state;
}
