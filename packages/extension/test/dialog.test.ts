import { afterEach, describe, expect, it, vi } from 'vitest';

import { TabPilotErrorCode, type ToolName } from '@tabpilot/protocol';

import { ApprovalManager } from '../src/background/approvals';
import { CdpManager } from '../src/background/cdp';
import { TabGroupManager } from '../src/background/tab-groups';
import { ToolDispatcher } from '../src/background/tools';

/** A page whose `confirm()` blocks every command until the dialog is answered. */
async function setup(idleTimeoutMs = 0) {
  const tab = { id: 1, url: 'https://example.com/', title: 'Contacts', groupId: -1, active: true };
  type Listener = (source: { tabId: number }, method: string, params: unknown) => void;
  const listeners: Listener[] = [];
  const emit = (method: string, params: unknown): void => {
    for (const listener of listeners) listener({ tabId: 1 }, method, params);
  };
  let answer: (() => void) | undefined;
  const handled: Array<Record<string, unknown>> = [];
  const detach = vi.fn(async () => undefined);
  const chromeApi = {
    tabs: {
      create: async () => ({ ...tab }),
      get: async () => ({ ...tab }),
      query: async () => [{ ...tab }],
      group: async () => (tab.groupId = 10),
      sendMessage: async () => ({ ok: true }),
    },
    tabGroups: { update: async () => undefined },
    storage: { local: { get: async () => ({}), set: async () => undefined } },
    debugger: {
      attach: async () => undefined,
      detach,
      onEvent: { addListener: (listener: Listener) => void listeners.push(listener) },
      async sendCommand(_target: unknown, method: string, params?: Record<string, unknown>) {
        if (method === 'Page.handleJavaScriptDialog') {
          handled.push(params ?? {});
          answer?.();
          return {};
        }
        if (method === 'Runtime.evaluate' && String(params?.['expression']).includes('confirm')) {
          emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete Bram?' });
          await new Promise<void>((resolve) => (answer = resolve));
        }
        if (method === 'Runtime.evaluate' && String(params?.['expression']).includes('leave')) {
          emit('Page.javascriptDialogOpening', { type: 'beforeunload', message: '' });
          await new Promise<void>((resolve) => (answer = resolve));
        }
        return { result: { type: 'string', value: 'ok' } };
      },
    },
  };
  const cdp = new CdpManager({ chromeApi, idleTimeoutMs });
  const tabGroups = new TabGroupManager({ chromeApi });
  const approvals = new ApprovalManager({ chromeApi, timeoutMs: 30 });
  const dispatcher = new ToolDispatcher({ cdp, tabGroups, approvals, chromeApi, now: () => 100 });
  await approvals.setYoloMode(true);
  await tabGroups.tabsCreate('s', tab.url, true, { agentName: 'codex' });
  const call = (tool: ToolName, args: Record<string, unknown>, replay = false) =>
    dispatcher.dispatch({
      type: 'tool_call',
      id: 'c',
      sessionId: 's',
      agentName: 'codex',
      tool,
      args,
      ...(replay ? { replay } : {}),
    });
  return { call, cdp, tabGroups, approvals, detach, handled, emit };
}

describe('a page dialog', () => {
  let page: Awaited<ReturnType<typeof setup>>;
  afterEach(() => {
    vi.useRealTimers();
    page.cdp.dispose();
    page.tabGroups.dispose();
    page.approvals.dispose();
  });

  it.each([{ tabId: 1 }, {}])('returns at once and can be accepted (%o)', async (tabArg) => {
    page = await setup();
    const opened = await page.call('eval_js', { ...tabArg, expression: 'confirm("x")' });
    expect(opened.ok).toBe(true);
    expect(opened.result).toMatchObject({ dialog: { type: 'confirm' } });
    expect(JSON.stringify(opened.result)).toContain('Delete Bram?');

    const blocked = await page.call('eval_js', { ...tabArg, expression: '1' });
    expect(blocked.error?.code).toBe(TabPilotErrorCode.DIALOG_OPEN);

    expect((await page.call('dialog', { ...tabArg, action: 'accept' })).ok).toBe(true);
    const after = await page.call('eval_js', { ...tabArg, expression: '1' });
    expect(after.result).not.toHaveProperty('dialog');
    expect(after.ok).toBe(true);
  });

  it('accepts a "Leave site?" prompt on its own', async () => {
    page = await setup();
    const left = await page.call('eval_js', { tabId: 1, expression: 'leave()' });
    expect(left.ok).toBe(true);
    expect(left.result).not.toHaveProperty('dialog');
    expect(page.handled).toEqual([{ accept: true }]);
    expect((await page.call('eval_js', { tabId: 1, expression: '1' })).ok).toBe(true);
  });

  it('leaves a "Leave site?" prompt to the user during a handoff', async () => {
    page = await setup();
    const handoff = page.call('handoff', { tabId: 1, message: 'Log in, please' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    page.emit('Page.javascriptDialogOpening', { type: 'beforeunload', message: '' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Nothing answered it: the user decides while they work in the tab.
    expect(page.handled).toEqual([]);
    void handoff.catch(() => undefined);
  });

  it('keeps the debugger attached until it is answered', async () => {
    page = await setup(1000);
    vi.useFakeTimers();
    await page.call('eval_js', { tabId: 1, expression: 'confirm("x")' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(page.detach).not.toHaveBeenCalled();
    await page.call('dialog', { tabId: 1, action: 'dismiss' });
    await vi.advanceTimersByTimeAsync(1500);
    expect(page.detach).toHaveBeenCalled();
  });
});

it('asks again when Chrome drops a screenshot during a page change', async () => {
  vi.useFakeTimers();
  let asked = 0;
  const cdp = new CdpManager({
    idleTimeoutMs: 0,
    chromeApi: {
      debugger: {
        attach: async () => undefined,
        async sendCommand(_target: unknown, method: string) {
          if (method !== 'Page.captureScreenshot') return {};
          asked += 1;
          return asked === 1 ? new Promise(() => undefined) : { data: 'AAAA' };
        },
      },
    },
  });
  const shot = cdp.captureScreenshot(1, { format: 'jpeg' });
  await vi.advanceTimersByTimeAsync(1100);
  expect(await shot).toEqual({ data: 'AAAA' });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(asked).toBe(2);
  vi.useRealTimers();
  cdp.dispose();
});

it('takes replay screenshots when the call leaves out the tab id', async () => {
  const page = await setup();
  const shot = vi.spyOn(page.cdp, 'captureScreenshot').mockResolvedValue({ data: 'AAAA' });
  const result = await page.call('eval_js', { expression: '1' }, true);
  expect(shot).toHaveBeenCalledWith(1, expect.anything());
  expect(JSON.stringify(result._meta)).toContain('AAAA');
  page.cdp.dispose();
  page.tabGroups.dispose();
  page.approvals.dispose();
});
