import { describe, expect, it, vi } from 'vitest';

import { TabPilotErrorCode, wrapUntrustedContent } from '@tabpilot/protocol';

import type { ApprovalManager } from '../src/background/approvals';
import { createBackgroundRuntime } from '../src/background/index';
import { TabGroupManager } from '../src/background/tab-groups';

interface StoredTab {
  id: number;
  url: string;
  title: string;
  active: boolean;
  groupId: number;
  windowId: number;
}

interface StoredWindow {
  id: number;
  type: string;
  focusedAt: number;
}

function createWorld() {
  const tabs = new Map<number, StoredTab>();
  const windows: StoredWindow[] = [
    { id: 1, type: 'normal', focusedAt: 1 },
    { id: 2, type: 'normal', focusedAt: 3 },
    { id: 4, type: 'popup', focusedAt: 4 },
    { id: 3, type: 'devtools', focusedAt: 5 },
  ];
  let nextId = 1;
  const groupCalls: number[][] = [];

  function add(partial: {
    url: string;
    title?: string;
    windowId?: number;
    active?: boolean;
    groupId?: number;
  }): StoredTab {
    const windowId = partial.windowId ?? 2;
    const active = partial.active ?? false;
    if (active) {
      for (const tab of tabs.values()) {
        if (tab.windowId === windowId) {
          tab.active = false;
        }
      }
    }
    const tab: StoredTab = {
      id: nextId,
      url: partial.url,
      title: partial.title ?? '',
      active,
      groupId: partial.groupId ?? -1,
      windowId,
    };
    nextId += 1;
    tabs.set(tab.id, tab);
    return tab;
  }

  const chromeApi = {
    tabs: {
      async create(props: { url?: string; active?: boolean; windowId?: number }): Promise<StoredTab> {
        return add({
          url: props.url ?? '',
          title: 'New tab',
          windowId: props.windowId ?? 1,
          active: props.active ?? true,
        });
      },
      async get(tabId: number): Promise<StoredTab> {
        const tab = tabs.get(tabId);
        if (tab === undefined) {
          throw new Error(`no tab ${tabId}`);
        }
        return { ...tab };
      },
      async query(info: {
        groupId?: number;
        windowId?: number;
        active?: boolean;
      }): Promise<StoredTab[]> {
        return [...tabs.values()]
          .filter((tab) => info.groupId === undefined || tab.groupId === info.groupId)
          .filter((tab) => info.windowId === undefined || tab.windowId === info.windowId)
          .filter((tab) => info.active !== true || tab.active)
          .map((tab) => ({
            id: tab.id,
            url: tab.url,
            title: tab.title,
            active: tab.active,
            groupId: tab.groupId,
            windowId: tab.windowId,
          }));
      },
      async remove(tabId: number): Promise<void> {
        tabs.delete(tabId);
      },
      async group(options: { tabIds: number[]; groupId?: number }): Promise<number> {
        const groupId = options.groupId ?? 100 + groupCalls.length;
        groupCalls.push([...options.tabIds]);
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
      async update(): Promise<void> {
        return undefined;
      },
    },
    windows: {
      async getLastFocused(query?: { windowTypes?: readonly string[] }): Promise<{ id?: number }> {
        const types = query?.windowTypes;
        const pool = windows
          .filter((window) => types === undefined || types.includes(window.type))
          .toSorted((left, right) => right.focusedAt - left.focusedAt);
        const winner = pool[0];
        return winner === undefined ? {} : { id: winner.id };
      },
    },
  };

  return { chromeApi, add, tabs, groupCalls };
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

describe('tabs_adopt selectors', () => {
  it('selects the focused tab of the last-focused normal window', async () => {
    const world = createWorld();
    world.add({ url: 'https://old.example/', title: 'Old', windowId: 1, active: true });
    world.add({ url: 'https://popup.example/', title: 'Popup', windowId: 4, active: true });
    world.add({ url: 'chrome://inspect', title: 'Inspect', windowId: 3, active: true });
    const front = world.add({
      url: 'https://front.example/now',
      title: 'Front',
      windowId: 2,
      active: true,
    });
    world.add({
      url: 'https://front.example/background',
      title: 'Behind',
      windowId: 2,
      active: false,
    });

    const groups = new TabGroupManager({ chromeApi: world.chromeApi });
    await expect(groups.resolveAdopt({ active: true })).resolves.toEqual({
      kind: 'tab',
      tab: { tabId: front.id, url: front.url, title: 'Front' },
    });
    expect(world.groupCalls).toEqual([]);
    groups.dispose();
  });

  it('matches one url, narrows with title, and refuses zero or several matches', async () => {
    const world = createWorld();
    const guide = world.add({
      url: 'https://Example.com/Docs/guide',
      title: 'API Guide',
      windowId: 2,
      active: true,
    });
    const other = world.add({
      url: 'https://example.com/docs/other',
      title: 'Other notes',
      windowId: 1,
      active: true,
    });
    const groups = new TabGroupManager({ chromeApi: world.chromeApi });

    await expect(groups.resolveAdopt({ url: 'example.com/docs', title: 'guide' })).resolves.toEqual({
      kind: 'tab',
      tab: { tabId: guide.id, url: guide.url, title: 'API Guide' },
    });

    const many = await groups.resolveAdopt({ url: 'EXAMPLE.com/docs' });
    expect(many).toEqual({
      kind: 'ambiguous',
      candidates: [
        { tabId: guide.id, url: guide.url, title: 'API Guide' },
        { tabId: other.id, url: other.url, title: 'Other notes' },
      ],
    });
    expect(world.groupCalls).toEqual([]);

    await expect(groups.resolveAdopt({ url: 'missing.example' })).rejects.toMatchObject({
      code: TabPilotErrorCode.INVALID_ARGS,
      nextStep: 'Grouped TabPilot tabs and chrome://, extension, and Web Store pages are skipped. Pass one tabId, or active: true for the focused tab.',
    });
    groups.dispose();
  });

  it('skips TabPilot groups, chrome pages and the Web Store, and still sees a user group', async () => {
    const world = createWorld();
    const groups = new TabGroupManager({ chromeApi: world.chromeApi });
    const owned = await groups.tabsCreate('sess_a3f', 'https://docs.example/owned', true, {
      agentName: 'codex',
    });
    world.add({ url: 'chrome://settings/docs.example', title: 'Settings', windowId: 1 });
    world.add({
      url: 'chrome-extension://abcdef/docs.example.html',
      title: 'Extension',
      windowId: 1,
    });
    world.add({
      url: 'https://chromewebstore.google.com/detail/docs.example',
      title: 'Store',
      windowId: 1,
    });
    world.add({
      url: 'https://chrome.google.com/webstore/detail/docs.example',
      title: 'Old store',
      windowId: 1,
    });
    const userGrouped = world.add({
      url: 'https://docs.example/user-group',
      title: 'Mine',
      windowId: 1,
      groupId: 77,
    });

    await expect(groups.resolveAdopt({ url: 'docs.example' })).resolves.toEqual({
      kind: 'tab',
      tab: { tabId: userGrouped.id, url: userGrouped.url, title: 'Mine' },
    });

    world.tabs.delete(userGrouped.id);
    await expect(groups.resolveAdopt({ url: 'docs.example' })).rejects.toMatchObject({
      code: TabPilotErrorCode.INVALID_ARGS,
    });
    expect((await groups.tabsContext('sess_a3f')).tabs.map((tab) => tab.tabId)).toEqual([
      owned.tabId,
    ]);
    groups.dispose();
  });
});

describe('tabs_adopt approval and side-panel share', () => {
  it('still asks for adopt approval on a single url or active match, then lists the tab', async () => {
    const world = createWorld();
    const docs = world.add({
      url: 'https://docs.example/guide',
      title: 'Guide',
      windowId: 2,
      active: true,
    });
    const runtime = createBackgroundRuntime({
      chromeApi: world.chromeApi,
      logger: () => undefined,
    });
    const spy = vi.spyOn(runtime.approvals, 'requestAdoptApproval');

    const pendingPromise = runtime.tools.dispatch({
      type: 'tool_call',
      id: 'adopt-url',
      sessionId: 'sess_share',
      agentName: 'codex',
      tool: 'tabs_adopt',
      args: { url: 'docs.example' },
    });
    const pending = await waitForPending(runtime.approvals);
    expect(pending.kind).toBe('adopt');
    expect(pending.tool).toBe('tabs_adopt');
    expect(spy).toHaveBeenCalledOnce();
    expect(world.tabs.get(docs.id)?.groupId).toBe(-1);

    await runtime.approvals.resolveApproval(pending.id, 'allow_once');
    const adopted = await pendingPromise;
    expect(adopted.ok).toBe(true);
    expect(adopted['_meta']).toMatchObject({ untrusted: false });
    expect(adopted.result).toMatchObject({ tabId: docs.id, url: docs.url, title: 'Guide' });
    expect((await runtime.tabGroups.tabsContext('sess_share')).tabs.map((tab) => tab.tabId)).toEqual([
      docs.id,
    ]);

    const activePromise = runtime.tools.dispatch({
      type: 'tool_call',
      id: 'adopt-active',
      sessionId: 'sess_other',
      agentName: 'cursor',
      tool: 'tabs_adopt',
      args: { active: true },
    });
    const activePending = await waitForPending(runtime.approvals);
    expect(activePending.kind).toBe('adopt');
    expect(activePending.sessionId).toBe('sess_other');
    await runtime.approvals.resolveApproval(activePending.id, 'deny');
    const denied = await activePromise;
    expect(denied.ok).toBe(false);
    expect(denied.error).toMatchObject({ code: TabPilotErrorCode.HIGH_RISK_DENIED });
    runtime.dispose();
  });

  it('does not adopt or ask when several urls match, and errors when none do', async () => {
    const world = createWorld();
    const first = world.add({ url: 'https://shop.example/a', title: 'Alpha', windowId: 2, active: true });
    const second = world.add({ url: 'https://shop.example/b', title: 'Beta', windowId: 1, active: true });
    const runtime = createBackgroundRuntime({
      chromeApi: world.chromeApi,
      logger: () => undefined,
    });
    const spy = vi.spyOn(runtime.approvals, 'requestAdoptApproval');

    const many = await runtime.tools.dispatch({
      type: 'tool_call',
      id: 'adopt-many',
      sessionId: 'sess_share',
      agentName: 'codex',
      tool: 'tabs_adopt',
      args: { url: 'shop.example' },
    });
    expect(many.ok).toBe(true);
    expect(many['_meta']).toMatchObject({ untrusted: true });
    expect(many.result).toMatchObject({
      adopted: false,
      message: 'several tabs match — call tabs_adopt again with one tabId',
    });
    expect(many.result).toMatchObject({
      candidates: [
        {
          tabId: first.id,
          title: wrapUntrustedContent('Alpha'),
          url: wrapUntrustedContent(first.url),
        },
        {
          tabId: second.id,
          title: wrapUntrustedContent('Beta'),
          url: wrapUntrustedContent(second.url),
        },
      ],
    });
    expect(spy).not.toHaveBeenCalled();
    expect(runtime.approvals.listPending()).toEqual([]);
    expect(world.tabs.get(first.id)?.groupId).toBe(-1);
    expect(world.groupCalls).toEqual([]);

    const none = await runtime.tools.dispatch({
      type: 'tool_call',
      id: 'adopt-none',
      sessionId: 'sess_share',
      agentName: 'codex',
      tool: 'tabs_adopt',
      args: { url: 'missing.example' },
    });
    expect(none.ok).toBe(false);
    expect(none.error).toMatchObject({
      code: TabPilotErrorCode.INVALID_ARGS,
    });
    expect(none.error?.message).toContain('no open tab matches');
    expect(none.error?.nextStep).toContain('tabId');
    expect(spy).not.toHaveBeenCalled();
    runtime.dispose();
  });

  it('shares the current tab from the side panel without an approval prompt', async () => {
    const world = createWorld();
    const page = world.add({
      url: 'https://docs.example/guide',
      title: 'Guide',
      windowId: 2,
      active: true,
    });
    const chromePage = world.add({
      url: 'chrome://settings',
      title: 'Settings',
      windowId: 1,
      active: true,
    });
    const runtime = createBackgroundRuntime({
      chromeApi: world.chromeApi,
      logger: () => undefined,
    });
    const spy = vi.spyOn(runtime.approvals, 'requestAdoptApproval');
    runtime.tabGroups.registerSession('sess_a3f', { agentName: 'cursor' });
    runtime.tabGroups.registerSession('sess_b91', { agentName: 'codex' });

    const state = await runtime.handlePanelMessage({ type: 'get_state' });
    expect(state).toMatchObject({
      ok: true,
      state: {
        activeTab: {
          tabId: page.id,
          shareable: true,
          url: page.url,
        },
      },
    });

    const shared = await runtime.handlePanelMessage({
      type: 'share_tab',
      sessionId: 'sess_a3f',
      tabId: page.id,
    });
    expect(shared).toMatchObject({
      ok: true,
      tabId: page.id,
      sessionId: 'sess_a3f',
      url: page.url,
    });
    expect(spy).not.toHaveBeenCalled();
    expect(runtime.approvals.listPending()).toEqual([]);
    expect((await runtime.tabGroups.tabsContext('sess_a3f')).tabs.map((tab) => tab.tabId)).toEqual([
      page.id,
    ]);

    const again = await runtime.handlePanelMessage({
      type: 'share_tab',
      sessionId: 'sess_b91',
      tabId: page.id,
    });
    expect(again).toMatchObject({ ok: false });
    expect(String((again as { error?: string }).error)).toContain('already in a TabPilot group');
    expect((await runtime.tabGroups.tabsContext('sess_b91')).tabs).toEqual([]);
    expect((await runtime.tabGroups.tabsContext('sess_a3f')).tabs.map((tab) => tab.tabId)).toEqual([
      page.id,
    ]);

    const blocked = await runtime.handlePanelMessage({
      type: 'share_tab',
      sessionId: 'sess_b91',
      tabId: chromePage.id,
    });
    expect(blocked).toMatchObject({ ok: false });
    expect(String((blocked as { error?: string }).error)).toContain('Chrome pages');
    expect(spy).not.toHaveBeenCalled();

    const focused = world.add({
      url: 'https://notes.example/today',
      title: 'Today',
      windowId: 2,
      active: true,
    });
    const fromFocus = await runtime.handlePanelMessage({
      type: 'share_tab',
      sessionId: 'sess_b91',
    });
    expect(fromFocus).toMatchObject({ ok: true, tabId: focused.id, sessionId: 'sess_b91' });
    expect((await runtime.tabGroups.tabsContext('sess_b91')).tabs.map((tab) => tab.tabId)).toEqual([
      focused.id,
    ]);
    expect(spy).not.toHaveBeenCalled();
    runtime.dispose();
  });
});
