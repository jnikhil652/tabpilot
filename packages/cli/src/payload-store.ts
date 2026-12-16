/**
 * On-disk store for large tool results.
 *
 * A screenshot, an accessibility tree or a console dump over
 * `maxInlineBytes` (32 KiB by default) is kept out of the agent's context: the
 * daemon stores it, returns a short `tp_<8-hex>` handle, and `fetch_handle`
 * retrieves it later when the agent actually needs the bytes.
 *
 * Records are written to `<payloadsDir>/<handle>.json` (mode `0600`) and cached
 * in memory with a TTL (30 minutes by default).
 */

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { ensurePrivateDir, getPayloadsDir } from './paths.js';

export const DEFAULT_MAX_INLINE_BYTES = 32_768;
export const DEFAULT_PAYLOAD_TTL_MS = 30 * 60 * 1000;

const HANDLE_PATTERN = /^tp_[0-9a-f]{8}$/;

export interface PayloadMeta {
  kind?: string;
  mimeType?: string;
  summary?: string;
  /** Extra fields (`untrusted`, `sessionId`, `tool`) are preserved. */
  [key: string]: unknown;
}

interface StoredPayload {
  handle: string;
  createdAt: number;
  expiresAt: number;
  bytes: number;
  meta: PayloadMeta;
  data: unknown;
}

export interface PayloadStoreOptions {
  /** Defaults to `getPayloadsDir()`. */
  dir?: string;
  /** Results at or below this size stay inline. Default 32 KiB. */
  maxInlineBytes?: number;
  /** How long a stored payload stays fetchable. Default 30 minutes. */
  ttlMs?: number;
  /** Clock injection for tests. */
  now?: () => number;
}

export interface PutResult {
  handle: string;
  bytes: number;
  summary?: string;
}

export class PayloadStore {
  private readonly dir: string;
  private readonly maxInlineBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, StoredPayload>();

  constructor(options: PayloadStoreOptions = {}) {
    this.dir = options.dir ?? getPayloadsDir();
    this.maxInlineBytes = options.maxInlineBytes ?? DEFAULT_MAX_INLINE_BYTES;
    this.ttlMs = options.ttlMs ?? DEFAULT_PAYLOAD_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  /** Directory payload files are written to. */
  get directory(): string {
    return this.dir;
  }

  /** Size above which a result should be offloaded. */
  get inlineLimit(): number {
    return this.maxInlineBytes;
  }

  /** UTF-8 byte length of a value's JSON form. */
  bytesOf(data: unknown): number {
    const json = JSON.stringify(data);
    return json === undefined ? 0 : Buffer.byteLength(json, 'utf8');
  }

  /** `true` when the value is too big to stay inline. */
  shouldOffload(data: unknown): boolean {
    return this.bytesOf(data) > this.maxInlineBytes;
  }

  /** Store a value and return its handle. */
  put(data: unknown, meta: PayloadMeta = {}): PutResult {
    ensurePrivateDir(this.dir);
    const handle = this.createHandle();
    const createdAt = this.now();
    const record: StoredPayload = {
      handle,
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      bytes: this.bytesOf(data),
      meta,
      data,
    };
    const file = path.join(this.dir, `${handle}.json`);
    fs.writeFileSync(file, JSON.stringify(record), {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.chmodSync(file, 0o600);
    this.cache.set(handle, record);

    const summary = meta.summary;
    return summary === undefined
      ? { handle, bytes: record.bytes }
      : { handle, bytes: record.bytes, summary };
  }

  /** Read a stored value. Returns `undefined` for unknown or expired handles. */
  get(handle: string): { data: unknown; meta: PayloadMeta } | undefined {
    if (!HANDLE_PATTERN.test(handle)) {
      return undefined;
    }

    const cached = this.cache.get(handle);
    if (cached !== undefined) {
      if (cached.expiresAt <= this.now()) {
        this.evict(handle);
        return undefined;
      }
      return { data: cached.data, meta: cached.meta };
    }

    let text: string;
    try {
      text = fs.readFileSync(path.join(this.dir, `${handle}.json`), 'utf8');
    } catch {
      return undefined;
    }

    let record: StoredPayload;
    try {
      record = JSON.parse(text) as StoredPayload;
    } catch {
      this.evict(handle);
      return undefined;
    }

    if (typeof record.expiresAt !== 'number' || record.expiresAt <= this.now()) {
      this.evict(handle);
      return undefined;
    }

    this.cache.set(handle, record);
    return { data: record.data, meta: record.meta };
  }

  /** Drop expired cache entries and files. Returns how many were removed. */
  cleanup(): number {
    const now = this.now();
    let removed = 0;

    for (const [handle, record] of this.cache) {
      if (record.expiresAt <= now) {
        this.evict(handle);
        removed += 1;
      }
    }

    let files: string[];
    try {
      files = fs.readdirSync(this.dir);
    } catch {
      return removed;
    }

    for (const file of files) {
      if (!file.endsWith('.json')) {
        continue;
      }
      const handle = file.slice(0, -'.json'.length);
      if (!HANDLE_PATTERN.test(handle) || this.cache.has(handle)) {
        continue;
      }

      let expired = false;
      try {
        const full = path.join(this.dir, file);
        // Old files can add up to gigabytes, so do not read them.
        expired = fs.statSync(full).mtimeMs + this.ttlMs <= now;
        if (!expired) {
          const record = JSON.parse(fs.readFileSync(full, 'utf8')) as StoredPayload;
          expired = typeof record.expiresAt !== 'number' || record.expiresAt <= now;
        }
      } catch {
        expired = true;
      }

      if (expired) {
        this.evict(handle);
        removed += 1;
      }
    }

    return removed;
  }

  private evict(handle: string): void {
    this.cache.delete(handle);
    try {
      fs.rmSync(path.join(this.dir, `${handle}.json`), { force: true });
    } catch {
      // Nothing to clean up.
    }
  }

  private createHandle(): string {
    for (;;) {
      const handle = `tp_${randomBytes(4).toString('hex')}`;
      if (!this.cache.has(handle) && !fs.existsSync(path.join(this.dir, `${handle}.json`))) {
        return handle;
      }
    }
  }
}
