/**
 * Short notes about a site, kept between sessions in `~/.tabpilot/sites/`.
 *
 * An agent may have written a note because a page told it to, so notes are
 * always handed back marked as untrusted.
 */

import fs from 'node:fs';
import path from 'node:path';

import { redactText, wrapUntrustedContent } from '@tabpilot/protocol';

import { ensurePrivateDir, getTabPilotHome } from './paths.js';

const MAX_NOTE = 500;
const MAX_SITE_BYTES = 4_000;

const sitesDir = (): string => path.join(getTabPilotHome(), 'sites');

/** `https://www.Example.com/x` and `example.com` are the same site. */
export function siteKey(site: string): string {
  let host: string;
  try {
    const url = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`);
    host = url.host.toLowerCase().replace(/^www\./, '');
  } catch {
    throw new Error(`"${site}" is not a site`);
  }
  if (!/^[a-z0-9.-]+(?::\d+)?$/.test(host) || host.startsWith('.')) throw new Error(`"${site}" is not a site`);
  return host;
}
const noteFile = (site: string): string =>
  path.join(sitesDir(), `${siteKey(site).replace(':', '_')}.md`);

function readLines(site: string): string[] {
  const file = noteFile(site);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

export function countNotes(site: string): number {
  try {
    return readLines(site).length;
  } catch {
    return 0; // Not a web address, such as about:blank.
  }
}

export function addNote(site: string, text: string, now = new Date()): number {
  const note = text.replace(/\s+/g, ' ').trim();
  if (note === '' || note.length > MAX_NOTE) throw new Error(`a note needs 1 to ${MAX_NOTE} characters`);
  if (redactText(note) !== note)
    throw new Error('the note looks like it holds a password or key; leave that out');
  const lines = [...readLines(site), `- ${now.toISOString().slice(0, 10)}: ${note}`];
  const content = `${lines.join('\n')}\n`;
  if (Buffer.byteLength(content) > MAX_SITE_BYTES)
    throw new Error(`notes for ${siteKey(site)} are full; remove one first`);
  ensurePrivateDir(sitesDir());
  fs.writeFileSync(noteFile(site), content, { mode: 0o600 });
  return lines.length;
}

export function showNotes(site: string): { site: string; count: number; notes: string } {
  const lines = readLines(site);
  return {
    site: siteKey(site),
    count: lines.length,
    notes: wrapUntrustedContent(lines.map((line, i) => `${i + 1} ${line}`).join('\n')),
  };
}

/** Remove one note by number, or all of them. */
export function removeNotes(site: string, index?: number): number {
  const lines = readLines(site);
  if (index !== undefined && lines[index - 1] === undefined)
    throw new Error(`${siteKey(site)} has ${lines.length} notes`);
  const rest = index === undefined ? [] : lines.toSpliced(index - 1, 1);
  if (rest.length === 0) fs.rmSync(noteFile(site), { force: true });
  else fs.writeFileSync(noteFile(site), `${rest.join('\n')}\n`, { mode: 0o600 });
  return rest.length;
}

export function listNotes(): { site: string; count: number }[] {
  if (!fs.existsSync(sitesDir())) return [];
  return fs
    .readdirSync(sitesDir())
    .filter((name) => name.endsWith('.md'))
    .toSorted()
    .map((name) => {
      const site = name.slice(0, -3).replace('_', ':');
      return { site, count: countNotes(site) };
    });
}
