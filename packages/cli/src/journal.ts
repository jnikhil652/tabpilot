/**
 * Action journal (`~/.tabpilot/runs/<sessionId>.jsonl`).
 *
 * The audit log answers "what did an agent do"; a `ref_12` in it means nothing
 * once the page is gone. The journal keeps what is needed to repeat or explain
 * a run: the page, the role and accessible name of each target, and sizes.
 * Typed values are never written. `surface` leaves room for phone actions.
 */

import fs from 'node:fs';
import path from 'node:path';

import { JournalTargetSchema, redactSensitiveArgs, redactUrl } from '@tabpilot/protocol';
import { z } from 'zod';

import { ensurePrivateDir, getRunsDir } from './paths.js';

export const JOURNAL_TTL_MS = 14 * 24 * 60 * 60 * 1000;

const JournalEntrySchema = z.object({
  ts: z.string(),
  surface: z.enum(['browser', 'mobile']),
  sessionId: z.string(),
  sessionName: z.string().optional(),
  agent: z.string(),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()),
  ok: z.boolean(),
  /** Page the action ran on. Secrets in the query string are removed. */
  url: z.string().optional(),
  target: JournalTargetSchema.optional(),
  durationMs: z.number(),
  /** Size of the result handed to the agent. */
  resultBytes: z.number(),
  error: z.string().optional(),
  /** File name inside `runs/<sessionId>/`. */
  shot: z.string().optional(),
  /** The result was an image. */
  image: z.literal(true).optional(),
  /** A CLI command read the result, not the agent. */
  via: z.string().optional(),
});
export type JournalEntry = z.infer<typeof JournalEntrySchema>;

/** `shot` is the image itself here; the entry keeps only its file name. */
export interface JournalInput extends Omit<JournalEntry, 'ts' | 'surface'> {
  surface?: JournalEntry['surface'];
}

const SESSION_FILE = /^[A-Za-z0-9_-]{1,80}$/;

export class Journal {
  private readonly dir: string;
  private readonly now: () => number;
  private shots = 0;

  constructor(options: { dir?: string; now?: () => number } = {}) {
    this.dir = options.dir ?? getRunsDir();
    this.now = options.now ?? Date.now;
  }

  /** Never throws: a journal problem must not break a tool call. */
  log({ shot, ...input }: JournalInput): void {
    try {
      if (!SESSION_FILE.test(input.sessionId)) return;
      const entry: JournalEntry = {
        ts: new Date(this.now()).toISOString(),
        surface: 'browser',
        ...input,
        args: redactSensitiveArgs(input.tool, input.args),
        ...(input.url === undefined ? {} : { url: redactUrl(input.url) }),
        ...(input.target?.href === undefined
          ? {}
          : { target: { ...input.target, href: redactUrl(input.target.href) } }),
      };
      ensurePrivateDir(this.dir);
      if (shot !== undefined) {
        this.shots += 1;
        const folder = ensurePrivateDir(path.join(this.dir, input.sessionId));
        entry.shot = `${this.now()}-${this.shots}.jpg`;
        fs.writeFileSync(path.join(folder, entry.shot), Buffer.from(shot, 'base64'), { mode: 0o600 });
      }
      fs.appendFileSync(
        path.join(this.dir, `${input.sessionId}.jsonl`),
        `${JSON.stringify(entry)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
    } catch (cause) {
      console.error(
        `tabpilot: journal write failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  /** Delete runs that have not been written to for 14 days. */
  prune(): void {
    if (!fs.existsSync(this.dir)) return;
    for (const name of fs.readdirSync(this.dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(this.dir, name);
      try {
        if (this.now() - fs.statSync(file).mtimeMs > JOURNAL_TTL_MS) {
          fs.rmSync(file);
          fs.rmSync(`${file.slice(0, -'.jsonl'.length)}.html`, { force: true });
          fs.rmSync(file.slice(0, -'.jsonl'.length), { recursive: true, force: true });
        }
      } catch {
        // Another process may have removed it first.
      }
    }
  }
}

export function readRun(file: string): JournalEntry[] {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .flatMap((line) => {
      if (line === '') return [];
      try {
        const parsed = JournalEntrySchema.safeParse(JSON.parse(line));
        return parsed.success ? [parsed.data] : [];
      } catch {
        return []; // A half-written last line.
      }
    });
}

/** The newest run for a `--session` name, or an exact session id. */
export function readSessionRun(session: string, dir = getRunsDir()): JournalEntry[] {
  if (!fs.existsSync(dir)) return [];
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => path.join(dir, name))
    .toSorted((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  for (const file of files) {
    const entries = readRun(file);
    if (path.basename(file) === `${session}.jsonl` || entries.some((e) => e.sessionName === session))
      return entries;
  }
  return [];
}
