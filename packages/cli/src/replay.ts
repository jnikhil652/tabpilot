/** `tabpilot replay`: one session as a local page the user can look through. */

import fs from 'node:fs';
import path from 'node:path';

import type { JournalEntry } from './journal.js';

const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

/** One action in words. */
export function describeEntry(entry: JournalEntry): string {
  const { tool, args, target } = entry;
  const on = target === undefined ? '' : `${target.role || 'element'} “${target.name}”`;
  if (tool === 'navigate') return `Open ${String(args['url'] ?? args['direction'] ?? 'page')}`;
  if (tool === 'click') return `Click ${on || `at ${String(args['x'])}, ${String(args['y'])}`}`;
  if (tool === 'type' || tool === 'form_input') return `Fill in ${on || 'the focused field'}`;
  if (tool === 'tabs_create') return 'Open a new tab';
  if (tool === 'find') return `Look for “${String(args['query'] ?? '')}”`;
  if (tool === 'read_page' || tool === 'get_page_text') return 'Read the page';
  if (tool === 'key') return `Press ${String(args['key'] ?? 'Enter')}`;
  if (tool === 'handoff') return `Hand over to you: ${String(args['reason'])}`;
  if (tool === 'flow_step')
    return `Flow: ${String(args['action'])} ${String(args['role'] ?? '')} “${String(args['name'] ?? args['pattern'] ?? '')}”`;
  return `${tool.replaceAll('_', ' ')}${on === '' ? '' : ` ${on}`}`;
}

/** Page text ends up in here, so everything is escaped and scripts cannot run. */
export function renderReplay(entries: readonly JournalEntry[], runsDir: string): string {
  const first = entries[0]!;
  const name = first.sessionName ?? first.sessionId;
  const failed = entries.filter((e) => !e.ok).length;
  const start = Date.parse(first.ts);
  const steps = entries
    .map((entry, index) => {
      const after = Math.max(0, Math.round((Date.parse(entry.ts) - start) / 1000));
      const time = `${Math.floor(after / 60)}:${String(after % 60).padStart(2, '0')}`;
      const file = entry.shot === undefined ? undefined : shotPath(runsDir, entry);
      const image =
        file !== undefined && fs.existsSync(file)
          ? `<img alt="Page at step ${index + 1}" src="data:image/jpeg;base64,${fs.readFileSync(file).toString('base64')}">`
          : '';
      return `<li${entry.ok ? '' : ' class="failed"'}><div class="row"><span class="time">${time}</span><div><p>${escapeHtml(describeEntry(entry))}${entry.ok ? '' : ` <strong>Failed: ${escapeHtml(entry.error ?? 'error')}</strong>`}</p>${entry.url === undefined || entry.url === entries[index - 1]?.url ? '' : `<p class="url">${escapeHtml(entry.url)}</p>`}</div></div>${image}</li>`;
    })
    .join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${escapeHtml(name)} · TabPilot replay</title>
<style>
:root{color-scheme:light dark}
body{font:15px/1.5 system-ui,sans-serif;max-width:860px;margin:0 auto;padding:32px 16px}
h1{font-size:24px;margin:0 0 4px}p{margin:0;overflow-wrap:anywhere}
.meta,.url,.time{opacity:.7;font-size:13px}
ol{list-style:none;padding:0;margin:24px 0}
li{padding:14px 0;border-top:1px solid color-mix(in srgb,currentColor 18%,transparent)}
.row{display:flex;gap:16px}.time{min-width:40px;font-variant-numeric:tabular-nums;line-height:1.75}
.failed strong{color:#c62828}@media (prefers-color-scheme:dark){.failed strong{color:#ff8a80}}
img{display:block;max-width:100%;margin:12px 0 0;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:8px}
</style></head><body>
<h1>${escapeHtml(name)}</h1>
<p class="meta">${escapeHtml(first.agent)} · ${escapeHtml(new Date(start).toLocaleString())} · ${entries.length} actions${failed === 0 ? '' : ` · ${failed} failed`}</p>
<ol>
${steps}
</ol>
</body></html>
`;
}

function shotPath(runsDir: string, entry: JournalEntry): string {
  return path.join(runsDir, entry.sessionId, path.basename(entry.shot!));
}

/** Remove a session's journal and screenshots. */
export function deleteRun(sessionId: string, runsDir: string): void {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(sessionId)) throw new Error('invalid session id');
  fs.rmSync(path.join(runsDir, `${sessionId}.jsonl`), { force: true });
  fs.rmSync(path.join(runsDir, `${sessionId}.html`), { force: true });
  fs.rmSync(path.join(runsDir, sessionId), { recursive: true, force: true });
}
