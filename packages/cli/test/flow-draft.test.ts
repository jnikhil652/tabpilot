import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildDraft, finishDraft } from '../src/flow-draft.js';
import { Journal, JOURNAL_TTL_MS, readSessionRun, type JournalEntry } from '../src/journal.js';

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-runs-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const PAGE = 'https://app.example/notes';
const el = (role: string, name: string, extra: object = {}) => ({ role, name, unique: true, ...extra });
function act(tool: string, args: Record<string, unknown>, rest: Partial<JournalEntry> = {}): JournalEntry {
  return {
    ts: '', surface: 'browser', sessionId: 's_1', agent: 'codex', tool, args, ok: true,
    url: PAGE, durationMs: 1, resultBytes: 1, ...rest,
  };
}
const open = act('navigate', { url: PAGE }, { url: undefined });
const meta = { name: 'add-note', description: 'Add a note' };

describe('action journal', () => {
  it('never stores typed values, and reads back the newest run by session name', () => {
    const journal = new Journal({ dir });
    const base = { sessionName: 'notes', agent: 'codex', ok: true, durationMs: 1, resultBytes: 2 };
    journal.log({ ...base, sessionId: 's_old', tool: 'click', args: {} });
    fs.utimesSync(path.join(dir, 's_old.jsonl'), 1, 1);
    journal.log({ ...base, sessionId: 's_new', tool: 'type', args: { text: 'hunter2' } });
    journal.log({ ...base, sessionId: 's_new', tool: 'form_input', args: { value: 'hunter2' } });
    journal.log({
      ...base, sessionId: 's_new', tool: 'click', args: {}, url: `${PAGE}?token=hunter2`,
      target: el('link', 'Next', { href: `${PAGE}?code=hunter2` }),
    });
    const raw = fs.readFileSync(path.join(dir, 's_new.jsonl'), 'utf8');
    expect(raw).not.toContain('hunter2');
    expect(fs.statSync(path.join(dir, 's_new.jsonl')).mode & 0o777).toBe(0o600);
    expect(readSessionRun('notes', dir).map((e) => e.tool)).toEqual(['type', 'form_input', 'click']);
    expect(readSessionRun('s_old', dir)).toHaveLength(1);
    expect(readSessionRun('missing', dir)).toEqual([]);
  });

  it('refuses unsafe file names, skips broken lines, and expires old runs', () => {
    const journal = new Journal({ dir, now: () => Date.now() + JOURNAL_TTL_MS + 1000 });
    const entry = { agent: 'a', tool: 'click', args: {}, ok: true, durationMs: 1, resultBytes: 1 };
    journal.log({ ...entry, sessionId: '../escape' });
    expect(fs.existsSync(path.join(dir, '..', 'escape.jsonl'))).toBe(false);
    journal.log({ ...entry, sessionId: 's_1' });
    fs.appendFileSync(path.join(dir, 's_1.jsonl'), '{"half');
    expect(readSessionRun('s_1', dir)).toHaveLength(1);
    journal.prune();
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('flow drafts', () => {
  it('turns a session into a portable flow with named inputs', () => {
    const draft = buildDraft(
      [
        open,
        act('read_page', {}),
        act('click', { ref: 'ref_9' }, { ok: false }),
        act('form_input', { value: '[redacted]' }, { target: el('textbox', 'Note title') }),
        act('type', { text: '[redacted]' }, { target: el('textbox', 'Note title') }),
        act('click', {}, { target: el('button', 'Save') }),
        act('click', {}, { target: el('link', 'Open', { unique: false, href: `${PAGE}/7` }) }),
        act('wait_for', {}, { url: `${PAGE}/7` }),
      ],
      meta,
    );
    expect(draft.problems).toEqual([]);
    expect(draft.flow['steps']).toEqual([
      { action: 'fill', target: { role: 'textbox', name: 'Note title' }, value: '{{inputs.noteTitle}}' },
      { action: 'click', target: { role: 'button', name: 'Save' } },
      { action: 'navigate', url: `${PAGE}/7` },
    ]);
    expect(() => finishDraft(draft, undefined)).toThrow('--check-text');
    expect(finishDraft(draft, { kind: 'text', value: 'Saved' }).browserId).toBeUndefined();
    const url = finishDraft(draft, 'suggested').postcondition.value;
    expect(new RegExp(url).test(`${PAGE}/7`)).toBe(true);
    expect(new RegExp(url).test(`https://app.example/login?next=${PAGE}/7`)).toBe(false);
  });

  it('suggests a URL check only when the last action led to that page', () => {
    const save = act('click', {}, { target: el('button', 'Save') });
    const check = (...after: JournalEntry[]) => buildDraft([open, save, ...after], meta).suggestedCheck;
    expect(check()).toBeUndefined();
    expect(check(act('read_page', {}))).toBeUndefined();
    expect(check(act('read_page', {}, { url: `${PAGE}/7` }))?.value).toContain('/notes/');
    expect(check(act('recording_end', {}, { url: `${PAGE}/done` }))?.value).toContain('/notes/done');
  });

  it('waits for the new page after a click that opened one, ignoring ids', () => {
    const draft = buildDraft(
      [
        open,
        act('click', {}, { target: el('button', 'Continue') }),
        act('click', {}, { url: `${PAGE}/7/edit?tab=1`, target: el('button', 'Continue') }),
        act('click', {}, { url: `${PAGE}/7/edit`, target: el('button', 'Done') }),
      ],
      meta,
    );
    const steps = draft.flow['steps'] as { action: string; condition?: { value: string } }[];
    expect(steps.map((step) => step.action)).toEqual(['click', 'wait', 'click', 'click']);
    const pattern = new RegExp(steps[1]!.condition!.value);
    expect(pattern.test(`${PAGE}/812/edit`)).toBe(true);
    expect(pattern.test(PAGE)).toBe(false);
  });

  it('blocks saving when a step cannot be repeated', () => {
    const cases: [JournalEntry, string][] = [
      [act('click', { x: 1, y: 2 }), 'no element was recorded'],
      [act('click', {}, { target: el('button', 'Edit', { unique: false }) }), 'not the only match'],
      [act('click', {}, { target: el('button', '') }), 'not the only match'],
      [act('key', { key: 'Enter' }), 'cannot be saved'],
      [act('navigate', { direction: 'back' }), 'cannot be saved'],
      [act('navigate', { url: 'https://other.example/' }), 'must stay on'],
      [act('click', {}, { url: 'https://other.example/', target: el('button', 'A') }), 'must stay on'],
      [act('navigate', { url: `${PAGE}?token=redacted` }), 'held a secret'],
      [act('type', { submit: true }, { target: el('textbox', 'Q') }), 'click the submit button'],
    ];
    for (const [entry, message] of cases) {
      const draft = buildDraft([open, act('click', {}, { target: el('button', 'Ok') }), entry], meta);
      expect(draft.problems.join()).toContain(message);
      expect(() => finishDraft(draft, { kind: 'text', value: 'Saved' })).toThrow('still has problems');
    }
    expect(buildDraft([], meta).problems).toHaveLength(1);
    expect(buildDraft([open], meta).problems.join()).toContain('nothing to repeat');
  });

  it('saves repeated and unnamed controls by place, with a note', () => {
    const file = 'https://files.example/a.pdf?sig=redacted';
    const draft = buildDraft(
      [
        open,
        act('click', {}, { target: el('checkbox', '', { unique: false, nth: 3 }) }),
        act('form_input', {}, { target: el('textbox', 'Weight', { unique: false, nth: 1 }) }),
        act('form_input', {}, { target: el('textbox', 'Weight', { unique: false, nth: 2 }) }),
        act('click', {}, { target: el('link', 'download', { unique: false, nth: 1, href: file }) }),
      ],
      meta,
    );
    expect(draft.problems).toEqual([]);
    expect(draft.notes).toHaveLength(4);
    expect(draft.flow['steps']).toEqual([
      { action: 'click', target: { role: 'checkbox', name: '', nth: 3 } },
      { action: 'fill', target: { role: 'textbox', name: 'Weight', nth: 1 }, value: '{{inputs.weight}}' },
      { action: 'fill', target: { role: 'textbox', name: 'Weight', nth: 2 }, value: '{{inputs.weight2}}' },
      { action: 'click', target: { role: 'link', name: 'download', nth: 1 } },
    ]);
    expect(finishDraft(draft, { kind: 'text', value: 'Done' }).steps).toHaveLength(4);
  });

  it('gives different fields with the same words different inputs', () => {
    const draft = buildDraft(
      [
        open,
        act('form_input', {}, { target: el('textbox', 'Name') }),
        act('form_input', {}, { target: el('combobox', 'Name:') }),
        act('form_input', {}, { target: el('textbox', 'नाम') }),
      ],
      meta,
    );
    expect(Object.keys(draft.flow['inputs'] as object)).toEqual(['name', 'name2', 'value']);
  });
});
