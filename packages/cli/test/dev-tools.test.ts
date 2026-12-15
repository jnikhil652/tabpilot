import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactText } from '@tabpilot/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { diffLines } from '../../extension/src/background/page-diff';
import { SavedFlowSchema } from '../src/flows.js';
import type { JournalEntry } from '../src/journal.js';
import { addNote, countNotes, listNotes, removeNotes, showNotes, siteKey } from '../src/notes.js';
import { exportPlaywright } from '../src/playwright-export.js';
import { renderReport } from '../src/report.js';
import { summarizeUsage } from '../src/usage.js';

let dir = '';
const previous = process.env['TABPILOT_HOME'];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-dev-'));
  process.env['TABPILOT_HOME'] = dir;
});
afterEach(() => {
  if (previous === undefined) delete process.env['TABPILOT_HOME'];
  else process.env['TABPILOT_HOME'] = previous;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('page diff', () => {
  it('shows changed lines after the line they follow', () => {
    expect(diffLines('a\nb\nc\nd', 'a\nb\nX\nd')).toBe('  b\n- c\n+ X');
    expect(diffLines('a\nb', 'a\nb')).toBe('');
    expect(diffLines('a', 'new\na')).toBe('+ new');
    expect(diffLines('a\nb\nc', 'a\nc')).toBe('  a\n- b');
  });
  it('rebuilds the new page from the old one for random edits', () => {
    let seed = 7;
    const random = (n: number): number => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let round = 0; round < 200; round += 1) {
      const before = Array.from({ length: random(12) + 1 }, () => `l${random(5)}`);
      const after = before.flatMap((l) => (random(4) === 0 ? [] : random(4) === 0 ? [l, `n${random(5)}`] : [l]));
      const diff = (diffLines(before.join('\n'), after.join('\n')) ?? '').split('\n');
      const count = (lines: string[]): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const l of lines) out[l] = (out[l] ?? 0) + 1;
        return out;
      };
      const expected = count(after.length === 0 ? [''] : after);
      const got = count(before);
      for (const l of diff) {
        if (l.startsWith('- ')) got[l.slice(2)]! -= 1;
        if (l.startsWith('+ ')) got[l.slice(2)] = (got[l.slice(2)] ?? 0) + 1;
      }
      expect(Object.fromEntries(Object.entries(got).filter(([, n]) => n !== 0))).toEqual(expected);
    }
  });
});

describe('secrets in text', () => {
  it.each([
    'Authorization: Bearer abc123def456',
    '{"access_token":"s3cretvalue"}',
    'password=s3cretvalue&x=1',
    'fetch https://u:s3cretvalue@a.example/?api_key=s3cretvalue failed',
    'Set-Cookie: sid=s3cretvalue; Path=/',
    'jwt eyJhbGciOi.eyJzdWIiOi.c2VjcmV0',
    'key ghp_abcdefghij0123456789',
    `opaque ${'a1'.repeat(24)}`,
  ])('hides %s', (text) => {
    expect(redactText(text)).not.toMatch(/s3cretvalue|abc123def456|eyJ|ghp_|a1a1a1/);
  });
  it('keeps ordinary messages', () => {
    for (const text of ['TypeError: x is undefined at app.js:10:5', 'GET https://a.example/items?page=2 404'])
      expect(redactText(text)).toBe(text);
  });
});

describe('bug report', () => {
  it('keeps failures, drops secrets, and cannot be broken out of', () => {
    const report = renderReport({
      title: 'Shop ![x](http://evil.example)',
      url: 'https://a.example/cart?token=s3cretvalue',
      when: new Date(0),
      steps: ['Click button “Pay”'],
      console: [
        { level: 'error', text: 'boom ```\n# Injected token=s3cretvalue' },
        { level: 'log', text: 'noise' },
      ],
      network: [
        { method: 'GET', url: 'https://a.example/ok', status: 200 },
        { method: 'POST', url: 'https://a.example/pay?sig=s3cretvalue', status: 500 },
      ],
      screenshot: false,
    });
    expect(report).not.toContain('s3cretvalue');
    expect(report).not.toContain('noise');
    expect(report).not.toContain('/ok');
    expect(report).not.toMatch(/^# Injected/m);
    expect(report).not.toContain('](http');
    expect(report).toContain('POST 500 https://a.example/pay');
    expect(report).not.toContain('screenshot.jpg');
  });
});

describe('usage', () => {
  it('keeps flow traffic and images apart from tokens', () => {
    const entry = (over: Partial<JournalEntry>): JournalEntry => ({
      ts: new Date(0).toISOString(), surface: 'browser', sessionId: 's_1', sessionName: 'a', agent: 'x',
      tool: 'read_page', args: {}, ok: true, durationMs: 1, resultBytes: 400, ...over,
    });
    expect(
      summarizeUsage([entry({}), entry({ tool: 'screenshot', image: true, resultBytes: 90_000 }), entry({ via: 'flow login', resultBytes: 4_000 })]),
    ).toMatchObject({
      sentToAgent: { calls: 2, tokens: 100, images: 1 },
      byTool: { read_page: { tokens: 100 }, screenshot: { tokens: 0, images: 1 } },
      keptFromAgent: { 'flow login': { calls: 1, tokens: 1000 } },
    });
  });
});

describe('site notes', () => {
  it('stores short notes per site and always marks them untrusted', () => {
    expect(siteKey('https://www.Example.com/a?b')).toBe('example.com');
    expect(siteKey('localhost:3000')).toBe('localhost:3000');
    expect(() => siteKey('../../etc')).toThrow('not a site');
    addNote('example.com', 'Save is\nunder   the menu', new Date('2026-12-15T00:00:00Z'));
    addNote('www.example.com', 'second');
    expect(countNotes('https://example.com/x')).toBe(2);
    expect(countNotes('about:blank')).toBe(0);
    expect(showNotes('example.com').notes).toMatch(/^<untrusted-page-content>\n1 - 2026-12-15: Save is under the menu/);
    expect(() => addNote('example.com', 'the password=hunter2')).toThrow('password or key');
    expect(() => addNote('example.com', 'x'.repeat(501))).toThrow('500');
    addNote('localhost:3000', 'dev');
    expect(listNotes()).toEqual([{ site: 'example.com', count: 2 }, { site: 'localhost:3000', count: 1 }]);
    expect(removeNotes('example.com', 1)).toBe(1);
    expect(removeNotes('example.com')).toBe(0);
    expect(countNotes('example.com')).toBe(0);
  });
});

describe('Playwright export', () => {
  const base = {
    schemaVersion: 2, revision: 1, minTabPilotVersion: '0.5.0', origin: 'https://a.example',
    startUrl: 'https://a.example/login', postcondition: { kind: 'text', value: 'Done' },
  };
  const login = SavedFlowSchema.parse({
    ...base, name: 'login', description: 'Log in', inputs: { userName: { type: 'string' } },
    skipIf: { condition: { kind: 'url', value: '/home$' } },
    steps: [{ action: 'fill', target: { role: 'textbox', name: "User's name" }, value: '{{inputs.userName}}' }],
  });
  it('inlines called flows, maps inputs, and escapes names', () => {
    const main = SavedFlowSchema.parse({
      ...base, name: 'main', description: "It's a test", inputs: { email: { type: 'string' } },
      steps: [
        { action: 'run', flow: 'login', inputs: { userName: '{{inputs.email}}' } },
        { action: 'click', target: { role: 'button', name: 'Go' } },
        { action: 'extract', output: 'total', pattern: 'Total: (\\d+)' },
      ],
    });
    const code = exportPlaywright(main, new Map([['main', main], ['login', login]]));
    expect(code).toContain("email: env('FLOW_EMAIL')");
    expect(code).toContain("field(page, 'User\\'s name').fill(inputs.email)");
    expect(code).toContain("test('It\\'s a test'");
    expect(code).toContain("new RegExp('Total: (\\\\d+)')");
    expect(code).toContain('if (!(await holds(expect(page).toHaveURL');
  });
});
