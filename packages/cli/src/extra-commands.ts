/** Arguments of `tabpilot report`, `usage` and `notes`. */

import { addNote, listNotes, removeNotes, showNotes } from './notes.js';
import { createReport } from './report.js';
import { readUsage, summarizeUsage } from './usage.js';

type Result = Record<string, unknown>;

function options(args: readonly string[], known: readonly string[]): Map<string, string> {
  const found = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    if (!known.includes(args[i]!) || value === undefined) throw new Error(`invalid option ${args[i]}`);
    found.set(args[i]!, value);
  }
  return found;
}

export async function reportCommand(args: readonly string[]): Promise<Result> {
  const screenshot = !args.includes('--no-screenshot');
  const given = options(
    args.filter((arg) => arg !== '--no-screenshot'),
    ['--session', '--agent', '--tab-id', '--out'],
  );
  const session = given.get('--session');
  if (session === undefined)
    throw new Error('usage: tabpilot report --session <name> [--tab-id <id>] [--out <folder>] [--no-screenshot]');
  const tabId = given.has('--tab-id') ? Number(given.get('--tab-id')) : undefined;
  if (tabId !== undefined && !Number.isSafeInteger(tabId)) throw new Error('--tab-id must be a number');
  const agent = given.get('--agent');
  const out = given.get('--out');
  const report = await createReport({
    session,
    screenshot,
    ...(agent === undefined ? {} : { agent }),
    ...(tabId === undefined ? {} : { tabId }),
    ...(out === undefined ? {} : { out }),
  });
  return {
    ...report,
    next: 'Fill in what was expected and what happened. Check the text and the screenshot for private details before sharing.',
  };
}

export function usageCommand(args: readonly string[]): Result {
  const named = args[0] !== undefined && !args[0].startsWith('--');
  const given = options(named ? args.slice(1) : args, ['--days']);
  const days = given.has('--days') ? Number(given.get('--days')) : undefined;
  if (days !== undefined && !(days > 0)) throw new Error('--days must be a positive number');
  const entries = readUsage({
    ...(named ? { session: args[0]! } : {}),
    ...(days === undefined ? {} : { days }),
  });
  if (entries.length === 0) throw new Error('no recorded actions');
  return summarizeUsage(entries);
}

export function notesCommand(args: readonly string[]): Result {
  const [action, site, ...rest] = args;
  if (action === 'list' && site === undefined) return { sites: listNotes() };
  if (site !== undefined) {
    if (action === 'show' && rest.length === 0) return showNotes(site);
    if (action === 'add' && rest.length > 0) return { count: addNote(site, rest.join(' ')) };
    if (action === 'remove' && rest.length === 1) {
      const index = rest[0] === '--all' ? undefined : Number(rest[0]);
      if (index !== undefined && !(Number.isSafeInteger(index) && index > 0))
        throw new Error('name the note by its number, or use --all');
      return { count: removeNotes(site, index) };
    }
  }
  throw new Error('usage: tabpilot notes list | show <site> | add <site> <text> | remove <site> <number>|--all');
}
