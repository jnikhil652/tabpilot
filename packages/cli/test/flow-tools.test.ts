import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  executeSavedFlow,
  fixFlow,
  getFlowsDir,
  saveFlow,
  SavedFlowSchema,
  type FlowToolCall,
  type SavedFlow,
  type StepCheck,
} from '../src/flows.js';

const URL_ = 'https://shop.example/report';
const make = (steps: unknown[], extra: object = {}): SavedFlow =>
  SavedFlowSchema.parse({
    schemaVersion: 2, revision: 1, minTabPilotVersion: '0.3.0', name: 'report',
    description: 'Read the report', origin: 'https://shop.example', startUrl: URL_,
    inputs: { title: { type: 'string' } }, steps, postcondition: { kind: 'text', value: 'Report' },
    ...extra,
  });
const button = (name: string) => ({ role: 'button', name });
const fill = { action: 'fill', target: { role: 'textbox', name: 'Title' }, value: '{{inputs.title}}' };

type StepArgs = { action: string; name?: string; pattern?: string };
function browser(onStep: (args: StepArgs) => Awaited<ReturnType<FlowToolCall>>, extVersion = '0.5.0') {
  const steps: StepArgs[] = [];
  const call: FlowToolCall = async (tool, args) => {
    if (tool === 'list_browsers') return { ok: true, result: { browsers: [{ browserId: 'b', extVersion }] } };
    if (tool === 'tabs_context') return { ok: true, result: { tabs: [{ tabId: 7, url: URL_ }] } };
    if (tool !== 'flow_step') return { ok: true, result: {} };
    steps.push(args as StepArgs);
    return onStep(args as StepArgs);
  };
  return { call, steps };
}
const did = (action: string, rest: object = {}) => ({ ok: true, result: { performed: true, action, ...rest } });
const missing = { ok: false, error: { message: 'invalid arguments — flow target must match exactly once; found 0' } };

describe('flow outputs', () => {
  const read = { action: 'extract', output: 'total', pattern: 'Total: (.+)' };

  it('rejects extract steps that cannot produce one value', () => {
    for (const step of [
      { action: 'extract', output: 'a' },
      { ...read, target: button('x') },
      { ...read, pattern: 'Total' },
      { ...read, pattern: 'Total: (' },
      { ...read, as: 'table' },
    ])
      expect(() => make([step])).toThrow();
    expect(() => make([read, read])).toThrow('already used');
    expect(() => make([{ ...read, pattern: '(?:Total|Sum): (.+)|x' }])).not.toThrow();
  });

  it('returns named values, prefixes called flows, and marks them untrusted', async () => {
    const child = make([read], { name: 'child', inputs: {} });
    const parent = make([
      { action: 'run', flow: 'child' },
      { action: 'extract', output: 'orders', target: { role: 'table', name: 'Orders' }, as: 'table' },
    ]);
    const { call } = browser((a) => did('extract', { value: a.pattern ? '12' : [['A1', '10']] }));
    const flows = new Map([['child', child]]);
    const result = await executeSavedFlow(parent, { title: 'x' }, call, { browserId: 'b', flows });
    expect(result.outputs).toEqual({ 'child.total': '12', orders: [['A1', '10']] });
    expect(result.outputsUntrusted).toBe(true);
  });

  it('needs an extension that can read values, but only for flows that use them', async () => {
    const old = browser(() => did('click'), '0.4.1');
    await expect(
      executeSavedFlow(make([read]), {}, old.call, { browserId: 'b' }),
    ).rejects.toThrow('0.5.0 or later');
    await executeSavedFlow(make([{ action: 'click', target: button('Go') }]), {}, old.call, { browserId: 'b' });
    expect(old.steps).toHaveLength(1);
  });
});

describe('flow check and fix', () => {
  let home = '';
  const originalHome = process.env['TABPILOT_HOME'];
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-fix-'));
    process.env['TABPILOT_HOME'] = home;
  });
  afterEach(() => {
    if (originalHome === undefined) delete process.env['TABPILOT_HOME'];
    else process.env['TABPILOT_HOME'] = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('only ever looks, and says what it could not check', async () => {
    const flow = make([
      fill,
      { action: 'click', target: button('Save') },
      { action: 'click', target: button('Confirm') },
      { action: 'wait', condition: { kind: 'url', value: 'done' } },
      { action: 'click', target: button('Later') },
    ]);
    const { call, steps } = browser((a) => did('check', { count: a.name === 'Title' ? 1 : 0, suggestions: [button('Store')] }));
    let checks: StepCheck[] = [];
    await executeSavedFlow(flow, {}, call, { browserId: 'b', onCheck: (c) => void (checks = c) });
    expect(checks.map((c) => c.status)).toEqual(['found', 'missing', 'not checked', 'not checked', 'not checked']);
    expect(checks[1]!.suggestions).toEqual([button('Store')]);
    expect(new Set(steps.map((s) => s.action))).toEqual(new Set(['check']));
  });

  it('suggests a replacement without using it, and knows nothing was written', async () => {
    const { call, steps } = browser((a) => (a.action === 'check' ? did('check', { count: 0, suggestions: [button('Store')] }) : missing));
    const run = executeSavedFlow(make([{ action: 'click', target: button('Save') }]), {}, call, { browserId: 'b' });
    await expect(run).rejects.toMatchObject({ mayHaveWritten: false, failedStep: 1, suggestions: [button('Store')] });
    expect(steps.map((s) => `${s.action} ${s.name}`)).toEqual(['click Save', 'check Save']);
  });

  it('says what covered the button, and that nothing was clicked', async () => {
    const { call } = browser(() => ({
      ok: false,
      error: { message: 'invalid arguments — flow target is covered by dialog "Cookies"' },
    }));
    const run = executeSavedFlow(make([{ action: 'click', target: button('Save') }]), {}, call, { browserId: 'b' });
    await expect(run).rejects.toMatchObject({
      mayHaveWritten: false,
      message: 'exact click failed: flow target is covered by dialog "Cookies"',
    });
  });

  it('still reports an earlier write when a later target is missing', async () => {
    const { call } = browser((a) => (a.action === 'fill' ? did('fill') : missing));
    const run = executeSavedFlow(make([fill, { action: 'click', target: button('Save') }]), { title: 'x' }, call, { browserId: 'b' });
    await expect(run).rejects.toMatchObject({ mayHaveWritten: true, completedSteps: 1 });
  });

  it('changes one target on request and raises the revision', () => {
    const file = path.join(home, 'in.json');
    fs.writeFileSync(file, JSON.stringify(make([fill, { action: 'click', target: button('Save') }])));
    saveFlow(file);
    expect(fixFlow('report', 2, button('Store'))).toEqual({ from: button('Save'), revision: 2 });
    const saved = JSON.parse(fs.readFileSync(path.join(getFlowsDir(), 'report.json'), 'utf8')) as SavedFlow;
    expect(saved.steps[1]).toEqual({ action: 'click', target: button('Store') });
    expect(saved.steps[0]).toEqual(fill);
    expect(() => fixFlow('report', 9, button('x'))).toThrow('2 steps');
    expect(() => fixFlow('../x', 1, button('x'))).toThrow('flow name');
  });
});

describe('targets by place', () => {
  const edit = { action: 'click', target: { role: 'button', name: 'Edit', row: '{{inputs.title}}', nth: 1 } };

  it('needs a version that knows them, and a name or a number', () => {
    expect(() => make([edit], { minTabPilotVersion: '0.9.3' })).toThrow('need 0.9.4');
    const unnamed = { action: 'click', target: { role: 'button', name: '' } };
    expect(() => make([unnamed], { minTabPilotVersion: '0.9.4' })).toThrow('needs nth');
  });

  it('sends the row and number, and refuses an extension that would ignore them', async () => {
    const flow = make([edit], { minTabPilotVersion: '0.9.4' });
    const now = browser(() => did('click'), '0.9.4');
    await executeSavedFlow(flow, { title: 'SHEC7' }, now.call, { browserId: 'b' });
    expect(now.steps[0]).toMatchObject({ action: 'click', name: 'Edit', row: 'SHEC7', nth: 1 });
    const old = browser(() => did('click'), '0.9.2');
    await expect(executeSavedFlow(flow, { title: 'SHEC7' }, old.call, { browserId: 'b' })).rejects.toThrow('0.9.4 or later');
    expect(old.steps).toEqual([]);
  });
});
