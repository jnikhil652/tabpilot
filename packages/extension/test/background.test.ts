import { afterEach, describe, expect, it, vi } from 'vitest';

import { TabPilotErrorCode } from '@tabpilot/protocol';

import {
  ApprovalManager,
  applyDecisionToRules,
  DEFAULT_APPROVAL_TIMEOUT_MS,
  evaluateOriginAccess,
  isAgentAllowedByPolicy,
  isOriginAllowlisted,
  type ApprovalDecision,
  type ApprovalRule,
} from '../src/background/approvals';
import {
  CdpManager,
  computeScreenshotScale,
  DEFAULT_IDLE_TIMEOUT_MS,
  InvalidPatternError,
  MAX_RESPONSE_BODY_BYTES,
} from '../src/background/cdp';
import { NEXT_STEPS } from '../src/background/errors';
import { TabGroupManager } from '../src/background/tab-groups';
import { ToolDispatcher } from '../src/background/tools';

interface StoredTab {
  id: number;
  url: string;
  title: string;
  active: boolean;
  groupId: number;
  windowId: number;
}

interface DebugCommand {
  tabId?: number;
  method: string;
  params?: Record<string, unknown>;
}

type DebugListener = (source: { tabId?: number }, method: string, params?: object) => void;

function memoryStorage(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
      if (keys === undefined || keys === null) {
        return { ...data };
      }
      const names = typeof keys === 'string' ? [keys] : keys;
      const result: Record<string, unknown> = {};
      for (const name of names) {
        result[name] = data[name];
      }
      return result;
    },
    async set(items: Record<string, unknown>): Promise<void> {
      Object.assign(data, items);
    },
  };
}

function createDebugger() {
  const commands: DebugCommand[] = [];
  const eventListeners: DebugListener[] = [];
  const detachListeners: Array<(source: { tabId?: number }, reason: string) => void> = [];
  const attached = new Set<number>();

  const api = {
    commands,
    attached,
    async attach(target: { tabId?: number }, _version?: string): Promise<void> {
      if (typeof target.tabId === 'number') {
        attached.add(target.tabId);
      }
    },
    async detach(target: { tabId?: number }): Promise<void> {
      if (typeof target.tabId === 'number') {
        attached.delete(target.tabId);
      }
    },
    async sendCommand(
      target: { tabId?: number },
      method: string,
      params?: Record<string, unknown>,
    ): Promise<unknown> {
      commands.push({
        ...(target.tabId === undefined ? {} : { tabId: target.tabId }),
        method,
        ...(params === undefined ? {} : { params }),
      });
      if (method === 'Network.getResponseBody') {
        return { body: 'x'.repeat(MAX_RESPONSE_BODY_BYTES + 32) };
      }
      return {};
    },
    onEvent: {
      addListener(listener: DebugListener): void {
        eventListeners.push(listener);
      },
    },
    onDetach: {
      addListener(listener: (source: { tabId?: number }, reason: string) => void): void {
        detachListeners.push(listener);
      },
    },
    emit(tabId: number, method: string, params: object): void {
      for (const listener of eventListeners) {
        listener({ tabId }, method, params);
      }
    },
  };

  return api;
}

function createTabChrome() {
  const tabs = new Map<number, StoredTab>();
  const groupUpdates: Array<{ groupId: number; props: Record<string, unknown> }> = [];
  let nextTabId = 1;
  let nextGroupId = 10;
  const removed: number[] = [];

  const chromeApi = {
    tabs: {
      async create(props: { url?: string; active?: boolean; windowId?: number }): Promise<StoredTab> {
        const tab: StoredTab = {
          id: nextTabId,
          url: props.url ?? '',
          title: props.url === undefined ? '' : 'New tab',
          active: props.active ?? true,
          groupId: -1,
          windowId: props.windowId ?? 1,
        };
        nextTabId += 1;
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      async get(tabId: number): Promise<StoredTab> {
        const tab = tabs.get(tabId);
        if (tab === undefined) {
          throw new Error(`no tab ${tabId}`);
        }
        return { ...tab };
      },
      async query(info: { groupId?: number }): Promise<StoredTab[]> {
        const own = [...tabs.values()].filter((tab) => tab.groupId === info.groupId);
        const decoy: StoredTab = {
          id: 9000 + (info.groupId ?? 0),
          url: 'https://other.example/secret',
          title: 'Not yours',
          active: false,
          groupId: (info.groupId ?? 0) + 50,
          windowId: 1,
        };
        return [...own.map((tab) => Object.assign({}, tab)), decoy];
      },
      async remove(tabId: number): Promise<void> {
        tabs.delete(tabId);
        removed.push(tabId);
      },
      async group(options: { tabIds: number[]; groupId?: number }): Promise<number> {
        const groupId = options.groupId ?? nextGroupId;
        if (options.groupId === undefined) {
          nextGroupId += 1;
        }
        for (const tabId of options.tabIds) {
          const tab = tabs.get(tabId);
          if (tab !== undefined) {
            tab.groupId = groupId;
          }
        }
        return groupId;
      },
    },
    tabGroups: {
      async update(groupId: number, props: Record<string, unknown>): Promise<void> {
        groupUpdates.push({ groupId, props });
      },
    },
  };

  return { chromeApi, tabs, groupUpdates, removed };
}

function createApprovalChrome(managed: Record<string, unknown> = {}) {
  const local = memoryStorage();
  const managedArea = memoryStorage(managed);
  const messages: unknown[] = [];
  const notifications: Array<{ id: string; options: Record<string, unknown> }> = [];
  const chromeApi = {
    storage: { local, managed: managedArea },
    runtime: {
      async sendMessage(message: unknown): Promise<unknown> {
        messages.push(message);
        return undefined;
      },
    },
    notifications: {
      create(id: string, options: Record<string, unknown>): void {
        notifications.push({ id, options });
      },
    },
  };
  return { chromeApi, local, messages, notifications };
}

async function waitForPending(manager: ApprovalManager) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const pending = manager.listPending();
    const first = pending[0];
    if (first !== undefined) {
      return first;
    }
    // oxlint-disable-next-line no-await-in-loop -- drain microtasks until the request is queued
    await Promise.resolve();
  }
  throw new Error('expected a pending approval');
}

describe('computeScreenshotScale', () => {
  it('downscales a wide capture and reports the CSS scale factor', () => {
    expect(computeScreenshotScale(1920, 1080)).toEqual({
      width: 1280,
      height: 720,
      scaleFactor: 1.5,
    });
  });

  it('leaves a narrow capture at its natural size', () => {
    expect(computeScreenshotScale(800, 600)).toEqual({
      width: 800,
      height: 600,
      scaleFactor: 1,
    });
  });

  it('keeps an exact 1280-wide capture and a scale factor of 1', () => {
    expect(computeScreenshotScale(1280, 720)).toEqual({
      width: 1280,
      height: 720,
      scaleFactor: 1,
    });
  });

  it('halves a 2560-wide retina capture', () => {
    expect(computeScreenshotScale(2560, 1440)).toEqual({
      width: 1280,
      height: 720,
      scaleFactor: 2,
    });
  });
});

describe('CdpManager', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('attaches with domain enables and flattened auto-attach, then detaches', async () => {
    const debug = createDebugger();
    const cdp = new CdpManager({ chromeApi: { debugger: debug }, idleTimeoutMs: 0 });

    await cdp.attach(7);
    expect(cdp.isAttached(7)).toBe(true);
    expect(debug.commands.map((command) => command.method)).toEqual([
      'Page.enable',
      'Runtime.enable',
      'Network.enable',
      'DOM.enable',
      'Target.setAutoAttach',
    ]);
    expect(debug.commands.at(-1)?.params).toEqual({
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });

    await cdp.sendCommand(7, 'Runtime.evaluate', { expression: '1' });
    expect(debug.commands.at(-1)).toMatchObject({
      tabId: 7,
      method: 'Runtime.evaluate',
    });

    await cdp.detach(7);
    expect(cdp.isAttached(7)).toBe(false);
    expect(debug.attached.has(7)).toBe(false);

    await cdp.attach(8);
    await cdp.attach(9);
    await cdp.detachAll();
    expect(cdp.attachedTabIds()).toEqual([]);
    cdp.dispose();
  });

  it('detaches a tab after the idle timeout and resets the timer on each command', async () => {
    vi.useFakeTimers();
    const debug = createDebugger();
    const cdp = new CdpManager({
      chromeApi: { debugger: debug },
      idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    });

    await cdp.attach(3);
    await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS - 1);
    expect(cdp.isAttached(3)).toBe(true);

    await cdp.sendCommand(3, 'Page.getLayoutMetrics', {});
    await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_TIMEOUT_MS - 1);
    expect(cdp.isAttached(3)).toBe(true);

    await vi.advanceTimersByTimeAsync(1);
    expect(cdp.isAttached(3)).toBe(false);
    expect(debug.attached.has(3)).toBe(false);
    cdp.dispose();
  });

  it('keeps console and network ring buffers and filters them by regex and level', async () => {
    const debug = createDebugger();
    const cdp = new CdpManager({
      chromeApi: { debugger: debug },
      idleTimeoutMs: 0,
      maxBufferEntries: 3,
    });
    await cdp.attach(4);

    debug.emit(4, 'Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'hello alpha' }],
      timestamp: 1.5,
      url: 'https://example.com/app.js',
    });
    debug.emit(4, 'Runtime.consoleAPICalled', {
      type: 'warning',
      args: [{ type: 'string', value: 'be careful' }],
    });
    debug.emit(4, 'Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'Uncaught',
        url: 'https://example.com/app.js',
        exception: { description: 'Error: boom' },
      },
    });
    debug.emit(4, 'Runtime.consoleAPICalled', {
      type: 'log',
      args: [{ type: 'string', value: 'fourth drops the first' }],
    });

    const logs = cdp.getConsole(4, { pattern: 'alpha|fourth' });
    expect(logs.map((entry) => entry.text)).toEqual(['fourth drops the first']);
    expect(cdp.getConsole(4, { level: 'error' })).toEqual([
      expect.objectContaining({ level: 'error', text: 'Uncaught: Error: boom' }),
    ]);
    expect(cdp.getConsole(4, { level: 'warn' }).map((entry) => entry.text)).toEqual(['be careful']);
    expect(() => cdp.getConsole(4, { pattern: '(' })).toThrow(InvalidPatternError);

    debug.emit(4, 'Network.requestWillBeSent', {
      requestId: 'r1',
      type: 'XHR',
      request: { url: 'https://example.com/api', method: 'POST' },
    });
    debug.emit(4, 'Network.responseReceived', {
      requestId: 'r1',
      type: 'XHR',
      response: { status: 201 },
    });
    debug.emit(4, 'Network.requestWillBeSent', {
      requestId: 'r2',
      type: 'Script',
      request: { url: 'https://cdn.example/app.js', method: 'GET' },
    });
    debug.emit(4, 'Network.loadingFailed', {
      requestId: 'r2',
      errorText: 'net::ERR_FAILED',
    });

    const scripts = await cdp.getNetwork(4, { pattern: 'cdn\\.example' });
    expect(scripts).toEqual([
      expect.objectContaining({
        requestId: 'r2',
        url: 'https://cdn.example/app.js',
        failed: true,
        errorText: 'net::ERR_FAILED',
      }),
    ]);

    const withBody = await cdp.getNetwork(4, { pattern: '/api', includeBody: true });
    expect(withBody).toHaveLength(1);
    expect(withBody[0]?.status).toBe(201);
    expect(withBody[0]?.body).toHaveLength(MAX_RESPONSE_BODY_BYTES);
    expect(
      debug.commands.some(
        (command) =>
          command.method === 'Network.getResponseBody' &&
          command.params?.['requestId'] === 'r1',
      ),
    ).toBe(true);
    cdp.dispose();
  });

  it('tracks an open JavaScript dialog and handles it through CDP', async () => {
    const debug = createDebugger();
    const cdp = new CdpManager({ chromeApi: { debugger: debug }, idleTimeoutMs: 0 });
    await cdp.attach(5);
    expect(cdp.getDialog(5)).toEqual({ open: false });

    debug.emit(5, 'Page.javascriptDialogOpening', {
      type: 'prompt',
      message: 'Name?',
      defaultPrompt: 'anon',
    });
    expect(cdp.getDialog(5)).toEqual({
      open: true,
      type: 'prompt',
      message: 'Name?',
      defaultPrompt: 'anon',
    });

    await cdp.handleDialog(5, true, 'nik');
    expect(cdp.getDialog(5)).toEqual({ open: false });
    expect(debug.commands.at(-1)).toMatchObject({
      method: 'Page.handleJavaScriptDialog',
      params: { accept: true, promptText: 'nik' },
    });

    debug.emit(5, 'Page.javascriptDialogOpening', {
      type: 'alert',
      message: 'Saved',
    });
    debug.emit(5, 'Page.javascriptDialogClosed', {});
    expect(cdp.getDialog(5)).toEqual({ open: false });
    cdp.dispose();
  });
});

describe('evaluateOriginAccess', () => {
  const rules: ApprovalRule[] = [
    { origin: 'https://always.example', decision: 'always', updatedAt: 1 },
    { origin: 'https://agent.example', decision: 'allow_agent', agent: 'codex', updatedAt: 1 },
    { origin: 'https://blocked.example', decision: 'block', updatedAt: 1 },
  ];

  it('denies built-in and managed blocklist matches before any grant', () => {
    expect(
      evaluateOriginAccess({ url: 'https://www.chase.com/login', agentName: 'codex', rules }),
    ).toMatchObject({ outcome: 'deny', code: TabPilotErrorCode.BLOCKED_URL });
    const managed = evaluateOriginAccess({
      url: 'https://intranet.example/hr',
      agentName: 'codex',
      rules,
      managed: { blockedUrlPatterns: ['*.example'] },
    });
    expect(managed).toMatchObject({ outcome: 'deny', code: TabPilotErrorCode.BLOCKED_URL });
  });

  it('enforces allowedAgents, stored block, always, allow_agent, and the queue fallback', () => {
    expect(isAgentAllowedByPolicy('Codex', { allowedAgents: ['codex'] })).toBe(true);
    expect(isAgentAllowedByPolicy('cursor', { allowedAgents: ['*'] })).toBe(true);
    expect(isAgentAllowedByPolicy('cursor', { allowedAgents: ['codex'] })).toBe(false);
    expect(isAgentAllowedByPolicy('cursor', {})).toBe(true);

    expect(
      evaluateOriginAccess({
        url: 'https://news.example/',
        agentName: 'cursor',
        rules,
        managed: { allowedAgents: ['codex'] },
      }),
    ).toMatchObject({ outcome: 'deny', code: TabPilotErrorCode.BLOCKED_URL });

    expect(
      evaluateOriginAccess({ url: 'https://blocked.example/path', agentName: 'codex', rules }),
    ).toMatchObject({ outcome: 'deny', code: TabPilotErrorCode.BLOCKED_URL });

    expect(
      evaluateOriginAccess({ url: 'https://always.example/path', agentName: 'cursor', rules }),
    ).toEqual({ outcome: 'allow', decision: 'always' });

    expect(
      evaluateOriginAccess({ url: 'https://agent.example/path', agentName: 'Codex', rules }),
    ).toEqual({ outcome: 'allow', decision: 'allow_agent' });

    expect(
      evaluateOriginAccess({ url: 'https://agent.example/path', agentName: 'cursor', rules }),
    ).toEqual({ outcome: 'queue' });

    expect(isOriginAllowlisted('https://always.example', 'cursor', rules)).toBe(true);
    expect(isOriginAllowlisted('https://agent.example', 'codex', rules)).toBe(true);
    expect(isOriginAllowlisted('https://agent.example', 'cursor', rules)).toBe(false);
  });

  it('replaces grants when a new decision is applied', () => {
    const next = applyDecisionToRules(rules, 'https://agent.example', 'block', 'codex', 5);
    expect(next.find((rule) => rule.origin === 'https://agent.example')).toMatchObject({
      decision: 'block',
    });
    expect(next.some((rule) => rule.decision === 'always')).toBe(true);
  });
});

describe('ApprovalManager', () => {
  const managers: ApprovalManager[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const manager of managers) {
      manager.dispose();
    }
    managers.length = 0;
  });

  function managerFor(managed: Record<string, unknown> = {}, timeoutMs = 50) {
    const chrome = createApprovalChrome(managed);
    const manager = new ApprovalManager({
      chromeApi: chrome.chromeApi,
      timeoutMs,
      now: () => 1_700_000_000_000,
    });
    managers.push(manager);
    return { manager, ...chrome };
  }

  it('rejects blocked URLs and managed policy before asking the user', async () => {
    const blocked = managerFor();
    await expect(
      blocked.manager.checkOriginAccess('s', 'codex', 'https://paypal.com/checkout'),
    ).rejects.toMatchObject({
      code: TabPilotErrorCode.BLOCKED_URL,
      nextStep: NEXT_STEPS.differentSite,
    });
    expect(blocked.notifications).toHaveLength(0);

    const managedBlock = managerFor({ blockedUrlPatterns: ['intranet.corp'] });
    await expect(
      managedBlock.manager.checkOriginAccess('s', 'codex', 'https://intranet.corp/hr'),
    ).rejects.toMatchObject({ code: TabPilotErrorCode.BLOCKED_URL });

    const agents = managerFor({ allowedAgents: ['claude-code'] });
    await expect(
      agents.manager.checkOriginAccess('s', 'codex', 'https://example.com/'),
    ).rejects.toMatchObject({ code: TabPilotErrorCode.BLOCKED_URL });
  });

  it('honours always, allow_agent and block rules without waiting', async () => {
    const { manager } = managerFor();
    await manager.setRule({ origin: 'https://always.example', decision: 'always' });
    await expect(
      manager.checkOriginAccess('s', 'cursor', 'https://always.example/app'),
    ).resolves.toEqual({ decision: 'always' });

    await manager.setRule({
      origin: 'https://agent.example',
      decision: 'allow_agent',
      agent: 'codex',
    });
    await expect(
      manager.checkOriginAccess('s', 'Codex', 'https://agent.example/app'),
    ).resolves.toEqual({ decision: 'allow_agent' });

    const queued = manager.checkOriginAccess('s', 'cursor', 'https://agent.example/app');
    const pending = await waitForPending(manager);
    await manager.resolveApproval(pending.id, 'deny');
    await expect(queued).rejects.toMatchObject({ code: TabPilotErrorCode.SITE_NOT_APPROVED });

    await manager.setRule({ origin: 'https://nope.example', decision: 'block' });
    await expect(
      manager.checkOriginAccess('s', 'codex', 'https://nope.example/'),
    ).rejects.toMatchObject({ code: TabPilotErrorCode.BLOCKED_URL });
  });

  it('resolves a pending allow_once without storing it, and notifies when the panel is closed', async () => {
    const { manager, notifications, messages } = managerFor();
    const pendingPromise = manager.checkOriginAccess(
      'sess_a3f',
      'codex',
      'https://news.example/story',
      'navigate',
    );
    const pending = await waitForPending(manager);
    expect(pending).toMatchObject({
      kind: 'site',
      origin: 'https://news.example',
      agentName: 'codex',
      tool: 'navigate',
    });
    expect(notifications.map((item) => item.id)).toEqual([`tabpilot-approval-${pending.id}`]);
    expect(messages[0]).toMatchObject({ type: 'approval_pending' });

    expect(await manager.resolveApproval(pending.id, 'allow_once')).toBe(true);
    await expect(pendingPromise).resolves.toEqual({ decision: 'allow_once' });
    expect(await manager.listRules()).toEqual([]);

    const again = manager.checkOriginAccess('sess_a3f', 'codex', 'https://news.example/other');
    const second = await waitForPending(manager);
    await manager.resolveApproval(second.id, 'deny');
    await expect(again).rejects.toMatchObject({ code: TabPilotErrorCode.SITE_NOT_APPROVED });
  });

  it('stores always from a pending decision and skips the notification when the panel is open', async () => {
    const { manager, notifications } = managerFor();
    manager.setPanelOpen(true);
    const pendingPromise = manager.checkOriginAccess('s', 'codex', 'https://docs.example/guide');
    const pending = await waitForPending(manager);
    expect(notifications).toHaveLength(0);
    await manager.resolveApproval(pending.id, 'always');
    await expect(pendingPromise).resolves.toEqual({ decision: 'always' });
    await expect(
      manager.checkOriginAccess('s', 'cursor', 'https://docs.example/other'),
    ).resolves.toEqual({ decision: 'always' });
  });

  it('stores a block decision as a durable denial', async () => {
    const { manager } = managerFor();
    const pendingPromise = manager.checkOriginAccess('s', 'codex', 'https://shop.example/');
    const pending = await waitForPending(manager);
    await manager.resolveApproval(pending.id, 'block');
    await expect(pendingPromise).rejects.toMatchObject({
      code: TabPilotErrorCode.SITE_NOT_APPROVED,
    });
    await expect(
      manager.checkOriginAccess('s', 'codex', 'https://shop.example/cart'),
    ).rejects.toMatchObject({ code: TabPilotErrorCode.BLOCKED_URL });
  });

  it('rejects with APPROVAL_TIMEOUT when nobody answers', async () => {
    expect(DEFAULT_APPROVAL_TIMEOUT_MS).toBe(120_000);
    vi.useFakeTimers();
    const { manager } = managerFor({}, DEFAULT_APPROVAL_TIMEOUT_MS);
    const pendingPromise = manager.checkOriginAccess('s', 'codex', 'https://slow.example/');
    const settled = pendingPromise.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(DEFAULT_APPROVAL_TIMEOUT_MS);
    const outcome = await settled;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toMatchObject({
        code: TabPilotErrorCode.APPROVAL_TIMEOUT,
        nextStep: NEXT_STEPS.approval,
      });
    }
    expect(manager.listPending()).toEqual([]);
  });

  it('queues high-risk and adopt confirmations on the same approval path', async () => {
    const { manager } = managerFor();
    const highRisk = manager.requestHighRiskConfirmation({
      sessionId: 's',
      agentName: 'codex',
      origin: 'https://shop.example',
      description: 'Click Pay',
      actionText: 'Pay now',
    });
    const pending = await waitForPending(manager);
    expect(pending.kind).toBe('high_risk');
    await manager.resolveApproval(pending.id, 'allow_once' satisfies ApprovalDecision);
    await expect(highRisk).resolves.toBeUndefined();

    const adopt = manager.requestAdoptApproval({
      sessionId: 's',
      agentName: 'codex',
      tabId: 4,
      url: 'https://docs.example/page',
    });
    const adoptPending = await waitForPending(manager);
    expect(adoptPending.kind).toBe('adopt');
    await manager.resolveApproval(adoptPending.id, 'deny');
    await expect(adopt).rejects.toMatchObject({ code: TabPilotErrorCode.HIGH_RISK_DENIED });
  });
});

describe('TabGroupManager', () => {
  it('isolates sessions and supports create, list, close, adopt and pin', async () => {
    const { chromeApi, groupUpdates, removed } = createTabChrome();
    const groups = new TabGroupManager({ chromeApi, now: () => 10, cleanupDelayMs: 1_000 });

    const created = await groups.tabsCreate('sess_a3f', 'https://example.com/app', true, {
      agentName: 'codex',
    });
    expect(created.url).toBe('https://example.com/app');
    expect(groupUpdates[0]?.props).toMatchObject({
      title: 'Codex · a3f',
      color: 'green',
      collapsed: false,
    });

    const other = await groups.tabsCreate('sess_b91', 'https://other.example/', true, {
      agentName: 'cursor',
    });

    const context = await groups.tabsContext('sess_a3f');
    expect(context.tabs.map((tab) => tab.tabId)).toEqual([created.tabId]);
    expect(context.tabs[0]).toMatchObject({
      url: 'https://example.com/app',
      title: 'New tab',
      active: true,
    });
    expect(context.tabs.some((tab) => tab.url.includes('other.example'))).toBe(false);

    await expect(groups.tabsClose('sess_a3f', other.tabId)).rejects.toMatchObject({
      code: TabPilotErrorCode.TAB_NOT_IN_SESSION,
      nextStep: 'Call tabs_context to list tabs in your session',
    });
    await expect(groups.assertTabInSession('sess_a3f', other.tabId)).rejects.toMatchObject({
      code: TabPilotErrorCode.TAB_NOT_IN_SESSION,
    });

    await expect(groups.tabsClose('sess_a3f', created.tabId)).resolves.toEqual({ closed: true });
    expect(removed).toContain(created.tabId);
    expect((await groups.tabsContext('sess_a3f')).tabs).toEqual([]);

    const loose = await chromeApi.tabs.create({ url: 'https://docs.example/guide', active: true });
    await expect(groups.tabsAdopt('sess_b91', loose.id, false)).rejects.toMatchObject({
      code: TabPilotErrorCode.HIGH_RISK_DENIED,
    });
    const adopted = await groups.tabsAdopt('sess_b91', loose.id, true, { agentName: 'cursor' });
    expect(adopted.tabId).toBe(loose.id);
    expect((await groups.tabsContext('sess_b91')).tabs.map((tab) => tab.tabId)).toEqual([
      other.tabId,
      loose.id,
    ]);

    await expect(groups.pinSession('sess_b91', true)).resolves.toEqual({ pinned: true });
    await expect(groups.endSession('sess_b91')).resolves.toEqual({
      collapsed: true,
      closeScheduled: false,
    });
    expect(groupUpdates.at(-1)?.props).toMatchObject({ collapsed: true });

    await groups.pinSession('sess_b91', false);
    await expect(groups.endSession('sess_a3f')).resolves.toEqual({
      collapsed: true,
      closeScheduled: true,
    });
    groups.dispose();
  });
});

describe('ToolDispatcher', () => {
  it('stops a batch at the first error', async () => {
    const debug = createDebugger();
    const tabs = createTabChrome();
    const approvals = createApprovalChrome();
    const cdp = new CdpManager({ chromeApi: { debugger: debug }, idleTimeoutMs: 0 });
    const tabGroups = new TabGroupManager({ chromeApi: tabs.chromeApi });
    const approvalManager = new ApprovalManager({ chromeApi: approvals.chromeApi, timeoutMs: 30 });
    const contextSpy = vi.spyOn(tabGroups, 'tabsContext');
    const dispatcher = new ToolDispatcher({
      cdp,
      tabGroups,
      approvals: approvalManager,
      now: () => 100,
    });

    const stopped = await dispatcher.dispatch({
      type: 'tool_call',
      id: 'batch-1',
      sessionId: 'sess_a3f',
      agentName: 'codex',
      tool: 'batch',
      args: {
        steps: [
          { tool: 'tabs_close', args: { tabId: 42 } },
          { tool: 'tabs_context', args: {} },
        ],
      },
    });

    expect(stopped.ok).toBe(true);
    expect(stopped.result).toMatchObject({
      stoppedAt: 0,
      results: [
        expect.objectContaining({ code: TabPilotErrorCode.TAB_NOT_IN_SESSION }),
      ],
    });
    expect(contextSpy).not.toHaveBeenCalled();

    contextSpy.mockClear();
    const continued = await dispatcher.dispatch({
      type: 'tool_call',
      id: 'batch-2',
      sessionId: 'sess_a3f',
      agentName: 'codex',
      tool: 'batch',
      args: {
        stopOnError: false,
        steps: [
          { tool: 'tabs_close', args: { tabId: 42 } },
          { tool: 'tabs_context', args: {} },
        ],
      },
    });
    expect(continued.result).toMatchObject({
      results: [
        expect.objectContaining({ code: TabPilotErrorCode.TAB_NOT_IN_SESSION }),
        { tabs: [] },
      ],
    });
    expect(continued.result).not.toHaveProperty('stoppedAt');
    expect(contextSpy).toHaveBeenCalledOnce();

    cdp.dispose();
    tabGroups.dispose();
    approvalManager.dispose();
  });

  it('blocks every call while the kill switch is on and detaches all debuggers', async () => {
    const debug = createDebugger();
    const tabs = createTabChrome();
    const approvals = createApprovalChrome();
    const cdp = new CdpManager({ chromeApi: { debugger: debug }, idleTimeoutMs: 0 });
    await cdp.attach(1);
    const detachAll = vi.spyOn(cdp, 'detachAll');
    const dispatcher = new ToolDispatcher({
      cdp,
      tabGroups: new TabGroupManager({ chromeApi: tabs.chromeApi }),
      approvals: new ApprovalManager({ chromeApi: approvals.chromeApi, timeoutMs: 30 }),
      now: () => 100,
    });

    await dispatcher.setKillSwitch(true);
    expect(detachAll).toHaveBeenCalledTimes(1);
    expect(cdp.isAttached(1)).toBe(false);

    const blocked = await dispatcher.dispatch({
      type: 'tool_call',
      id: 'kill-1',
      sessionId: 'sess_a3f',
      agentName: 'codex',
      tool: 'tabs_context',
      args: {},
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toMatchObject({
      code: TabPilotErrorCode.KILL_SWITCH_ACTIVE,
      nextStep: NEXT_STEPS.resume,
    });
    expect(detachAll).toHaveBeenCalledTimes(2);
    cdp.dispose();
  });
});
