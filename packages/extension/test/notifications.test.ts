import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TabPilotErrorCode } from '@tabpilot/protocol';

import { ApprovalManager, type PendingApprovalInfo } from '../src/background/approvals';
import { createBackgroundRuntime } from '../src/background/index';

interface CreatedNotification {
  id: string;
  options: Record<string, unknown>;
}

type WindowsMode = 'focused' | 'unfocused' | 'missing' | 'throws';

const ruleInput = {
  sessionId: 's',
  agentName: 'codex',
  origin: 'https://example.com',
  description: 'Do the thing',
};

/** Drain the fire-and-forget notification chain (`#notifyIfNeeded`). */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    // oxlint-disable-next-line no-await-in-loop -- drain microtasks until the notify chain settles
    await Promise.resolve();
  }
}

async function waitForPending(manager: ApprovalManager): Promise<PendingApprovalInfo> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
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

describe('approval notifications', () => {
  const managers: ApprovalManager[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const manager of managers) {
      manager.dispose();
    }
    managers.length = 0;
  });

  function setup(options: { timeoutMs?: number; windows?: WindowsMode } = {}) {
    const created: CreatedNotification[] = [];
    const cleared: string[] = [];
    const chromeApi: Record<string, unknown> = {
      storage: { local: { get: async () => ({}), set: async () => undefined } },
      notifications: {
        create: (id: string, notificationOptions: Record<string, unknown>): void => {
          created.push({ id, options: notificationOptions });
        },
        clear: (id: string): void => {
          cleared.push(id);
        },
      },
    };
    const windows = options.windows ?? 'unfocused';
    if (windows !== 'missing') {
      chromeApi['windows'] = {
        getLastFocused: async (): Promise<{ focused: boolean }> => {
          if (windows === 'throws') {
            throw new Error('windows unavailable');
          }
          return { focused: windows === 'focused' };
        },
      };
    }
    const manager = new ApprovalManager({
      chromeApi,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    managers.push(manager);
    return { manager, created, cleared };
  }

  it('notifies when the panel is open but Chrome is unfocused', async () => {
    const { manager, created, cleared } = setup({ windows: 'unfocused' });
    manager.setPanelOpen(true);
    const promise = manager.requestRuleConfirmation(ruleInput);
    void promise.catch(() => undefined);
    const pending = await waitForPending(manager);
    await flushMicrotasks();
    expect(created.map((item) => item.id)).toEqual([`tabpilot-approval-${pending.id}`]);

    await manager.resolveApproval(pending.id, 'allow_once');
    await expect(promise).resolves.toBeUndefined();
    expect(cleared).toEqual([`tabpilot-approval-${pending.id}`]);
  });

  it('does not notify when the panel is open and Chrome is focused', async () => {
    const { manager, created } = setup({ windows: 'focused' });
    manager.setPanelOpen(true);
    const promise = manager.requestRuleConfirmation(ruleInput);
    void promise.catch(() => undefined);
    const pending = await waitForPending(manager);
    await flushMicrotasks();
    expect(created).toEqual([]);

    await manager.resolveApproval(pending.id, 'deny');
    await expect(promise).rejects.toMatchObject({ code: TabPilotErrorCode.POLICY_DENIED });
    await flushMicrotasks();
    expect(created).toEqual([]);
  });

  it('notifies when the panel is open and Chrome focus cannot be read', async () => {
    for (const windows of ['missing', 'throws'] as const) {
      const { manager, created } = setup({ windows });
      manager.setPanelOpen(true);
      const promise = manager.requestRuleConfirmation(ruleInput);
      void promise.catch(() => undefined);
      // oxlint-disable-next-line no-await-in-loop -- check both unreadable-focus variants
      const pending = await waitForPending(manager);
      // oxlint-disable-next-line no-await-in-loop -- drain the notify chain
      await flushMicrotasks();
      expect(created.map((item) => item.id)).toEqual([`tabpilot-approval-${pending.id}`]);
      // oxlint-disable-next-line no-await-in-loop -- settle before the next variant
      await manager.resolveApproval(pending.id, 'allow_once');
      // oxlint-disable-next-line no-await-in-loop -- settle before the next variant
      await promise;
    }
  });

  it('shows Allow once and Deny buttons for site, high-risk, rule and adopt approvals', async () => {
    const { manager, created } = setup();
    const starts: Array<() => Promise<unknown>> = [
      () => manager.checkOriginAccess('s', 'codex', 'https://site.example/'),
      () =>
        manager.requestHighRiskConfirmation({
          sessionId: 's',
          agentName: 'codex',
          origin: 'https://hr.example',
          description: 'Click Pay',
        }),
      () => manager.requestRuleConfirmation(ruleInput),
      () =>
        manager.requestAdoptApproval({
          sessionId: 's',
          agentName: 'codex',
          tabId: 3,
          url: 'https://adopt.example/page',
        }),
    ];
    for (const start of starts) {
      const promise = start();
      void promise.catch(() => undefined);
      // oxlint-disable-next-line no-await-in-loop -- one approval at a time
      const pending = await waitForPending(manager);
      // oxlint-disable-next-line no-await-in-loop -- drain the notify chain
      await flushMicrotasks();
      const last = created[created.length - 1];
      expect(last?.id).toBe(`tabpilot-approval-${pending.id}`);
      expect(last?.options['buttons']).toEqual([{ title: 'Allow once' }, { title: 'Deny' }]);
      expect(last?.options['requireInteraction']).toBe(true);
      expect(last?.options['priority']).toBe(2);
      // oxlint-disable-next-line no-await-in-loop -- settle before the next kind
      await manager.resolveApproval(pending.id, 'allow_once');
      // oxlint-disable-next-line no-await-in-loop -- settle before the next kind
      await promise;
    }
    expect(created).toHaveLength(4);
  });

  it("shows an I'm done button for handoffs and resolves from it", async () => {
    const { manager, created } = setup();
    const promise = manager.requestHandoff(
      {
        sessionId: 's',
        agentName: 'codex',
        origin: 'https://example.com',
        description: 'Log in, please',
      },
      0,
      () => undefined,
    );
    void promise.catch(() => undefined);
    const pending = await waitForPending(manager);
    await flushMicrotasks();
    expect(created).toHaveLength(1);
    expect(created[0]?.options['buttons']).toEqual([{ title: "I'm done" }]);
    expect(created[0]?.options['title']).toBe('Your agent needs you');

    expect(await manager.handleNotificationButton(`tabpilot-approval-${pending.id}`, 0)).toBe(true);
    await expect(promise).resolves.toBeUndefined();
    expect(manager.approvalForNotification(`tabpilot-approval-${pending.id}`)).toBeUndefined();
  });

  it('resolves allow from the Allow once button and deny from the Deny button', async () => {
    const { manager, cleared } = setup();

    const highRisk = manager.requestHighRiskConfirmation({
      sessionId: 's',
      agentName: 'codex',
      origin: 'https://hr.example',
      description: 'Click Pay',
    });
    void highRisk.catch(() => undefined);
    const first = await waitForPending(manager);
    await flushMicrotasks();
    const notificationId = `tabpilot-approval-${first.id}`;
    const info = manager.approvalForNotification(notificationId);
    expect(info).toMatchObject({ id: first.id, kind: 'high_risk' });
    expect(info).not.toBe(first);
    expect(await manager.handleNotificationButton(notificationId, 0)).toBe(true);
    await expect(highRisk).resolves.toBeUndefined();
    expect(cleared).toContain(notificationId);

    const rule = manager.requestRuleConfirmation(ruleInput);
    void rule.catch(() => undefined);
    const second = await waitForPending(manager);
    expect(await manager.handleNotificationButton(`tabpilot-approval-${second.id}`, 1)).toBe(true);
    await expect(rule).rejects.toMatchObject({ code: TabPilotErrorCode.POLICY_DENIED });

    // Unknown notifications and buttons settle nothing.
    expect(manager.approvalForNotification('tabpilot-approval-missing')).toBeUndefined();
    expect(manager.approvalForNotification('something-else')).toBeUndefined();
    expect(await manager.handleNotificationButton('tabpilot-approval-missing', 0)).toBe(false);
    const third = manager.requestRuleConfirmation(ruleInput);
    void third.catch(() => undefined);
    const pendingThird = await waitForPending(manager);
    expect(
      await manager.handleNotificationButton(`tabpilot-approval-${pendingThird.id}`, 2),
    ).toBe(false);
    expect(manager.listPending().map((item) => item.id)).toContain(pendingThird.id);
    await manager.resolveApproval(pendingThird.id, 'allow_once');
    await expect(third).resolves.toBeUndefined();
  });

  it('clears the notification when the approval times out', async () => {
    const { manager, created, cleared } = setup({ timeoutMs: 5_000 });
    const promise = manager.checkOriginAccess('s', 'codex', 'https://slow.example/');
    const outcome = promise.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const pending = await waitForPending(manager);
    await flushMicrotasks();
    expect(created.map((item) => item.id)).toEqual([`tabpilot-approval-${pending.id}`]);

    await vi.advanceTimersByTimeAsync(5_000);
    const result = await outcome;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({ code: TabPilotErrorCode.APPROVAL_TIMEOUT });
    }
    expect(cleared).toEqual([`tabpilot-approval-${pending.id}`]);
    expect(manager.listPending()).toEqual([]);
  });

  it('re-shows the notification after 60 s and again 15 s before the timeout', async () => {
    const { manager, created } = setup({ timeoutMs: 120_000 });
    const promise = manager.requestRuleConfirmation(ruleInput);
    void promise.catch(() => undefined);
    const pending = await waitForPending(manager);
    await flushMicrotasks();
    const notificationId = `tabpilot-approval-${pending.id}`;
    expect(created.map((item) => item.id)).toEqual([notificationId]);
    expect(created[0]?.options['title']).toBe('TabPilot needs your approval');

    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(created.map((item) => item.id)).toEqual([notificationId, notificationId]);
    expect(created[1]?.options['title']).toBe('Still waiting: TabPilot needs your approval');

    // 105 s in: 15 s before the 120 s timeout.
    await vi.advanceTimersByTimeAsync(45_000);
    await flushMicrotasks();
    expect(created.map((item) => item.id)).toEqual([notificationId, notificationId, notificationId]);
    expect(created[2]?.options['title']).toBe('Still waiting: TabPilot needs your approval');

    await manager.resolveApproval(pending.id, 'allow_once');
    await expect(promise).resolves.toBeUndefined();
  });

  it('reminds after 60 s when the approval has no timeout', async () => {
    const { manager, created } = setup();
    const promise = manager.requestHandoff(
      {
        sessionId: 's',
        agentName: 'codex',
        origin: 'https://example.com',
        description: 'Log in, please',
      },
      0,
      () => undefined,
    );
    void promise.catch(() => undefined);
    const pending = await waitForPending(manager);
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(60_000);
    await flushMicrotasks();
    expect(created).toHaveLength(2);
    expect(created[1]?.id).toBe(`tabpilot-approval-${pending.id}`);
    expect(created[1]?.options['title']).toBe('Still waiting: Your agent needs you');

    await manager.resolveApproval(pending.id, 'allow_once');
    await expect(promise).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(created).toHaveLength(2);
  });

  it('stops reminding after the approval is resolved', async () => {
    const { manager, created, cleared } = setup({ timeoutMs: 120_000 });
    const promise = manager.requestRuleConfirmation(ruleInput);
    void promise.catch(() => undefined);
    const pending = await waitForPending(manager);
    await flushMicrotasks();
    expect(created).toHaveLength(1);

    await manager.resolveApproval(pending.id, 'allow_once');
    await expect(promise).resolves.toBeUndefined();
    expect(cleared).toEqual([`tabpilot-approval-${pending.id}`]);

    await vi.advanceTimersByTimeAsync(300_000);
    await flushMicrotasks();
    expect(created).toHaveLength(1);
    expect(manager.listPending()).toEqual([]);
  });
});

describe('openApprovalFromNotification', () => {
  function setupRuntime(options: { sidePanelRejects?: boolean } = {}) {
    const cleared: string[] = [];
    const tabGets: number[] = [];
    const tabUpdates: Array<{ tabId: number; props: { active?: boolean } }> = [];
    const windowUpdates: Array<{ windowId: number; props: { focused?: boolean } }> = [];
    const sidePanelOpens: Array<{ windowId?: number; tabId?: number }> = [];
    const chromeApi = {
      storage: { local: { get: async () => ({}), set: async () => undefined } },
      runtime: { sendMessage: async () => undefined },
      notifications: {
        create: () => undefined,
        clear: (id: string): void => {
          cleared.push(id);
        },
        onClicked: { addListener: () => undefined },
        onButtonClicked: { addListener: () => undefined },
      },
      tabs: {
        get: async (tabId: number): Promise<{ id: number; windowId: number }> => {
          tabGets.push(tabId);
          return { id: tabId, windowId: 42 };
        },
        update: async (
          tabId: number,
          props: { active?: boolean },
        ): Promise<Record<string, never>> => {
          tabUpdates.push({ tabId, props });
          return {};
        },
      },
      windows: {
        getLastFocused: async (): Promise<{ id: number }> => ({ id: 42 }),
        update: async (
          windowId: number,
          props: { focused?: boolean },
        ): Promise<Record<string, never>> => {
          windowUpdates.push({ windowId, props });
          return {};
        },
      },
      sidePanel: {
        open: async (openOptions: { windowId?: number; tabId?: number }): Promise<void> => {
          sidePanelOpens.push(openOptions);
          if (options.sidePanelRejects === true) {
            throw new Error('sidePanel.open requires a user gesture');
          }
        },
      },
    };
    const runtime = createBackgroundRuntime({ chromeApi, logger: () => undefined });
    return { runtime, cleared, tabGets, tabUpdates, windowUpdates, sidePanelOpens };
  }

  async function queueAdoption(runtime: ReturnType<typeof setupRuntime>['runtime']) {
    const promise = runtime.approvals.requestAdoptApproval({
      sessionId: 's',
      agentName: 'codex',
      tabId: 7,
      url: 'https://adopt.example/page',
    });
    void promise.catch(() => undefined);
    const pending = await waitForPending(runtime.approvals);
    return { promise, pending };
  }

  it('focuses the approval tab window, activates the tab and opens the side panel', async () => {
    const { runtime, tabGets, tabUpdates, windowUpdates, sidePanelOpens } = setupRuntime();
    const { promise, pending } = await queueAdoption(runtime);
    expect(pending.tabId).toBe(7);

    await runtime.openApprovalFromNotification(`tabpilot-approval-${pending.id}`);

    expect(tabGets).toEqual([7]);
    expect(windowUpdates).toEqual([{ windowId: 42, props: { focused: true } }]);
    expect(tabUpdates).toEqual([{ tabId: 7, props: { active: true } }]);
    expect(sidePanelOpens).toEqual([{ windowId: 42 }]);
    expect(runtime.approvals.panelOpen).toBe(true);

    await runtime.approvals.resolveApproval(pending.id, 'allow_once');
    await promise;
    runtime.dispose();
  });

  it('still focuses and does not throw when sidePanel.open rejects', async () => {
    const { runtime, tabUpdates, windowUpdates, sidePanelOpens } = setupRuntime({
      sidePanelRejects: true,
    });
    const { promise, pending } = await queueAdoption(runtime);

    await expect(
      runtime.openApprovalFromNotification(`tabpilot-approval-${pending.id}`),
    ).resolves.toBeUndefined();

    expect(windowUpdates).toEqual([{ windowId: 42, props: { focused: true } }]);
    expect(tabUpdates).toEqual([{ tabId: 7, props: { active: true } }]);
    expect(sidePanelOpens).toEqual([{ windowId: 42 }]);

    await runtime.approvals.resolveApproval(pending.id, 'allow_once');
    await promise;
    runtime.dispose();
  });

  it('only clears the notification for an unknown id', async () => {
    const { runtime, cleared, tabUpdates, windowUpdates, sidePanelOpens } = setupRuntime();

    await runtime.openApprovalFromNotification('tabpilot-approval-missing');

    expect(cleared).toEqual(['tabpilot-approval-missing']);
    expect(windowUpdates).toEqual([]);
    expect(tabUpdates).toEqual([]);
    expect(sidePanelOpens).toEqual([]);

    runtime.dispose();
  });

  interface ThisBoundTabs {
    get(this: unknown, tabId: number): Promise<{ id: number; windowId: number }>;
    update(
      this: unknown,
      tabId: number,
      props: { active?: boolean },
    ): Promise<Record<string, never>>;
  }

  interface ThisBoundWindows {
    getLastFocused(this: unknown): Promise<{ id: number }>;
    update(
      this: unknown,
      windowId: number,
      props: { focused?: boolean },
    ): Promise<Record<string, never>>;
  }

  /**
   * Real `chrome.*` methods throw "Illegal invocation" when called without
   * their object as `this`, so these fakes do the same.
   */
  function setupThisBoundRuntime() {
    const calls: string[] = [];
    const sidePanelOpens: Array<{ windowId?: number; tabId?: number }> = [];

    const tabs: ThisBoundTabs = {
      get(this: unknown, tabId: number): Promise<{ id: number; windowId: number }> {
        if (this !== tabs) {
          throw new TypeError('Illegal invocation');
        }
        calls.push(`tabs.get(${tabId})`);
        return Promise.resolve({ id: tabId, windowId: 42 });
      },
      update(
        this: unknown,
        tabId: number,
        props: { active?: boolean },
      ): Promise<Record<string, never>> {
        if (this !== tabs) {
          throw new TypeError('Illegal invocation');
        }
        calls.push(`tabs.update(${tabId}, ${String(props.active)})`);
        return Promise.resolve({});
      },
    };
    const windows: ThisBoundWindows = {
      getLastFocused(this: unknown): Promise<{ id: number }> {
        if (this !== windows) {
          throw new TypeError('Illegal invocation');
        }
        calls.push('windows.getLastFocused()');
        return Promise.resolve({ id: 42 });
      },
      update(
        this: unknown,
        windowId: number,
        props: { focused?: boolean },
      ): Promise<Record<string, never>> {
        if (this !== windows) {
          throw new TypeError('Illegal invocation');
        }
        calls.push(`windows.update(${windowId}, ${String(props.focused)})`);
        return Promise.resolve({});
      },
    };
    const chromeApi = {
      storage: { local: { get: async () => ({}), set: async () => undefined } },
      runtime: { sendMessage: async () => undefined },
      notifications: {
        create: () => undefined,
        clear: () => undefined,
        onClicked: { addListener: () => undefined },
        onButtonClicked: { addListener: () => undefined },
      },
      tabs,
      windows,
      sidePanel: {
        open: async (openOptions: { windowId?: number; tabId?: number }): Promise<void> => {
          sidePanelOpens.push(openOptions);
        },
      },
    };
    const runtime = createBackgroundRuntime({ chromeApi, logger: () => undefined });
    return { runtime, calls, sidePanelOpens };
  }

  it('calls tabs and windows methods on their own objects when focusing an approval tab', async () => {
    const { runtime, calls, sidePanelOpens } = setupThisBoundRuntime();
    const { promise, pending } = await queueAdoption(runtime);

    await runtime.openApprovalFromNotification(`tabpilot-approval-${pending.id}`);

    expect(calls).toEqual(['tabs.get(7)', 'windows.update(42, true)', 'tabs.update(7, true)']);
    expect(sidePanelOpens).toEqual([{ windowId: 42 }]);
    expect(runtime.approvals.panelOpen).toBe(true);

    await runtime.approvals.resolveApproval(pending.id, 'allow_once');
    await promise;
    runtime.dispose();
  });

  it('calls windows methods on their own objects when focusing the last-focused window', async () => {
    const { runtime, calls, sidePanelOpens } = setupThisBoundRuntime();
    const promise = runtime.approvals.requestHighRiskConfirmation({
      sessionId: 's',
      agentName: 'codex',
      origin: 'https://hr.example',
      description: 'Click Pay',
    });
    void promise.catch(() => undefined);
    const pending = await waitForPending(runtime.approvals);
    expect(pending.tabId).toBeUndefined();

    await runtime.openApprovalFromNotification(`tabpilot-approval-${pending.id}`);

    expect(calls).toEqual(['windows.getLastFocused()', 'windows.update(42, true)']);
    expect(sidePanelOpens).toEqual([{ windowId: 42 }]);
    expect(runtime.approvals.panelOpen).toBe(true);

    await runtime.approvals.resolveApproval(pending.id, 'allow_once');
    await promise;
    runtime.dispose();
  });
});
