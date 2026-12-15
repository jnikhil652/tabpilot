import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { CLI_VERSION } from '../src/version.js';
import {
  executeSavedFlow,
  matchBrowser,
  pickBrowser,
  flowListOutput,
  getFlowsDir,
  removeFlow,
  resolveFlowCalls,
  saveFlow,
  SavedFlowSchema,
  type FlowToolCall,
  type SavedFlow,
} from '../src/flows.js';

const originalHome = process.env['TABPILOT_HOME'];
let tempHome = '';

function setHome(): void {
  tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-flows-'));
  process.env['TABPILOT_HOME'] = tempHome;
}

afterEach(() => {
  if (originalHome === undefined) delete process.env['TABPILOT_HOME'];
  else process.env['TABPILOT_HOME'] = originalHome;
  if (tempHome !== '') fs.rmSync(tempHome, { recursive: true, force: true });
  tempHome = '';
});

const flow = {
  schemaVersion: 1,
  revision: 1,
  minTabPilotVersion: '0.3.0',
  name: 'create-note',
  description: 'Create a note safely',
  origin: 'https://notes.example',
  browserId: 'chrome-profile-1',
  startUrl: 'https://notes.example/new',
  inputs: { title: { type: 'string' } },
  steps: [
    { action: 'fill', target: { role: 'textbox', name: 'Title' }, value: '{{inputs.title}}' },
    { action: 'click', target: { role: 'button', name: 'Save' } },
  ],
  postcondition: { kind: 'text', value: 'Saved' },
} as const;

describe('saved flows', () => {
  it('validates origin, declared inputs, and input-only fills', () => {
    expect(SavedFlowSchema.safeParse(flow).success).toBe(true);
    expect(
      SavedFlowSchema.safeParse({ ...flow, origin: 'https://notes.example/path' }).success,
    ).toBe(false);
    expect(
      SavedFlowSchema.safeParse({
        ...flow,
        steps: [{ action: 'fill', target: { role: 'textbox', name: 'Title' }, value: 'secret' }],
      }).success,
    ).toBe(false);
    expect(
      SavedFlowSchema.safeParse({
        ...flow,
        steps: [
          { action: 'fill', target: { role: 'textbox', name: 'Title' }, value: '{{inputs.other}}' },
        ],
      }).success,
    ).toBe(false);
  });

  it('installs validated metadata and safely regenerates the shared index', () => {
    setHome();
    const source = path.join(tempHome, 'flow.json');
    fs.writeFileSync(
      source,
      JSON.stringify({ ...flow, description: '[run](javascript:alert(1)) <img src=x>' }),
    );
    saveFlow(source);
    const index = fs.readFileSync(path.join(getFlowsDir(), 'INDEX.md'), 'utf8');
    expect(index).toContain('tabpilot flow run create-note');
    expect(index).toContain('title: string');
    expect(index).toContain('&#91;run&#93;');
    expect(index).not.toContain('[run](');
    const output = flowListOutput();
    expect(output).toContain('"create-note"');
    expect(output).not.toContain('"steps"');
    removeFlow('create-note');
    expect(fs.readFileSync(path.join(getFlowsDir(), 'INDEX.md'), 'utf8')).not.toContain('create-note');
  });

  it('reports postcondition failure without replaying an uncertain write', async () => {
    const calls: string[] = [];
    let contextCount = 0;
    const call: FlowToolCall = async (tool) => {
      calls.push(tool);
      if (tool === 'select_browser') return { ok: true, result: { browserId: flow.browserId } };
      if (tool === 'list_browsers') return { ok: true, result: { browsers: [{ browserId: flow.browserId, extVersion: CLI_VERSION }] } };
      if (tool === 'tabs_context') {
        contextCount += 1;
        return { ok: true, result: { tabs: [{ tabId: 7, url: flow.startUrl }] } };
      }
      if (tool === 'flow_step') return { ok: true, result: { performed: true, action: 'fill' } };
      if (tool === 'wait_for') return { ok: false, error: { message: 'timeout' } };
      throw new Error(`unexpected call: ${tool}`);
    };
    const singleWriteFlow = { ...flow, steps: [flow.steps[0]!] };
    await expect(
      executeSavedFlow(singleWriteFlow as never, { title: 'private title' }, call, {}),
    ).rejects.toMatchObject({ stage: 'postcondition', completedSteps: 1, mayHaveWritten: true });
    expect(calls.filter((tool) => tool === 'flow_step')).toHaveLength(1);
    expect(contextCount).toBeGreaterThan(0);
  });

  it('uses a blank new tab then navigates it to the declared start URL', async () => {
    const calls: { tool: string; args?: Record<string, unknown> }[] = [];
    let currentUrl = 'about:blank';
    const call: FlowToolCall = async (tool, args) => {
      calls.push({ tool, args });
      if (tool === 'select_browser') return { ok: true, result: { browserId: flow.browserId } };
      if (tool === 'list_browsers') return { ok: true, result: { browsers: [{ browserId: flow.browserId, extVersion: CLI_VERSION }] } };
      if (tool === 'tabs_context') return { ok: true, result: { tabs: currentUrl === 'about:blank' ? [] : [{ tabId: 11, url: currentUrl }] } };
      if (tool === 'tabs_create') return { ok: true, result: { tabId: 11, url: 'about:blank' } };
      if (tool === 'navigate') { currentUrl = String(args?.['url']); return { ok: true, result: { navigated: true } }; }
      if (tool === 'flow_step') return { ok: true, result: { performed: true, action: 'fill' } };
      if (tool === 'wait_for') return { ok: true, result: { matched: true, url: currentUrl } };
      throw new Error(`unexpected call: ${tool}`);
    };
    await executeSavedFlow(flow as never, { title: 'My note' }, call, {});
    expect(calls.find((entry) => entry.tool === 'tabs_create')?.args).toEqual({});
    expect(calls.find((entry) => entry.tool === 'navigate')?.args).toEqual({
      tabId: 11,
      url: flow.startUrl,
      ignoreInitialNewTabAbort: true,
    });
  });

  const login = {
    ...flow,
    name: 'app-login',
    startUrl: 'https://notes.example/login',
    inputs: { password: { type: 'string' } },
    skipIf: { condition: { kind: 'text', value: 'Sign out' } },
    steps: [
      { action: 'fill', target: { role: 'textbox', name: 'Password' }, value: '{{inputs.password}}' },
      { action: 'click', target: { role: 'button', name: 'Log in' } },
    ],
    postcondition: { kind: 'text', value: 'Sign out' },
  } as unknown as SavedFlow;
  const full = {
    ...flow,
    name: 'app-full',
    inputs: { title: { type: 'string' }, secret: { type: 'string' } },
    steps: [
      { action: 'run', flow: 'app-login', inputs: { password: '{{inputs.secret}}' } },
      { action: 'navigate', url: flow.startUrl },
      ...flow.steps,
    ],
  } as unknown as SavedFlow;
  const loader =
    (...flows: SavedFlow[]) =>
    (name: string): SavedFlow => {
      const found = flows.find((f) => f.name === name);
      if (found === undefined) throw new Error(`flow "${name}" is not installed`);
      return found;
    };

  /** A tiny site: "Sign out" shows only when signed in, "Saved" after Save. */
  function fakeSite(options: { signedIn: boolean; loginWorks?: boolean; waitError?: string }) {
    let url: string = flow.startUrl;
    let { signedIn } = options;
    let saved = false;
    const steps: string[] = [];
    const urls: string[] = [];
    const call: FlowToolCall = async (tool, args) => {
      if (tool === 'select_browser') return { ok: true, result: {} };
      if (tool === 'list_browsers')
        return { ok: true, result: { browsers: [{ browserId: flow.browserId, extVersion: CLI_VERSION }] } };
      if (tool === 'tabs_context') return { ok: true, result: { tabs: [{ tabId: 7, url }] } };
      if (tool === 'navigate') {
        url = String(args['url']);
        urls.push(url);
        return { ok: true, result: {} };
      }
      if (tool === 'flow_step') {
        steps.push(`${String(args['name'])}${args['text'] === undefined ? '' : `=${String(args['text'])}`}`);
        if (args['name'] === 'Log in') signedIn = options.loginWorks !== false;
        if (args['name'] === 'Save') saved = true;
        return { ok: true, result: {} };
      }
      if (tool === 'wait_for') {
        if (options.waitError !== undefined) return { ok: false, error: { message: options.waitError } };
        const matched = args['text'] === 'Sign out' ? signedIn : saved;
        return matched
          ? { ok: true, result: { matched: true, url } }
          : { ok: false, error: { message: `debugger error — wait_for timed out after ${String(args['timeoutMs'])} ms` } };
      }
      throw new Error(`unexpected call: ${tool}`);
    };
    return { call, steps, urls };
  }
  const values = { title: 'My note', secret: 'hunter2' };
  const flows = resolveFlowCalls(full, loader(login));

  it('runs a called flow with mapped inputs, then continues the caller', async () => {
    const site = fakeSite({ signedIn: false });
    const result = await executeSavedFlow(full, values, site.call, { flows });
    expect(result).toEqual({ completedSteps: 4, postcondition: 'text' });
    expect(site.urls).toEqual([login.startUrl, flow.startUrl]);
    expect(site.steps).toEqual(['Password=hunter2', 'Log in', 'Title=My note', 'Save']);
  });

  it('skips a called flow whose skipIf already holds', async () => {
    const site = fakeSite({ signedIn: true });
    const result = await executeSavedFlow(full, values, site.call, { flows });
    expect(result).toEqual({ completedSteps: 4, postcondition: 'text', skippedFlows: ['app-login'] });
    expect(site.steps).toEqual(['Title=My note', 'Save']);
  });

  it('still verifies the postcondition after a skip', async () => {
    const site = fakeSite({ signedIn: true });
    await expect(
      executeSavedFlow(
        { ...login, startUrl: flow.startUrl, postcondition: { kind: 'text', value: 'Saved' } },
        { password: 'x' },
        site.call,
        {},
      ),
    ).rejects.toMatchObject({ stage: 'postcondition', completedSteps: 0, mayHaveWritten: false });
    expect(site.steps).toEqual([]);
  });

  it('stops instead of running the steps when the skipIf check itself fails', async () => {
    const site = fakeSite({ signedIn: true, waitError: 'tab is no longer at the expected flow origin' });
    await expect(executeSavedFlow(full, values, site.call, { flows })).rejects.toMatchObject({
      message: 'skipIf check failed',
      mayHaveWritten: false,
    });
    expect(site.steps).toEqual([]);
  });

  it('reports where a called flow stopped and does not continue the caller', async () => {
    const site = fakeSite({ signedIn: false, loginWorks: false });
    await expect(executeSavedFlow(full, values, site.call, { flows })).rejects.toMatchObject({
      stage: 'step',
      failedStep: 1,
      completedSteps: 0,
      mayHaveWritten: true,
      nested: { flow: 'app-login', stage: 'postcondition', completedSteps: 2 },
    });
    expect(site.steps).toEqual(['Password=hunter2', 'Log in']);
  });

  it('rejects missing flows, loops, and mismatched calls before any browser action', () => {
    expect(() => resolveFlowCalls(full, loader())).toThrow('not installed');
    const loop = { ...login, steps: [{ action: 'run', flow: 'app-full' }] } as unknown as SavedFlow;
    expect(() => resolveFlowCalls(full, loader(loop))).toThrow('app-full -> app-login -> app-full');
    expect(() => resolveFlowCalls(full, loader({ ...login, origin: 'https://other.example' }))).toThrow(
      'same origin',
    );
    expect(() => resolveFlowCalls(full, loader({ ...login, browserId: 'other' }))).toThrow('same browserId');
    expect(() =>
      resolveFlowCalls(full, loader({ ...login, inputs: { password: { type: 'number' } } })),
    ).toThrow('must be number');
    const unmapped = { ...full, steps: [{ action: 'run', flow: 'app-login' }] } as unknown as SavedFlow;
    expect(() => resolveFlowCalls(unmapped, loader(login))).toThrow('input password is not mapped');
    expect(
      SavedFlowSchema.safeParse({
        ...full,
        steps: [{ action: 'run', flow: 'app-login', inputs: { password: '{{inputs.nope}}' } }],
      }).success,
    ).toBe(false);
  });

  it('makes browserId optional in schema 2 only', () => {
    const { browserId: _browserId, ...portable } = flow;
    expect(SavedFlowSchema.safeParse(portable).success).toBe(false);
    expect(SavedFlowSchema.safeParse({ ...portable, schemaVersion: 2 }).success).toBe(true);
  });

  it('accepts flows for older versions and rejects newer ones', () => {
    setHome();
    const source = path.join(tempHome, 'flow.json');
    fs.writeFileSync(source, JSON.stringify({ ...flow, minTabPilotVersion: '0.1.0' }));
    expect(saveFlow(source).name).toBe('create-note');
    fs.writeFileSync(source, JSON.stringify({ ...flow, minTabPilotVersion: '99.0.0' }));
    expect(() => saveFlow(source)).toThrow('requires TabPilot 99.0.0');
  });

  it('picks the profile in order and never guesses', () => {
    const work = { browserId: 'br_1', browserAlias: 'Work' };
    const home = { browserId: 'br_2', browserAlias: 'Home' };
    const both = [work, home];
    expect(pickBrowser(both, { flag: 'home', binding: 'br_1', declared: 'br_1' })).toBe('br_2');
    expect(pickBrowser(both, { binding: 'br_2', declared: 'br_1' })).toBe('br_2');
    expect(pickBrowser(both, { declared: 'br_1' })).toBe('br_1');
    expect(pickBrowser([home], {})).toBe('br_2');
    expect(() => pickBrowser(both, {})).toThrow('several browser profiles');
    expect(() => pickBrowser([], {})).toThrow('no browser is connected');
    // A missing choice must not fall back to the one that is connected.
    expect(() => pickBrowser([home], { binding: 'br_1' })).toThrow('no connected browser profile');
    expect(() => matchBrowser([work, { ...home, browserAlias: 'work' }], 'work')).toThrow('more than one');
  });

  it('requires called flows at save time and keeps them while a caller is installed', () => {
    setHome();
    const save = (value: SavedFlow): void => {
      const source = path.join(tempHome, 'source.json');
      fs.writeFileSync(source, JSON.stringify(value));
      saveFlow(source);
    };
    expect(() => save(full)).toThrow('"app-login" is not installed');
    save(login);
    save(full);
    expect(() => removeFlow('app-login')).toThrow('still called by: app-full');
    removeFlow('app-full');
    removeFlow('app-login');
  });
});
