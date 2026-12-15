/** `tabpilot usage`: roughly how many tokens TabPilot's results cost an agent. */

import fs from 'node:fs';
import path from 'node:path';

import { readRun, type JournalEntry } from './journal.js';
import { getRunsDir } from './paths.js';

/** A common rule of thumb. Real counts depend on the model and the text. */
const BYTES_PER_TOKEN = 4;

interface Row {
  calls: number;
  tokens: number;
  images: number;
}

export function summarizeUsage(entries: readonly JournalEntry[]): Record<string, unknown> {
  const total: Row = { calls: 0, tokens: 0, images: 0 };
  const groups = { session: new Map<string, Row>(), tool: new Map<string, Row>(), flow: new Map<string, Row>() };
  const add = (row: Row, entry: JournalEntry): void => {
    row.calls += 1;
    if (entry.image === true) row.images += 1;
    else row.tokens += entry.resultBytes / BYTES_PER_TOKEN;
  };
  const count = (kind: keyof typeof groups, key: string, entry: JournalEntry): void => {
    const row = groups[kind].get(key) ?? { calls: 0, tokens: 0, images: 0 };
    groups[kind].set(key, row);
    add(row, entry);
  };
  for (const entry of entries) {
    if (entry.via !== undefined) {
      // The CLI read these results itself; the agent only saw a short summary.
      count('flow', entry.via, entry);
      continue;
    }
    add(total, entry);
    count('session', entry.sessionName ?? entry.sessionId, entry);
    count('tool', entry.tool, entry);
  }
  const rounded = (row: Row): Row => ({ ...row, tokens: Math.round(row.tokens) });
  const table = (rows: Map<string, Row>): Record<string, Row> =>
    Object.fromEntries(
      [...rows].toSorted((a, b) => b[1].tokens - a[1].tokens).map(([key, row]) => [key, rounded(row)]),
    );
  return {
    note: 'Estimate: result size divided by 4. Images are only counted. Commands and the model’s own text are not included.',
    sentToAgent: rounded(total),
    bySession: table(groups.session),
    byTool: table(groups.tool),
    keptFromAgent: table(groups.flow),
  };
}

export function readUsage(
  options: { session?: string; days?: number; dir?: string; now?: number } = {},
): JournalEntry[] {
  const dir = options.dir ?? getRunsDir();
  if (!fs.existsSync(dir)) return [];
  const since = options.days === undefined ? 0 : (options.now ?? Date.now()) - options.days * 86_400_000;
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) => readRun(path.join(dir, name)))
    .filter(
      (entry) =>
        Date.parse(entry.ts) >= since &&
        (options.session === undefined ||
          entry.sessionName === options.session ||
          entry.sessionId === options.session),
    );
}
