/**
 * Append-only audit log (`~/.tabpilot/audit/YYYY-MM-DD.jsonl`).
 *
 * Every tool attempt is one JSONL line. Typed text, form values and JS
 * expressions go through `redactSensitiveArgs` from `@tabpilot/protocol` first,
 * so a password an agent types is never stored in plain text.
 *
 * The logger also keeps a small in-memory ring buffer and notifies subscribers,
 * which is what feeds the live activity feed in the Chrome side panel.
 */

import fs from 'node:fs';
import path from 'node:path';

import { redactSensitiveArgs } from '@tabpilot/protocol';

import { ensurePrivateDir, getAuditDir } from './paths.js';

export type AuditStatus = 'ok' | 'error' | 'blocked';

export interface AuditInput {
  /** Daemon-assigned session id. */
  sessionId: string;
  /** Normalised agent name (`claude-code`, `codex`, …). */
  agent: string;
  /** Tool name (`navigate`, `type`, …). */
  tool: string;
  /** Origin of the tab involved, when a URL was part of the call. */
  origin?: string;
  /** Tool args, already safe to store once redacted by the logger. */
  args: Record<string, unknown>;
  status: AuditStatus;
  durationMs: number;
  /** Canonical `<CODE>: <message>` on failure. */
  error?: string;
}

export interface AuditEntry extends AuditInput {
  /** ISO-8601 timestamp. */
  ts: string;
}

export type AuditSubscriber = (entry: AuditEntry) => void;

export interface AuditLoggerOptions {
  /** Defaults to `getAuditDir()`. */
  dir?: string;
  /** Ring-buffer size for the in-memory feed. Default 200. */
  ringSize?: number;
  /** Clock injection for tests. */
  now?: () => number;
}

export const DEFAULT_AUDIT_RING_SIZE = 200;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Local calendar date, so a day's file matches the user's day. */
function localDate(now: number): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export class AuditLogger {
  private readonly dir: string;
  private readonly ringSize: number;
  private readonly now: () => number;
  private readonly ring: AuditEntry[] = [];
  private readonly subscribers = new Set<AuditSubscriber>();
  private readonly verifiedFiles = new Set<string>();

  constructor(options: AuditLoggerOptions = {}) {
    this.dir = options.dir ?? getAuditDir();
    this.ringSize = options.ringSize ?? DEFAULT_AUDIT_RING_SIZE;
    this.now = options.now ?? Date.now;
  }

  /** Directory the JSONL files are written to. */
  get directory(): string {
    return this.dir;
  }

  /**
   * Record one attempt: redact, append to disk, push to the ring buffer and
   * notify subscribers. Never throws — an audit write failure must not break a
   * tool call, so it is reported on stderr instead.
   */
  log(input: AuditInput): AuditEntry {
    const now = this.now();
    const entry: AuditEntry = {
      ts: new Date(now).toISOString(),
      ...input,
      args: redactSensitiveArgs(input.tool, input.args),
    };

    try {
      this.append(entry, localDate(now));
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      console.error(`tabpilot: audit log write failed: ${reason}`);
    }

    this.ring.push(entry);
    if (this.ring.length > this.ringSize) {
      this.ring.splice(0, this.ring.length - this.ringSize);
    }

    for (const subscriber of this.subscribers) {
      try {
        subscriber(entry);
      } catch {
        // A broken subscriber (e.g. a closed side panel) must not stop the log.
      }
    }

    return entry;
  }

  /** Most recent entries, oldest first. */
  entries(): AuditEntry[] {
    return [...this.ring];
  }

  /** Subscribe to new entries; returns an unsubscribe function. */
  subscribe(subscriber: AuditSubscriber): () => void {
    this.subscribers.add(subscriber);
    return () => {
      this.subscribers.delete(subscriber);
    };
  }

  private append(entry: AuditEntry, date: string): void {
    ensurePrivateDir(this.dir);
    const file = path.join(this.dir, `${date}.jsonl`);
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    if (!this.verifiedFiles.has(file)) {
      fs.chmodSync(file, 0o600);
      this.verifiedFiles.add(file);
    }
  }
}
