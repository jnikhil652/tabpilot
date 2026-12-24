import { afterEach, describe, expect, it, vi } from 'vitest';

import { TabPilotErrorCode, type ToolName } from '@tabpilot/protocol';

import { ApprovalManager } from '../src/background/approvals';
import { CdpManager } from '../src/background/cdp';
import { TabGroupManager } from '../src/background/tab-groups';
import { ToolDispatcher } from '../src/background/tools';

interface StoredTab {
  id: number;
  url: string;
  title: string;
  active: boolean;
  groupId: number;
  windowId: number;
  discarded: boolean;
}

interface UpdateCall {
  tabId: number;
  props: { url?: string; active?: boolean; autoDiscardable?: boolean };
  thisValue: unknown;
}

/** A minimal chrome.tabs fake that records every update call and its `this`. */
function createTabGroupsChrome() {
  const tabs = new Map<number, StoredTab>();
  const updateCalls: UpdateCall[] = [];
  const control = { failUpdate: false };
  let nextTabId = 1;
  let nextGroupId = 10;

  const tabsApi = {
    async create(props: { url?: string; active?: boolean; windowId?: number }): Promise<StoredTab> {
      const tab: StoredTab = {
        id: nextTabId,
        url: props.url ?? '',
        title: props.url === undefined ? '' : 'New tab',
        active: props.active ?? true,
        groupId: -1,
        windowId: props.windowId ?? 1,
        discarded: false,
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
      return [...tabs.values()]
        .filter((tab) => info.groupId === undefined || tab.groupId === info.groupId)
        .map((tab) => ({ ...tab }));
    },
    async remove(tabId: number): Promise<void> {
      tabs.delete(tabId);
    },
    async group(options: { tabIds: number[]; groupId?: number }): Promise<number> {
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
    update: async function (
      this: unknown,
      tabId: number,
      props: { url?: string; active?: boolean; autoDiscardable?: boolean },
    ): Promise<StoredTab> {
      updateCalls.push({ tabId, props, thisValue: this });
      if (control.failUpdate) {
        throw new Error('Illegal invocation');
      }
      const tab = tabs.get(tabId);
      return tab === undefined ? ({} as StoredTab) : { ...tab };
    },
  };

  const chromeApi = {
    tabs: tabsApi,
    tabGroups: {
      async update(): Promise<void> {
        return undefined;
      },
    },
  };

  return { chromeApi, tabsApi, tabs, updateCalls, control };
}

describe('auto-discard prevention', () => {
  it('marks background and active tabs not auto-discardable on tabs_create', async () => {
    const { chromeApi, tabsApi, updateCalls } = createTabGroupsChrome();
    const groups = new TabGroupManager({ chromeApi, cleanupDelayMs: 1_000 });

    const background = await groups.tabsCreate(
      'sess_a3f',
      'https://example.com/one',
      false,
      { agentName: 'codex' },
    );
    const active = await groups.tabsCreate('sess_a3f', 'https://example.com/two', true, {
      agentName: 'codex',
    });

    expect(updateCalls).toEqual([
      { tabId: background.tabId, props: { autoDiscardable: false }, thisValue: tabsApi },
      { tabId: active.tabId, props: { autoDiscardable: false }, thisValue: tabsApi },
    ]);
    groups.dispose();
  });

  it('marks the no-window fallback tab not auto-discardable', async () => {
    const { chromeApi, tabsApi, updateCalls } = createTabGroupsChrome();
    const realCreate = tabsApi.create.bind(tabsApi);
    const windowless = {
      ...chromeApi,
      tabs: {
        ...tabsApi,
        create: async (): Promise<never> => {
          throw new Error('No current window');
        },
      },
      windows: {
        create: async (props: { url?: string; focused?: boolean }) => ({
          tabs: [await realCreate(props)],
        }),
      },
    };
    const groups = new TabGroupManager({ chromeApi: windowless, cleanupDelayMs: 1_000 });

    const tab = await groups.tabsCreate('sess_a3f', 'https://example.com/', false, {
      agentName: 'codex',
    });

    expect(updateCalls).toEqual([
      { tabId: tab.tabId, props: { autoDiscardable: false }, thisValue: windowless.tabs },
    ]);
    groups.dispose();
  });

  it('marks an adopted tab not auto-discardable', async () => {
    const { chromeApi, tabsApi, updateCalls } = createTabGroupsChrome();
    const groups = new TabGroupManager({ chromeApi, cleanupDelayMs: 1_000 });
    const loose = await tabsApi.create({ url: 'https://docs.example/guide', active: true });
    updateCalls.length = 0;

    const adopted = await groups.tabsAdopt('sess_a3f', loose.id, true, { agentName: 'codex' });

    expect(adopted.tabId).toBe(loose.id);
    expect(updateCalls).toEqual([
      { tabId: loose.id, props: { autoDiscardable: false }, thisValue: tabsApi },
    ]);
    groups.dispose();
  });

  it('does not break tabs_create when the update call fails', async () => {
    const { chromeApi, control } = createTabGroupsChrome();
    control.failUpdate = true;
    const logs: string[] = [];
    const groups = new TabGroupManager({
      chromeApi,
      cleanupDelayMs: 1_000,
      logger: (message: string): void => void logs.push(message),
    });

    const created = await groups.tabsCreate('sess_a3f', 'https://example.com/', false, {
      agentName: 'codex',
    });

    expect(typeof created.tabId).toBe('number');
    expect((await groups.tabsContext('sess_a3f')).tabs.map((tab) => tab.tabId)).toEqual([
      created.tabId,
    ]);
    expect(logs.some((message) => message.includes('auto-discard'))).toBe(true);
    groups.dispose();
  });
});

type NavListener = (details: { tabId: number; frameId?: number; url?: string }) => void;

/** A dispatcher over one tab whose reload and content replies a test controls. */
async function setupDispatcher(
  options: {
    discarded?: boolean;
    active?: boolean;
    failWake?: boolean;
    now?: number;
    sendMessage?: (tabId: number, message: { type: string }) => Promise<unknown>;
  } = {},
) {
  const tab: StoredTab = {
    id: 1,
    url: 'https://example.com/',
    title: 'Example',
    active: options.active ?? true,
    groupId: -1,
    windowId: 1,
    discarded: options.discarded ?? false,
  };
  const clock = { value: options.now ?? 100 };
  const events: string[] = [];
  const cdpCalls: { tabId: number; method: string; params: unknown }[] = [];
  const completed: NavListener[] = [];
  const errored: NavListener[] = [];
  const emitCompleted = (): void => {
    for (const listener of completed.slice()) {
      listener({ tabId: 1, frameId: 0, url: tab.url });
    }
  };
  const reply = options.sendMessage ?? (async () => ({ ok: true, text: 'hello from the page' }));
  const chromeApi = {
    tabs: {
      create: async () => ({ ...tab }),
      get: async () => ({ ...tab }),
      query: async () => [{ ...tab }],
      group: async () => {
        tab.groupId = 10;
        return 10;
      },
      update: async () => ({ ...tab }),
      reload: async () => {
        events.push('reload');
        tab.discarded = false;
        emitCompleted();
      },
      sendMessage: async (tabId: number, message: { type: string }) => {
        events.push(`sendMessage:${message.type}`);
        return reply(tabId, message);
      },
    },
    tabGroups: {
      update: async () => undefined,
    },
    webNavigation: {
      onCompleted: {
        addListener: (listener: NavListener): void => {
          completed.push(listener);
        },
        removeListener: (listener: NavListener): void => {
          const index = completed.indexOf(listener);
          if (index >= 0) {
            completed.splice(index, 1);
          }
        },
      },
      onErrorOccurred: {
        addListener: (listener: NavListener): void => {
          errored.push(listener);
        },
        removeListener: (listener: NavListener): void => {
          const index = errored.indexOf(listener);
          if (index >= 0) {
            errored.splice(index, 1);
          }
        },
      },
    },
    storage: { local: { get: async () => ({}), set: async () => undefined } },
    debugger: {
      attach: async () => undefined,
      detach: async () => undefined,
      onEvent: {
        addListener: (_listener: unknown): void => undefined,
      },
      sendCommand: async (
        target: { tabId?: number },
        method: string,
        params?: Record<string, unknown>,
      ) => {
        cdpCalls.push({ tabId: target.tabId ?? -1, method, params });
        if (method === 'Page.setWebLifecycleState') {
          events.push(`cdp:${method}`);
          if (options.failWake === true) {
            throw new Error('Cannot set web lifecycle state');
          }
        }
        return { result: { type: 'string', value: 'ok' } };
      },
    },
  };
  const cdp = new CdpManager({ chromeApi, idleTimeoutMs: 0 });
  const tabGroups = new TabGroupManager({ chromeApi });
  const approvals = new ApprovalManager({ chromeApi, timeoutMs: 30 });
  const dispatcher = new ToolDispatcher({
    cdp,
    tabGroups,
    approvals,
    chromeApi,
    now: () => clock.value,
  });
  await approvals.setYoloMode(true);
  await tabGroups.tabsCreate('s', tab.url, true, { agentName: 'codex' });
  events.length = 0;
  const call = (tool: ToolName, args: Record<string, unknown>) =>
    dispatcher.dispatch({
      type: 'tool_call',
      id: 'c',
      sessionId: 's',
      agentName: 'codex',
      tool,
      args,
    });
  const dispose = (): void => {
    cdp.dispose();
    tabGroups.dispose();
    approvals.dispose();
  };
  const wakes = (): { tabId: number; method: string; params: unknown }[] =>
    cdpCalls.filter((entry) => entry.method === 'Page.setWebLifecycleState');
  return { call, events, tab, clock, cdpCalls, wakes, dispose };
}

describe('discarded tabs and unanswered pages', () => {
  let page: Awaited<ReturnType<typeof setupDispatcher>> | undefined;

  afterEach(() => {
    vi.useRealTimers();
    page?.dispose();
    page = undefined;
  });

  it('reloads a discarded tab before the content call, then succeeds', async () => {
    page = await setupDispatcher({ discarded: true });

    const result = await page.call('get_page_text', { tabId: 1 });

    expect(result.ok).toBe(true);
    expect(JSON.stringify(result.result)).toContain('hello from the page');
    expect(page.events).toEqual(['reload', 'sendMessage:get_page_text']);
    expect(page.tab.discarded).toBe(false);
  });

  it('does not reload a tab that is not discarded', async () => {
    page = await setupDispatcher({ discarded: false });

    const result = await page.call('get_page_text', { tabId: 1 });

    expect(result.ok).toBe(true);
    expect(page.events).toEqual(['sendMessage:get_page_text']);
  });

  it('fails a content call that never answers, even after the wake retry', async () => {
    page = await setupDispatcher({
      sendMessage: async () => new Promise<unknown>(() => undefined),
    });
    vi.useFakeTimers();

    const pending = page.call('get_page_text', { tabId: 1 });
    let settled = false;
    void pending.then(() => {
      settled = true;
      return settled;
    });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toBe(false);

    // At 20 s the wake retry starts; it may wait another 10 s.
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(settled).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({
      code: TabPilotErrorCode.CDP_ERROR,
      message: 'The page did not answer in 20 s (it may be frozen, discarded or still loading)',
      nextStep: 'Call navigate with direction reload, then retry',
    });
  });

  it('swallows a late rejection after the timeouts', async () => {
    page = await setupDispatcher({
      sendMessage: async () =>
        new Promise<unknown>((_resolve, reject) => {
          setTimeout(() => reject(new Error('late failure')), 21_000);
        }),
    });
    vi.useFakeTimers();

    const pending = page.call('get_page_text', { tabId: 1 });
    // 20 s to the first timeout, then the wake retry gets another 10 s.
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('The page did not answer in 20 s');

    // The rejections land after the timeouts; they must not crash the run.
    await vi.advanceTimersByTimeAsync(15_000);
    await Promise.resolve();
  });

  it('wakes a background tab before the content call', async () => {
    page = await setupDispatcher({ active: false });

    const result = await page.call('get_page_text', { tabId: 1 });

    expect(result.ok).toBe(true);
    expect(JSON.stringify(result.result)).toContain('hello from the page');
    expect(page.events).toEqual(['cdp:Page.setWebLifecycleState', 'sendMessage:get_page_text']);
    expect(page.wakes()).toEqual([
      { tabId: 1, method: 'Page.setWebLifecycleState', params: { state: 'active' } },
    ]);
  });

  it('does not wake the active tab', async () => {
    page = await setupDispatcher({ active: true });

    const result = await page.call('get_page_text', { tabId: 1 });

    expect(result.ok).toBe(true);
    expect(page.events).toEqual(['sendMessage:get_page_text']);
    expect(page.wakes()).toEqual([]);
  });

  it('wakes a background tab at most once per 5 s', async () => {
    page = await setupDispatcher({ active: false, now: 100 });

    await page.call('get_page_text', { tabId: 1 });
    expect(page.wakes()).toHaveLength(1);

    await page.call('get_page_text', { tabId: 1 });
    expect(page.wakes()).toHaveLength(1);

    page.clock.value = 100 + 4_999;
    await page.call('get_page_text', { tabId: 1 });
    expect(page.wakes()).toHaveLength(1);

    page.clock.value = 100 + 5_000;
    await page.call('get_page_text', { tabId: 1 });
    expect(page.wakes()).toHaveLength(2);
  });

  it('wakes and retries once when a content call times out, then succeeds', async () => {
    let attempts = 0;
    page = await setupDispatcher({
      active: false,
      sendMessage: async () => {
        attempts += 1;
        if (attempts === 1) {
          return new Promise<unknown>(() => undefined);
        }
        return { ok: true, text: 'hello from the page' };
      },
    });
    vi.useFakeTimers();

    const pending = page.call('get_page_text', { tabId: 1 });
    await vi.advanceTimersByTimeAsync(20_000);
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(JSON.stringify(result.result)).toContain('hello from the page');
    expect(attempts).toBe(2);
    // Once before the call, once for the retry after the timeout.
    expect(page.wakes()).toHaveLength(2);
    expect(page.events).toEqual([
      'cdp:Page.setWebLifecycleState',
      'sendMessage:get_page_text',
      'cdp:Page.setWebLifecycleState',
      'sendMessage:get_page_text',
    ]);
  });

  it('does not break the call when waking fails', async () => {
    page = await setupDispatcher({ active: false, failWake: true });

    const result = await page.call('get_page_text', { tabId: 1 });

    expect(result.ok).toBe(true);
    expect(JSON.stringify(result.result)).toContain('hello from the page');
    expect(page.wakes()).toHaveLength(1);
    expect(page.events).toEqual(['cdp:Page.setWebLifecycleState', 'sendMessage:get_page_text']);
  });
});
