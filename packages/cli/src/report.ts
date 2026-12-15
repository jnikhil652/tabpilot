/** `tabpilot report`: what went wrong on a page, as a folder to attach to a bug. */

import fs from 'node:fs';
import path from 'node:path';

import { redactText, redactUrl, stripUntrustedMarkers } from '@tabpilot/protocol';

import { DaemonClient } from './client.js';
import { readSessionRun } from './journal.js';
import { describeEntry } from './replay.js';
import { CLI_VERSION } from './version.js';

const MAX_LINES = 50;

interface ReportInput {
  title: string;
  url: string;
  when: Date;
  steps: string[];
  console: Record<string, unknown>[];
  network: Record<string, unknown>[];
  screenshot: boolean;
}

const list = (value: unknown, key: string): Record<string, unknown>[] => {
  const entries = (value as Record<string, unknown> | null | undefined)?.[key];
  return Array.isArray(entries) ? (entries as Record<string, unknown>[]) : [];
};
/** One safe line: secrets out, and nothing that could break out of the block. */
const line = (value: unknown, max = 600): string =>
  redactText(stripUntrustedMarkers(String(value ?? '')))
    .replace(/\s+/g, ' ')
    .replaceAll('`', "'")
    .trim()
    .slice(0, max);
const block = (lines: string[], none: string): string =>
  lines.length === 0 ? none : `\`\`\`text\n${lines.join('\n')}\n\`\`\``;

export function renderReport(input: ReportInput): string {
  const problems = input.console.filter((m) => /error|warn|assert|exception/i.test(String(m['level'])));
  const failed = input.network.filter((r) => {
    const status = Number(r['status']);
    return status === 0 || status >= 400;
  });
  const request = (r: Record<string, unknown>): string =>
    `${line(r['method'], 10)} ${Number(r['status']) === 0 ? 'failed' : String(Number(r['status']))} ${line(redactUrl(stripUntrustedMarkers(String(r['url'] ?? '')).trim()), 300)}`;
  return `# Bug report: ${line(input.title, 160).replace(/[<>[\]]/g, '') || 'untitled page'}

**What I expected:**

**What happened:**

- Page: \`${line(redactUrl(input.url), 400)}\`
- Time: ${input.when.toISOString()}
- TabPilot ${CLI_VERSION}
${input.screenshot ? '\n![Screenshot](screenshot.jpg)\n' : ''}
## Steps

${input.steps.length === 0 ? 'None recorded in this session.' : input.steps.map((s, i) => `${i + 1}. ${line(s, 300).replace(/[<>[\]]/g, '')}`).join('\n')}

## Console errors and warnings

${block(problems.slice(-MAX_LINES).map((m) => `[${line(m['level'], 12)}] ${line(m['text'])}`), 'None recorded.')}

## Failed requests

${block(failed.slice(-MAX_LINES).map(request), 'None recorded.')}

Messages and requests are recorded from the moment TabPilot first used the tab.
`;
}

export async function createReport(options: {
  session: string;
  agent?: string;
  tabId?: number;
  out?: string;
  screenshot?: boolean;
  client?: DaemonClient;
}): Promise<{ folder: string; files: string[] }> {
  const client =
    options.client ??
    new DaemonClient({
      agentName: options.agent ?? 'tabpilot-cli',
      sessionName: options.session,
      via: 'report',
    });
  try {
    if (options.client === undefined) await client.connect();
    const ask = async (tool: Parameters<DaemonClient['callTool']>[0], args: Record<string, unknown>, key: string): Promise<Record<string, unknown>> => {
      const answer = await client.callTool(tool, args);
      if (!answer.ok) throw new Error(`${tool}: ${answer.error?.message ?? 'failed'}`);
      const result = (answer.result ?? {}) as Record<string, unknown>;
      if (key in result || typeof result['handle'] !== 'string') return result;
      // Too large for one answer, so the daemon kept it.
      const stored = await client.callTool('fetch_handle', { handle: result['handle'] });
      return (stored.result ?? {}) as Record<string, unknown>;
    };
    const tabs = list(await ask('tabs_context', {}, 'tabs'), 'tabs');
    const tab =
      options.tabId === undefined
        ? tabs.length === 1
          ? tabs[0]
          : undefined
        : tabs.find((t) => t['tabId'] === options.tabId);
    if (tab === undefined)
      throw new Error(
        options.tabId === undefined
          ? `session "${options.session}" has ${tabs.length} tabs; pass --tab-id`
          : `tab ${options.tabId} is not in session "${options.session}"`,
      );
    const tabId = tab['tabId'] as number;
    const steps = readSessionRun(options.session)
      .filter((entry) => entry.via !== 'report' && !['tabs_context', 'list_browsers', 'select_browser', 'find'].includes(entry.tool))
      .slice(-MAX_LINES)
      .map((entry) => `${describeEntry(entry)}${entry.ok ? '' : ` (failed: ${entry.error ?? 'error'})`}`);
    const messages = list(await ask('console', { tabId, limit: 200 }, 'messages'), 'messages');
    const requests = list(await ask('network', { tabId, limit: 500 }, 'requests'), 'requests');

    let image: Buffer | undefined;
    if (options.screenshot !== false) {
      const data = (await ask('screenshot', { tabId }, 'dataBase64'))['dataBase64'];
      if (typeof data === 'string') image = Buffer.from(data, 'base64');
    }
    const when = new Date();
    const folder = path.resolve(
      options.out ?? `tabpilot-report-${when.toISOString().slice(0, 19).replace(/[:T]/g, '-')}`,
    );
    fs.mkdirSync(folder, { mode: 0o700 }); // Never mixes with an older report.
    const files = ['report.md'];
    if (image !== undefined) {
      files.push('screenshot.jpg');
      fs.writeFileSync(path.join(folder, 'screenshot.jpg'), image, { mode: 0o600 });
    }
    fs.writeFileSync(
      path.join(folder, 'report.md'),
      renderReport({
        title: String(tab['title'] ?? ''),
        url: String(tab['url'] ?? ''),
        when,
        steps,
        console: messages,
        network: requests,
        screenshot: image !== undefined,
      }),
      { mode: 0o600 },
    );
    return { folder, files };
  } finally {
    if (options.client === undefined) client.close();
  }
}
