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
import { createBackgroundRuntime, type BackgroundState } from '../src/background/index';
import { NativePortClient } from '../src/background/native-port';
import {
  BROWSER_ALIAS_STORAGE_KEY,
  BROWSER_ID_STORAGE_KEY,
  BrowserIdentityError,
  BrowserIdentityStore,
} from '../src/background/profile';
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
        // Like Chrome: a group disappears with its last tab.
        if (
          options.groupId !== undefined &&
          ![...tabs.values()].some((tab) => tab.groupId === options.groupId)
        ) {
          throw new Error(`No group with id: ${options.groupId}.`);
        }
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

function createIdentityStorage(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  const events: string[] = [];
  const writes: Array<Record<string, unknown>> = [];
  return {
    data,
    events,
    writes,
    async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
      events.push('get');
      if (keys === undefined || keys === null) {
        return { ...data };
      }
      const names = typeof keys === 'string' ? [keys] : keys;
      const result: Record<string, unknown> = {};
      for (const name of names) {
        if (name in data) {
          result[name] = data[name];
        }
      }
      return result;
    },
    async set(items: Record<string, unknown>): Promise<void> {
      events.push('set');
      writes.push({ ...items });
      Object.assign(data, items);
    },
    async remove(keys: string | string[]): Promise<void> {
      events.push('remove');
      for (const key of typeof keys === 'string' ? [keys] : keys) {
        delete data[key];
      }
    },
  };
}

type IdentityStorage = ReturnType<typeof createIdentityStorage>;

interface FakeNativePort {
  messages: unknown[];
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: (port: FakeNativePort) => void): void };
}

function createNativeChrome(storage: IdentityStorage, events: string[] = []) {
  const ports: FakeNativePort[] = [];
  const chromeApi = {
    storage: { local: storage },
    runtime: {
      getManifest: () => ({ version: '0.2.1' }),
      connectNative(_name: string): FakeNativePort {
        events.push('connect');
        const port: FakeNativePort = {
          messages: [],
          postMessage(message: unknown): void {
            port.messages.push(message);
          },
          disconnect(): void {},
          onMessage: {
            addListener(_listener: (message: unknown) => void): void {},
          },
          onDisconnect: {
            addListener(_listener: (port: FakeNativePort) => void): void {},
          },
        };
        ports.push(port);
        return port;
      },
      async sendMessage(_message: unknown): Promise<unknown> {
        return undefined;
      },
    },
  };
  return { chromeApi, ports, events };
}

function isHello(message: unknown): message is Record<string, unknown> {
  return (
    typeof message === 'object' &&
    message !== null &&
    (message as Record<string, unknown>)['type'] === 'hello'
  );
}

function hellosOf(port: FakeNativePort | undefined): Array<Record<string, unknown>> {
  return (port?.messages ?? []).filter(isHello);
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) {
      return;
    }
    // oxlint-disable-next-line no-await-in-loop -- drain storage/port microtasks
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('timed out waiting for the expected state');
}

async function waitForHello(ports: FakeNativePort[]): Promise<Record<string, unknown>> {
  await waitFor(() => hellosOf(ports[0]).length > 0);
  const hello = hellosOf(ports[0]).at(-1);
  if (hello === undefined) {
    throw new Error('expected a native hello');
  }
  return hello;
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
      'Emulation.setFocusEmulationEnabled',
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
      timestamp: 1_797_000_000_000.5,
      url: 'https://example.com/app.js',
    });
    // CDP timestamps are already milliseconds since the epoch.
    expect(cdp.getConsole(4, {})[0]?.ts).toBe(1_797_000_000_001);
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

  it('restores YOLO mode and automatically approves sites and high-risk actions', async () => {
    const { manager, local, notifications } = managerFor();
    await local.set({ 'tabpilot.yoloMode': true });
    await manager.init();
    expect(manager.yoloMode).toBe(true);
    await expect(manager.checkOriginAccess('s', 'codex', 'https://example.com')).resolves.toEqual({ decision: 'allow_once' });
    await expect(manager.requestHighRiskConfirmation({ sessionId: 's', agentName: 'codex', origin: 'https://example.com', description: 'Pay' })).resolves.toBeUndefined();
    expect(manager.listPending()).toEqual([]);
    expect(notifications).toEqual([]);
  });

  it('keeps all URL and agent restrictions active in YOLO mode', async () => {
    const { manager } = managerFor({ blockedUrlPatterns: ['intranet.corp'], allowedAgents: ['codex'] });
    await manager.setRule({ origin: 'https://blocked.example', decision: 'block' });
    await manager.setYoloMode(true);
    for (const url of ['https://chase.com', 'chrome://settings', 'https://intranet.corp', 'https://blocked.example']) {
      // oxlint-disable-next-line no-await-in-loop -- verify every restriction
      await expect(manager.checkOriginAccess('s', 'codex', url)).rejects.toMatchObject({ code: TabPilotErrorCode.BLOCKED_URL });
    }
    await expect(manager.checkOriginAccess('s', 'other', 'https://example.com')).rejects.toMatchObject({ code: TabPilotErrorCode.BLOCKED_URL });
    expect(manager.listPending()).toEqual([]);
  });

  it('resolves pending site and high-risk approvals when YOLO mode is enabled', async () => {
    const { manager, local } = managerFor();
    const site = manager.checkOriginAccess('s', 'codex', 'https://example.com');
    await waitForPending(manager);
    const highRisk = manager.requestHighRiskConfirmation({ sessionId: 's', agentName: 'codex', origin: 'https://example.com', description: 'Pay' });
    await Promise.resolve();
    await manager.setYoloMode(true);
    await expect(site).resolves.toEqual({ decision: 'allow_once' });
    await expect(highRisk).resolves.toBeUndefined();
    expect(manager.listPending()).toEqual([]);
    expect((await local.get('tabpilot.yoloMode'))['tabpilot.yoloMode']).toBe(true);
  });

  it('applies the managed policy to every call while Chrome is still loading it', async () => {
    const { chromeApi } = createApprovalChrome();
    let loaded = (_policy: Record<string, unknown>): void => undefined;
    const policy = new Promise<Record<string, unknown>>((resolve) => {
      loaded = resolve;
    });
    chromeApi.storage.managed.get = () => policy;
    const manager = new ApprovalManager({ chromeApi });
    managers.push(manager);
    await manager.setYoloMode(true);
    const calls = ['s1', 's2'].map((session) =>
      expect(
        manager.checkOriginAccess(session, 'codex', 'https://intranet.corp/hr'),
      ).rejects.toMatchObject({ code: TabPilotErrorCode.BLOCKED_URL }),
    );
    loaded({ blockedUrlPatterns: ['intranet.corp'] });
    await Promise.all(calls);
  });

  it('goes on when Chrome never returns the managed policy, and applies a late one', async () => {
    vi.useFakeTimers();
    const { chromeApi } = createApprovalChrome();
    let loaded = (_policy: Record<string, unknown>): void => undefined;
    const policy = new Promise<Record<string, unknown>>((resolve) => {
      loaded = resolve;
    });
    chromeApi.storage.managed.get = () => policy;
    const manager = new ApprovalManager({ chromeApi });
    managers.push(manager);
    await manager.setYoloMode(true);
    const check = () => manager.checkOriginAccess('s', 'codex', 'https://intranet.corp/hr');
    const first = check();
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(first).resolves.toEqual({ decision: 'allow_once' });
    await expect(check()).resolves.toEqual({ decision: 'allow_once' });
    loaded({ blockedUrlPatterns: ['intranet.corp'] });
    await vi.advanceTimersByTimeAsync(0);
    await expect(check()).rejects.toMatchObject({ code: TabPilotErrorCode.BLOCKED_URL });
  });

  it('never asks for permission in YOLO mode, but refuses to adopt a blocked tab', async () => {
    const { manager, notifications } = managerFor();
    await manager.setYoloMode(true);
    const adopt = (url: string) =>
      manager.requestAdoptApproval({ sessionId: 's', agentName: 'codex', tabId: 7, url });
    await expect(adopt('https://example.com/a')).resolves.toBeUndefined();
    await expect(adopt('https://www.chase.com/login')).rejects.toMatchObject({
      code: TabPilotErrorCode.BLOCKED_URL,
    });
    await expect(
      manager.requestRuleConfirmation({
        sessionId: 's', agentName: 'codex', origin: 'https://example.com', description: 'merge',
      }),
    ).resolves.toBeUndefined();
    expect(manager.listPending()).toEqual([]);
    expect(notifications).toEqual([]);
  });

  it('settles waiting adopt and rule prompts when YOLO mode is enabled, but not a handoff', async () => {
    const { manager } = managerFor({}, 5_000);
    const base = { sessionId: 's', agentName: 'codex' };
    const ok = manager.requestAdoptApproval({ ...base, tabId: 7, url: 'https://example.com/' });
    const bank = manager.requestAdoptApproval({ ...base, tabId: 8, url: 'https://www.chase.com/' });
    const rule = manager.requestRuleConfirmation({ ...base, origin: 'https://example.com', description: 'merge' });
    const handoff = manager.requestHandoff({ ...base, origin: 'https://example.com', description: 'log in' }, 5_000, () => {});
    await vi.waitFor(() => expect(manager.listPending()).toHaveLength(4));
    const bankRefused = expect(bank).rejects.toMatchObject({ code: TabPilotErrorCode.BLOCKED_URL });
    await manager.setYoloMode(true);
    await expect(ok).resolves.toBeUndefined();
    await expect(rule).resolves.toBeUndefined();
    await bankRefused;
    const [left] = manager.listPending();
    expect(manager.listPending()).toHaveLength(1);
    expect(left?.kind).toBe('handoff');
    await manager.resolveApproval(left!.id, 'allow_once');
    await expect(handoff).resolves.toBeUndefined();
  });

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
  it('starts a new group after the last tab in the session is closed', async () => {
    const { chromeApi, groupUpdates } = createTabChrome();
    const groups = new TabGroupManager({ chromeApi, now: () => 10, cleanupDelayMs: 1_000 });
    const meta = { agentName: 'codex' };
    const first = await groups.tabsCreate('sess_a3f', 'https://example.com/', true, meta);
    await groups.tabsClose('sess_a3f', first.tabId);
    const second = await groups.tabsCreate('sess_a3f', 'https://example.com/two', true, meta);
    const context = await groups.tabsContext('sess_a3f');
    expect(context.tabs.map((tab) => tab.tabId)).toEqual([second.tabId]);
    expect(groupUpdates.filter((update) => update.props['title'] !== undefined)).toHaveLength(2);
  });

  it('opens a window when Chrome runs without one', async () => {
    const { chromeApi } = createTabChrome();
    const create = chromeApi.tabs.create.bind(chromeApi.tabs);
    const windowless = {
      ...chromeApi,
      tabs: { ...chromeApi.tabs, create: () => Promise.reject(new Error('No current window')) },
      windows: { create: async (props: { url?: string }) => ({ tabs: [await create(props)] }) },
    };
    const groups = new TabGroupManager({ chromeApi: windowless, cleanupDelayMs: 1_000 });
    const tab = await groups.tabsCreate('sess_a3f', 'https://example.com/', true, { agentName: 'codex' });
    expect((await groups.tabsContext('sess_a3f')).tabs.map((t) => t.tabId)).toEqual([tab.tabId]);
  });

  it('opens the fallback window without focus for a background tab', async () => {
    const { chromeApi } = createTabChrome();
    const create = chromeApi.tabs.create.bind(chromeApi.tabs);
    const windowProps: Array<Record<string, unknown>> = [];
    const windowless = {
      ...chromeApi,
      tabs: { ...chromeApi.tabs, create: () => Promise.reject(new Error('No current window')) },
      windows: {
        create: async (props: { url?: string; focused?: boolean }) => {
          windowProps.push(props);
          return { tabs: [await create(props)] };
        },
      },
    };
    const groups = new TabGroupManager({ chromeApi: windowless, cleanupDelayMs: 1_000 });
    await groups.tabsCreate('sess_a3f', 'https://example.com/', undefined, { agentName: 'codex' });
    expect(windowProps).toEqual([{ url: 'https://example.com/', focused: false }]);
  });

  it('opens tabs in the background and sends calls to the current tab', async () => {
    const { chromeApi } = createTabChrome();
    const created: Array<{ active?: boolean }> = [];
    const create = chromeApi.tabs.create.bind(chromeApi.tabs);
    chromeApi.tabs.create = (async (props: { url?: string; active?: boolean }) => {
      created.push(props);
      return create(props);
    }) as typeof chromeApi.tabs.create;
    const groups = new TabGroupManager({ chromeApi, cleanupDelayMs: 1_000 });
    const meta = { agentName: 'codex' };
    const first = await groups.tabsCreate('sess_a3f', 'https://example.com/one', undefined, meta);
    const second = await groups.tabsCreate('sess_a3f', 'https://example.com/two', undefined, meta);
    expect(created.map((props) => props.active)).toEqual([false, false]);

    const current = async () =>
      (await groups.tabsContext('sess_a3f')).tabs.filter((tab) => tab.active).map((tab) => tab.tabId);
    expect(await current()).toEqual([second.tabId]);
    groups.setCurrentTab('sess_a3f', first.tabId);
    expect(await current()).toEqual([first.tabId]);
    await groups.tabsClose('sess_a3f', first.tabId);
    // Falls back to what Chrome reports once the current tab is gone.
    expect((await groups.tabsContext('sess_a3f')).tabs.map((tab) => tab.tabId)).toEqual([second.tabId]);
  });

  it('closes only tabs the user never looked at when a session ends', async () => {
    const { chromeApi, removed } = createTabChrome();
    const ungrouped: number[] = [];
    let activate: (info: { tabId: number }) => void = () => undefined;
    const api = {
      ...chromeApi,
      tabs: Object.assign(chromeApi.tabs, {
        ungroup: async (tabId: number) => void ungrouped.push(tabId),
        onActivated: {
          addListener: (listener: typeof activate) => {
            activate = listener;
          },
        },
      }),
    };
    const groups = new TabGroupManager({ chromeApi: api, cleanupDelayMs: 1_000 });
    const meta = { agentName: 'codex' };
    const unseen = await groups.tabsCreate('sess_a3f', 'https://example.com/unseen', false, meta);
    const seen = await groups.tabsCreate('sess_a3f', 'https://example.com/form', false, meta);
    const front = await groups.tabsCreate('sess_a3f', 'https://example.com/front', true, meta);
    const loose = await chromeApi.tabs.create({ url: 'https://docs.example/', active: false });
    await groups.tabsAdopt('sess_a3f', loose.id, true, meta);
    activate({ tabId: seen.tabId });

    await expect(groups.closeSession('sess_a3f')).resolves.toBe(true);
    expect(removed).toEqual([unseen.tabId]);
    expect(ungrouped).toEqual([seen.tabId, front.tabId, loose.id]);
  });

  it('keeps every tab of a pinned session when the daemon closes it', async () => {
    const { chromeApi, removed } = createTabChrome();
    const groups = new TabGroupManager({ chromeApi, cleanupDelayMs: 1_000 });
    await groups.tabsCreate('sess_a3f', 'https://example.com/', false, { agentName: 'codex' });
    await groups.pinSession('sess_a3f', true);
    await groups.closeSession('sess_a3f');
    expect(removed).toEqual([]);
  });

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

  it('checks site rules on the current tab when the call leaves out the tab id', async () => {
    const debug = createDebugger();
    const tabs = createTabChrome();
    const approvals = createApprovalChrome();
    const cdp = new CdpManager({ chromeApi: { debugger: debug }, idleTimeoutMs: 0 });
    const tabGroups = new TabGroupManager({ chromeApi: tabs.chromeApi });
    const approvalManager = new ApprovalManager({ chromeApi: approvals.chromeApi, timeoutMs: 30 });
    const dispatcher = new ToolDispatcher({
      chromeApi: tabs.chromeApi,
      cdp,
      tabGroups,
      approvals: approvalManager,
      now: () => 100,
    });
    const { tabId } = await tabGroups.tabsCreate('sess_a3f', 'https://bank.example/account', true, {
      agentName: 'codex',
    });
    const policy = { rules: [{ site: 'bank.example', access: 'read-only' as const }] };
    const call = (id: string, args: Record<string, unknown>) =>
      dispatcher.dispatch({
        type: 'tool_call',
        id,
        sessionId: 'sess_a3f',
        agentName: 'codex',
        tool: 'key',
        args,
        policy,
      });

    for (const [id, args] of [
      ['rule-with-tab', { tabId, key: 'Enter' }],
      ['rule-without-tab', { key: 'Enter' }],
    ] as const) {
      const refused = await call(id, args);
      expect(refused.ok).toBe(false);
      expect(refused.error).toMatchObject({ code: TabPilotErrorCode.POLICY_DENIED });
    }
    expect(debug.commands).toEqual([]);

    // Leaving the read-only site is still allowed; only the destination is checked.
    const leaving = await dispatcher.dispatch({
      type: 'tool_call',
      id: 'rule-leave',
      sessionId: 'sess_a3f',
      agentName: 'codex',
      tool: 'navigate',
      args: { url: 'https://other.example/' },
      policy,
    });
    expect(leaving.error?.code).not.toBe(TabPilotErrorCode.POLICY_DENIED);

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

describe('BrowserIdentityStore', () => {
  it('persists one random br_profile id across restarts, renames and clears', async () => {
    const storage = createIdentityStorage();
    const first = new BrowserIdentityStore({ storage });
    const loaded = await first.load();
    expect(loaded.browserId).toMatch(/^br_profile_[0-9a-f-]{36}$/i);
    expect(storage.data[BROWSER_ID_STORAGE_KEY]).toBe(loaded.browserId);

    const renamed = await first.setAlias('  jnikhil652 ');
    expect(renamed).toEqual({
      browserId: loaded.browserId,
      browserAlias: 'jnikhil652',
    });
    expect(storage.data[BROWSER_ALIAS_STORAGE_KEY]).toBe('jnikhil652');

    const restarted = new BrowserIdentityStore({ storage });
    expect(await restarted.load()).toEqual({
      browserId: loaded.browserId,
      browserAlias: 'jnikhil652',
    });

    const cleared = await restarted.setAlias('');
    expect(cleared).toEqual({ browserId: loaded.browserId });
    expect(storage.data[BROWSER_ALIAS_STORAGE_KEY]).toBeUndefined();

    const again = new BrowserIdentityStore({ storage });
    expect(await again.load()).toEqual({ browserId: loaded.browserId });
  });

  it('serializes concurrent loads and writes onto the same id', async () => {
    const storage = createIdentityStorage();
    const store = new BrowserIdentityStore({ storage });
    const [loaded, renamed, secondRead] = await Promise.all([
      store.load(),
      store.setAlias('alpha'),
      store.load(),
    ]);

    expect(new Set([loaded.browserId, renamed.browserId, secondRead.browserId]).size).toBe(1);
    expect(renamed.browserAlias).toBe('alpha');
    expect(storage.writes.filter((entry) => BROWSER_ID_STORAGE_KEY in entry)).toHaveLength(1);
  });

  it('rejects an invalid alias without losing the saved one', async () => {
    const storage = createIdentityStorage();
    const store = new BrowserIdentityStore({ storage });
    await store.setAlias('jnikhil652');

    await expect(store.setAlias('bad alias!')).rejects.toBeInstanceOf(BrowserIdentityError);
    expect(store.snapshot()).toMatchObject({ browserAlias: 'jnikhil652' });
    expect(storage.data[BROWSER_ALIAS_STORAGE_KEY]).toBe('jnikhil652');
  });

  it('reports a storage read failure but still yields a usable random id', async () => {
    const storage = createIdentityStorage();
    storage.get = async (): Promise<Record<string, unknown>> => {
      throw new Error('storage unavailable');
    };
    const store = new BrowserIdentityStore({ storage, logger: () => undefined });
    const loaded = await store.load();
    expect(loaded.browserId).toMatch(/^br_profile_/);
    expect(store.snapshot()).toMatchObject({
      loaded: true,
      browserId: loaded.browserId,
    });
    expect(store.snapshot().error).toContain('cannot read the browser profile identity');
  });
});

describe('NativePortClient registration', () => {
  it('sends the id and alias in hello, then refreshes on rename and clear', async () => {
    const storage = createIdentityStorage();
    const { chromeApi, ports } = createNativeChrome(storage);
    const browserId = 'br_profile_3f1c0a2e-7b14-4d2a-9c01-0a6e2b9d4f10';
    const client = new NativePortClient({
      chromeApi,
      browserId,
      browserAlias: 'jnikhil652',
      extVersion: '0.2.1',
      reconnectDelaysMs: [100_000],
    });

    client.connect();
    const first = await waitForHello(ports);
    expect(first).toMatchObject({ type: 'hello', browserId, browserAlias: 'jnikhil652' });
    expect(first).toMatchObject({ extVersion: '0.2.1' });

    // A reconnect (native port closed, service worker woke again) reuses the
    // already loaded identity instead of generating a new one.
    client.disconnectPort();
    client.connect();
    expect(hellosOf(ports[1]).at(-1)).toMatchObject({
      type: 'hello',
      browserId,
      browserAlias: 'jnikhil652',
    });

    client.updateIdentity({ browserId, browserAlias: 'curmed-admin' });
    expect(hellosOf(ports[1]).at(-1)).toMatchObject({
      type: 'hello',
      browserId,
      browserAlias: 'curmed-admin',
    });

    client.updateIdentity({ browserId });
    const cleared = hellosOf(ports[1]).at(-1);
    expect(cleared).toMatchObject({ type: 'hello', browserId });
    expect(cleared).not.toHaveProperty('browserAlias');
    client.disconnect();
  });
});

describe('background browser identity', () => {
  it('loads storage before connecting and never sends a placeholder hello', async () => {
    const storage = createIdentityStorage();
    const originalGet = storage.get.bind(storage);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    storage.get = async (keys?: string | string[] | null): Promise<Record<string, unknown>> => {
      await gate;
      return originalGet(keys);
    };

    const events: string[] = [];
    const { chromeApi, ports } = createNativeChrome(storage, events);
    const runtime = createBackgroundRuntime({ chromeApi, logger: () => undefined });
    runtime.start();

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).not.toContain('connect');

    release();
    const hello = await waitForHello(ports);
    expect(String(hello['browserId'])).toMatch(/^br_profile_/);
    expect(events.indexOf('get')).toBeLessThan(events.indexOf('connect'));
    runtime.dispose();
  });

  it('keeps the id through a restart and refreshes registration on save and clear', async () => {
    const storage = createIdentityStorage();
    const first = createNativeChrome(storage);
    const runtime = createBackgroundRuntime({ chromeApi: first.chromeApi, logger: () => undefined });
    runtime.start();
    const firstHello = await waitForHello(first.ports);
    const browserId = firstHello['browserId'];
    expect(typeof browserId).toBe('string');

    const saved = await runtime.handlePanelMessage({
      type: 'update_browser_alias',
      alias: 'jnikhil652',
    });
    expect(saved).toMatchObject({ ok: true, browserAlias: 'jnikhil652' });
    expect(hellosOf(first.ports[0]).at(-1)).toMatchObject({
      type: 'hello',
      browserId,
      browserAlias: 'jnikhil652',
    });
    expect(storage.data[BROWSER_ALIAS_STORAGE_KEY]).toBe('jnikhil652');
    runtime.dispose();

    const second = createNativeChrome(storage);
    const restarted = createBackgroundRuntime({
      chromeApi: second.chromeApi,
      logger: () => undefined,
    });
    restarted.start();
    expect(await waitForHello(second.ports)).toMatchObject({
      type: 'hello',
      browserId,
      browserAlias: 'jnikhil652',
    });

    const cleared = await restarted.handlePanelMessage({
      type: 'update_browser_alias',
      alias: '',
    });
    expect(cleared).toMatchObject({ ok: true, browserAlias: null });
    const clearedHello = hellosOf(second.ports[0]).at(-1);
    expect(clearedHello).toMatchObject({ type: 'hello', browserId });
    expect(clearedHello).not.toHaveProperty('browserAlias');
    expect(storage.data[BROWSER_ALIAS_STORAGE_KEY]).toBeUndefined();

    // A registration without an alias is also a clear, not "keep the old one".
    await restarted.handlePanelMessage({
      type: 'update_browser_alias',
      alias: 'temporary',
    });
    expect(hellosOf(second.ports[0]).at(-1)).toMatchObject({
      type: 'hello',
      browserId,
      browserAlias: 'temporary',
    });
    const missingAlias = await restarted.handlePanelMessage({ type: 'update_browser_alias' });
    expect(missingAlias).toMatchObject({ ok: true, browserAlias: null });
    expect(hellosOf(second.ports[0]).at(-1)).not.toHaveProperty('browserAlias');

    const invalid = await restarted.handlePanelMessage({
      type: 'update_browser_alias',
      alias: 'not an alias',
    });
    expect(invalid).toMatchObject({ ok: false });

    const state = await restarted.getState();
    expect(state.identity).toMatchObject({ loaded: true, browserId });
    restarted.dispose();
  });

  it('reports an alias storage failure through the panel result and state', async () => {
    const storage = createIdentityStorage();
    const baseSet = storage.set.bind(storage);
    storage.set = async (items: Record<string, unknown>): Promise<void> => {
      if (BROWSER_ALIAS_STORAGE_KEY in items) {
        throw new Error('quota exceeded');
      }
      return baseSet(items);
    };

    const { chromeApi, ports } = createNativeChrome(storage);
    const runtime = createBackgroundRuntime({ chromeApi, logger: () => undefined });
    runtime.start();
    await waitForHello(ports);

    const response = await runtime.handlePanelMessage({
      type: 'update_browser_alias',
      alias: 'jnikhil652',
    });
    expect(response).toMatchObject({ ok: false });
    expect(JSON.stringify(response)).toContain('cannot save the browser alias');

    const state: BackgroundState = await runtime.getState();
    expect(state.identity.error).toContain('cannot save the browser alias');
    runtime.dispose();
  });
});
