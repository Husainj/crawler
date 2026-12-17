/**
 * storage.ts — write crawled pages to disk as JSON Lines (one JSON object per line).
 *
 * JSONL is the standard format for crawl output: you can append without
 * rewriting the file, stream it line by line, and `grep`/`jq` it directly.
 */
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';

export interface PageRecord {
  url: string;
  finalUrl: string;
  status: number;
  depth: number;
  title: string;
  contentHash: string;
  textLength: number;
  text: string;
  outLinks: number;
  renderedWithJs: boolean;
  escalationReason?: string; // why the static version wasn't good enough
  latencyMs: number;
  fetchedAt: string;
}

const MAX_TEXT_CHARS = 20_000;

export class PageStore {
  private readonly out: WriteStream;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.out = createWriteStream(path, { flags: 'w' });
  }

  write(rec: PageRecord): void {
    this.out.write(JSON.stringify({ ...rec, text: rec.text.slice(0, MAX_TEXT_CHARS) }) + '\n');
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.out.end(resolve));
  }
}
