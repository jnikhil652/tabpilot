/**
 * MV3 background service-worker entrypoint.
 *
 * Wires the five background pieces together and exposes the small IPC surface
 * the side panel uses:
 *
 * - `NativePortClient` ⇄ `tabpilot host` (`tool_call` in, `tool_result` out)
 * - `ToolDispatcher` executes the call against CDP, tab groups and approvals
 * - `chrome.commands` — `toggle-sidepanel`, `stop-all-agents`
 * - `chrome.runtime.onMessage` — get state, resolve an approval, toggle the
 *   kill switch, pin a session, share the current tab, update settings,
 *   update the browser alias
 *
 * Every Chrome API access is guarded, so importing this module in Node/Vitest
 * is a no-op until `createBackgroundRuntime` is called explicitly.
 */

import { BrowserAliasSchema, TabPilotErrorCode } from '@tabpilot/protocol';

import { ApprovalManager, type ApprovalDecision } from './approvals.js';
import { CdpManager } from './cdp.js';
import { NativePortClient, type NativePortStatus } from './native-port.js';
import {
  BrowserIdentityStore,
  type BrowserIdentitySnapshot,
} from './profile.js';
import {
  TabGroupManager,
  type ActiveTabShare,
  type SessionSummary,
} from './tab-groups.js';
import { RecordingManager, type RecordingState } from './recording.js';
import { ToolDispatcher } from './tools.js';

export const TOGGLE_SIDEPANEL_COMMAND = 'toggle-sidepanel';
export const STOP_ALL_AGENTS_COMMAND = 'stop-all-agents';
export const KILL_SWITCH_STORAGE_KEY = 'tabpilot.killSwitch';

export type KillSwitchReason = 'hotkey' | 'panel' | 'resume';

export interface BackgroundState {
  /** Set while the user records a tab by hand. */
  recording?: RecordingState;
  killSwitchActive: boolean;
  yoloMode: boolean;
  readOnly: boolean;
  replayShots: boolean;
  native: NativePortStatus;
  /** Immutable profile id and optional display alias, as last loaded/saved. */
  identity: BrowserIdentitySnapshot;
  sessions: SessionSummary[];
  pendingApprovals: ReturnType<ApprovalManager['listPending']>;
  attachedTabs: number[];
  /** Focused tab of the last-focused normal window, and whether it can be shared. */
  activeTab: ActiveTabShare;
}

export interface BackgroundRuntime {
  nativePort: NativePortClient;
  cdp: CdpManager;
  tabGroups: TabGroupManager;
  approvals: ApprovalManager;
  tools: ToolDispatcher;
  /** Connect native messaging, restore the kill switch and start keepalive. */
  start(): void;
  /** Tear down timers and the native port. */
  dispose(): void;
  applyKillSwitch(active: boolean, reason: KillSwitchReason): Promise<void>;
  toggleSidePanel(): Promise<void>;
  /** Bring Chrome forward for a clicked approval notification. */
  openApprovalFromNotification(notificationId: string): Promise<void>;
  getState(): Promise<BackgroundState>;
  /** Handle one side-panel runtime message; `undefined` when not ours. */
  handlePanelMessage(message: unknown, sender?: unknown): Promise<unknown> | undefined;
}

export interface BackgroundRuntimeOptions {
  chromeApi?: unknown;
  hostName?: string;
  browser?: string;
  profile?: string;
  extVersion?: string;
  logger?: (message: string) => void;
}

// ---------------------------------------------------------------------------
// Minimal Chrome surface
// ---------------------------------------------------------------------------

interface StorageAreaLike {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response: unknown) => void,
) => boolean | void;

interface ChromeLike {
  runtime?: {
    id?: string;
    onMessage?: { addListener(listener: MessageListener): void };
    onInstalled?: { addListener(listener: () => void): void };
    onStartup?: { addListener(listener: () => void): void };
    sendMessage?(message: unknown): Promise<unknown>;
  };
  commands?: { onCommand?: { addListener(listener: (command: string) => void): void } };
  sidePanel?: {
    open?(options: { windowId?: number; tabId?: number }): Promise<void>;
    setPanelBehavior?(options: { openPanelOnActionClick: boolean }): Promise<void>;
  };
  notifications?: {
    clear?(notificationId: string): Promise<unknown> | void;
    onClicked?: { addListener(listener: (notificationId: string) => void): void };
    onButtonClicked?: {
      addListener(listener: (notificationId: string, buttonIndex: number) => void): void;
    };
  };
  tabs?: {
    get?(tabId: number): Promise<{ id?: number; windowId?: number }>;
    update?(tabId: number, updateProperties: { active?: boolean }): Promise<unknown>;
  };
  windows?: {
    getLastFocused?(): Promise<{ id?: number }>;
    update?(windowId: number, updateProperties: { focused?: boolean }): Promise<unknown>;
  };
  storage?: { local?: StorageAreaLike };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function isDecision(value: unknown): value is ApprovalDecision {
  return (
    value === 'allow_once' ||
    value === 'allow_agent' ||
    value === 'always' ||
    value === 'block' ||
    value === 'deny'
  );
}

function isReason(value: unknown): value is KillSwitchReason {
  return value === 'hotkey' || value === 'panel' || value === 'resume';
}

// ---------------------------------------------------------------------------
// Runtime factory
// ---------------------------------------------------------------------------

export function createBackgroundRuntime(
  options: BackgroundRuntimeOptions = {},
): BackgroundRuntime {
  const chromeApi = options.chromeApi ?? (globalThis as { chrome?: unknown }).chrome;
  const chromeLike = (chromeApi as ChromeLike | undefined) ?? {};
  const logger =
    options.logger ?? ((message: string): void => void console.warn(`[tabpilot] ${message}`));

  const nativePort = new NativePortClient({
    chromeApi,
    logger,
    ...(options.hostName === undefined ? {} : { hostName: options.hostName }),
    ...(options.browser === undefined ? {} : { browser: options.browser }),
    ...(options.profile === undefined ? {} : { profile: options.profile }),
    ...(options.extVersion === undefined ? {} : { extVersion: options.extVersion }),
  });

  const cdp = new CdpManager({ chromeApi, logger });
  const tabGroups = new TabGroupManager({ chromeApi, logger });
  const approvals = new ApprovalManager({
    chromeApi,
    logger,
    onDecision: (info, decision) => {
      nativePort.sendEvent({
        type: 'event',
        event: 'audit',
        payload: {
          sessionId: info.sessionId,
          agent: info.agentName,
          tool: info.tool ?? 'approval',
          origin: info.origin,
          args: {},
          status: decision === 'deny' || decision === 'block' ? 'error' : 'ok',
          ts: new Date().toISOString(),
        },
      });
    },
  });
  const tools = new ToolDispatcher({ cdp, tabGroups, approvals, chromeApi, logger });

  // Identity is loaded from the same `chrome.storage.local` that already scopes
  // everything to this browser profile. It must resolve before the first
  // native connection, so the very first `hello` carries the persisted id.
  const identity = new BrowserIdentityStore({
    storage: chromeLike.storage?.local,
    logger,
  });

  const broadcast = (message: Record<string, unknown>): void => {
    const sendMessage = chromeLike.runtime?.sendMessage;
    if (sendMessage === undefined) {
      return;
    }
    try {
      const result = sendMessage(message);
      if (result instanceof Promise) {
        result.catch(() => {
          // No panel open.
        });
      }
    } catch {
      // Best effort.
    }
  };

  const applyKillSwitch = async (
    active: boolean,
    reason: KillSwitchReason,
    echoToHost = true,
  ): Promise<void> => {
    await tools.setKillSwitch(active);
    if (active) {
      approvals.cancelAll(
        TabPilotErrorCode.KILL_SWITCH_ACTIVE,
        'kill switch is on — resume from the side panel',
      );
    }

    const local = chromeLike.storage?.local;
    if (local !== undefined) {
      try {
        await local.set({ [KILL_SWITCH_STORAGE_KEY]: active });
      } catch (cause) {
        logger(`cannot persist the kill switch: ${messageOf(cause)}`);
      }
    }

    if (echoToHost) {
      nativePort.sendEvent({
        type: 'event',
        event: 'kill_switch',
        payload: { active, reason },
      });
    }

    broadcast({
      type: 'tabpilot_state',
      payload: { killSwitchActive: active, reason },
    });
  };

  nativePort.onToolCall(async (call) => {
    const result = await tools.dispatch(call);
    nativePort.sendToolResult(result);
  });

  nativePort.onEvent(async (event) => {
    if (event.event === 'kill_switch' && isRecord(event.payload)) {
      const active = asBoolean(event.payload['active']);
      const reason = isReason(event.payload['reason']) ? event.payload['reason'] : 'resume';
      if (active !== undefined) {
        await applyKillSwitch(active, reason, false);
      }
      return;
    }

    if (event.event === 'session_update' && isRecord(event.payload)) {
      const state = asString(event.payload['state']);
      const sessionId = asString(event.payload['sessionId']);
      if (sessionId === undefined) {
        return;
      }
      if (state === 'collapsed') {
        await tabGroups.endSession(sessionId);
      } else if (state === 'closed') {
        await tabGroups.closeSession(sessionId);
      }
    }
  });

  const recording = new RecordingManager({
    chromeApi: chromeLike,
    emit: (payload) =>
      nativePort.sendEvent({ type: 'event', event: 'recorded_action', payload }),
    onChange: (state) =>
      broadcast({ type: 'tabpilot_state', payload: { recording: state ?? null } }),
  });

  const getState = async (): Promise<BackgroundState> => {
    await Promise.all([identity.load(), approvals.init()]);
    const recordingNow = await recording.current();
    return {
      ...(recordingNow === undefined ? {} : { recording: recordingNow }),
      killSwitchActive: tools.killSwitchActive,
      yoloMode: approvals.yoloMode,
      readOnly: approvals.readOnly,
      replayShots: approvals.replayShots,
      native: nativePort.status,
      identity: identity.snapshot(),
      sessions: tabGroups.listSessions(),
      pendingApprovals: approvals.listPending(),
      attachedTabs: cdp.attachedTabIds(),
      activeTab: await tabGroups.activeTabShare(),
    };
  };

  const handlePanelMessage = (
    message: unknown,
    sender?: unknown,
  ): Promise<unknown> | undefined => {
    if (!isRecord(message)) {
      return undefined;
    }
    const type = asString(message['type']);
    switch (type) {
      case 'recorded_action': {
        const tab = isRecord(sender) && isRecord(sender['tab']) ? sender['tab'] : {};
        const tabId = typeof tab['id'] === 'number' ? tab['id'] : undefined;
        return recording.record(tabId, message).then(() => ({ ok: true }));
      }

      case 'record_start':
      case 'record_stop': {
        // Only the side panel may do this, never a page's content script.
        const from = isRecord(sender) ? (asString(sender['url']) ?? '') : '';
        if (!from.startsWith('chrome-extension://')) {
          return Promise.resolve({ ok: false, error: 'start recording from the side panel' });
        }
        const run = async (): Promise<unknown> => {
          if (type === 'record_stop') return { ok: true, recording: await recording.stop() };
          if (!nativePort.connected) throw new Error('TabPilot is not connected');
          const active = await tabGroups.activeTabShare();
          if (active.tabId === undefined || !/^https?:/.test(active.url ?? ''))
            throw new Error('open a web page first');
          return { ok: true, recording: await recording.start(active.tabId) };
        };
        return run().catch((cause: unknown) => ({ ok: false, error: messageOf(cause) }));
      }

      case 'get_state':
        return getState().then((state) => ({ ok: true, state }));

      case 'set_yolo_mode': {
        const enabled = asBoolean(message['enabled']);
        if (enabled === undefined) {
          return Promise.resolve({ ok: false, error: 'enabled is required' });
        }
        return approvals.setYoloMode(enabled).then(() => {
          broadcast({ type: 'tabpilot_state', payload: { yoloMode: enabled } });
          return { ok: true, yoloMode: enabled };
        }).catch((cause: unknown) => ({ ok: false, error: messageOf(cause) }));
      }

      case 'set_replay_shots':
      case 'set_read_only': {
        const enabled = asBoolean(message['enabled']);
        const from = isRecord(sender) ? (asString(sender['url']) ?? '') : '';
        if (enabled === undefined || !from.startsWith('chrome-extension://')) {
          return Promise.resolve({ ok: false, error: 'enabled is required' });
        }
        const change =
          type === 'set_read_only'
            ? approvals.setReadOnly(enabled)
            : approvals.setReplayShots(enabled);
        return change
          .then(() => ({ ok: true }))
          .catch((cause: unknown) => ({ ok: false, error: messageOf(cause) }));
      }

      case 'resolve_approval': {
        const id = asString(message['id']);
        const decision = message['decision'];
        if (id === undefined || !isDecision(decision)) {
          return Promise.resolve({ ok: false, error: 'id and decision are required' });
        }
        return approvals.resolveApproval(id, decision).then((resolved) => ({ ok: resolved }));
      }

      case 'toggle_kill_switch': {
        const requested = asBoolean(message['active']);
        const active = requested ?? !tools.killSwitchActive;
        const reason = isReason(message['reason']) ? message['reason'] : 'panel';
        return applyKillSwitch(active, reason).then(() => ({
          ok: true,
          killSwitchActive: active,
        }));
      }

      case 'pin_session': {
        const sessionId = asString(message['sessionId']);
        const pinned = asBoolean(message['pinned']) ?? true;
        if (sessionId === undefined) {
          return Promise.resolve({ ok: false, error: 'sessionId is required' });
        }
        return tabGroups
          .pinSession(sessionId, pinned)
          .then((result) => ({ ok: true, ...result }))
          .catch((cause: unknown) => ({ ok: false, error: messageOf(cause) }));
      }

      case 'end_session': {
        const sessionId = asString(message['sessionId']);
        if (sessionId === undefined) {
          return Promise.resolve({ ok: false, error: 'sessionId is required' });
        }
        return tabGroups
          .endSession(sessionId)
          .then((result) => ({ ok: true, ...result }))
          .catch((cause: unknown) => ({ ok: false, error: messageOf(cause) }));
      }

      case 'update_settings': {
        const settings = message['settings'];
        if (!isRecord(settings)) {
          return Promise.resolve({ ok: false, error: 'settings is required' });
        }
        const evalJs = isRecord(settings['evalJs']) ? settings['evalJs'] : {};
        const mapped: Record<string, boolean> = {};
        for (const [origin, allowed] of Object.entries(evalJs)) {
          if (typeof allowed === 'boolean') {
            mapped[origin] = allowed;
          }
        }
        return approvals
          .updateSettings({ evalJs: mapped })
          .then(() => ({ ok: true }))
          .catch((cause: unknown) => ({ ok: false, error: messageOf(cause) }));
      }

      case 'update_browser_alias': {
        // An empty string, null or an omitted value clears the alias. Any later
        // `hello` without `browserAlias` is treated as a clear by the host.
        const rawAlias = message['alias'];
        let alias: string | undefined;
        if (typeof rawAlias === 'string') {
          const trimmed = rawAlias.trim();
          alias = trimmed === '' ? undefined : trimmed;
        } else if (rawAlias !== undefined && rawAlias !== null) {
          return Promise.resolve({ ok: false, error: 'alias must be a string' });
        }
        if (alias !== undefined) {
          const parsed = BrowserAliasSchema.safeParse(alias);
          if (!parsed.success) {
            return Promise.resolve({
              ok: false,
              error:
                parsed.error.issues[0]?.message ??
                'browser alias must be 1–64 letters, digits, hyphens or underscores',
            });
          }
          alias = parsed.data;
        }
        return identity
          .setAlias(alias)
          .then((saved) => {
            nativePort.updateIdentity(saved);
            broadcast({
              type: 'tabpilot_state',
              payload: { browserAlias: saved.browserAlias ?? null },
            });
            return { ok: true, browserAlias: saved.browserAlias ?? null };
          })
          .catch((cause: unknown) => ({ ok: false, error: messageOf(cause) }));
      }

      case 'panel_visible': {
        approvals.setPanelOpen(asBoolean(message['visible']) ?? true);
        return Promise.resolve({ ok: true });
      }

      case 'share_tab': {
        // The user picked the session in the side panel, so this skips the
        // adopt approval an agent-initiated `tabs_adopt` still requires.
        const sessionId = asString(message['sessionId']);
        if (sessionId === undefined || sessionId.trim() === '') {
          return Promise.resolve({ ok: false, error: 'sessionId is required' });
        }
        const rawTabId = message['tabId'];
        let tabId: number | undefined;
        if (rawTabId !== undefined) {
          if (typeof rawTabId !== 'number' || !Number.isInteger(rawTabId) || rawTabId < 0) {
            return Promise.resolve({ ok: false, error: 'tabId must be a non-negative integer' });
          }
          tabId = rawTabId;
        }
        return tabGroups
          .shareTab(sessionId, tabId)
          .then((result) => ({ ok: true, ...result }))
          .catch((cause: unknown) => ({ ok: false, error: messageOf(cause) }));
      }

      default:
        return undefined;
    }
  };

  const toggleSidePanel = async (): Promise<void> => {
    const sidePanel = chromeLike.sidePanel;
    if (sidePanel?.open === undefined) {
      return;
    }
    try {
      const lastFocused = await chromeLike.windows?.getLastFocused?.();
      const windowId = lastFocused?.id;
      await sidePanel.open(windowId === undefined ? {} : { windowId });
      approvals.setPanelOpen(true);
    } catch (cause) {
      logger(`cannot open the side panel: ${messageOf(cause)}`);
    }
  };

  // The one place TabPilot deliberately brings Chrome to the front: the user
  // clicked the approval notification asking for it. Notification buttons
  // answer in place and never reach this path. Every step is best effort.
  const openApprovalFromNotification = async (notificationId: string): Promise<void> => {
    const info = approvals.approvalForNotification(notificationId);
    if (info === undefined) {
      try {
        await chromeLike.notifications?.clear?.(notificationId);
      } catch (cause) {
        logger(`cannot clear the approval notification: ${messageOf(cause)}`);
      }
      return;
    }

    const focusWindow = async (windowId: number): Promise<void> => {
      const windows = chromeLike.windows;
      if (windows === undefined || windows.update === undefined) {
        return;
      }
      try {
        await windows.update(windowId, { focused: true });
      } catch (cause) {
        logger(`cannot focus the approval window: ${messageOf(cause)}`);
      }
    };

    const openSidePanel = async (openOptions: {
      windowId?: number;
      tabId?: number;
    }): Promise<void> => {
      const sidePanel = chromeLike.sidePanel;
      if (sidePanel?.open === undefined) {
        return;
      }
      try {
        await sidePanel.open(openOptions);
        approvals.setPanelOpen(true);
      } catch (cause) {
        // `sidePanel.open` can reject without a user gesture. The window and
        // tab are already focused by then, so logging is all that is left.
        logger(`cannot open the side panel: ${messageOf(cause)}`);
      }
    };

    const tabId = info.tabId;
    if (typeof tabId === 'number') {
      const tabs = chromeLike.tabs;
      let windowId: number | undefined;
      if (tabs !== undefined && tabs.get !== undefined) {
        try {
          windowId = (await tabs.get(tabId))?.windowId;
        } catch (cause) {
          logger(`cannot read the approval tab: ${messageOf(cause)}`);
        }
      }
      if (windowId !== undefined) {
        await focusWindow(windowId);
      }
      if (tabs !== undefined && tabs.update !== undefined) {
        try {
          await tabs.update(tabId, { active: true });
        } catch (cause) {
          logger(`cannot activate the approval tab: ${messageOf(cause)}`);
        }
      }
      await openSidePanel(windowId === undefined ? { tabId } : { windowId });
      return;
    }

    let windowId: number | undefined;
    try {
      windowId = (await chromeLike.windows?.getLastFocused?.())?.id;
    } catch (cause) {
      logger(`cannot read the last-focused window: ${messageOf(cause)}`);
    }
    if (windowId !== undefined) {
      await focusWindow(windowId);
    }
    await openSidePanel(windowId === undefined ? {} : { windowId });
  };

  let started = false;

  return {
    nativePort,
    cdp,
    tabGroups,
    approvals,
    tools,

    start(): void {
      if (started) {
        return;
      }
      started = true;

      // Load the immutable profile id (and saved alias) before the first
      // native connection. The host is never told a placeholder identity while
      // `chrome.storage.local` is still resolving.
      void (async (): Promise<void> => {
        try {
          const loaded = await identity.load();
          nativePort.updateIdentity(loaded);
        } catch (cause) {
          logger(`cannot load the browser identity: ${messageOf(cause)}`);
          return;
        }
        nativePort.connect();
        nativePort.startKeepalive();
      })();

      const local = chromeLike.storage?.local;
      if (local !== undefined) {
        void (async (): Promise<void> => {
          try {
            const raw = await local.get(KILL_SWITCH_STORAGE_KEY);
            if (raw[KILL_SWITCH_STORAGE_KEY] === true) {
              await applyKillSwitch(true, 'panel', false);
            }
          } catch (cause) {
            logger(`cannot restore the kill switch: ${messageOf(cause)}`);
          }
        })();
      }
    },

    dispose(): void {
      nativePort.disconnect();
      cdp.dispose();
      tabGroups.dispose();
      approvals.dispose();
    },

    applyKillSwitch(active: boolean, reason: KillSwitchReason): Promise<void> {
      return applyKillSwitch(active, reason);
    },

    toggleSidePanel,

    openApprovalFromNotification,

    getState,

    handlePanelMessage,
  };
}

// ---------------------------------------------------------------------------
// Listener registration
// ---------------------------------------------------------------------------

let registered: BackgroundRuntime | undefined;

/** Register commands and runtime listeners exactly once. */
export function registerBackground(
  runtime: BackgroundRuntime,
  chromeApi: unknown = (globalThis as { chrome?: unknown }).chrome,
): BackgroundRuntime {
  if (registered !== undefined) {
    return registered;
  }
  registered = runtime;
  const api = (chromeApi as ChromeLike | undefined) ?? {};

  api.commands?.onCommand?.addListener((command) => {
    if (command === TOGGLE_SIDEPANEL_COMMAND) {
      void runtime.toggleSidePanel();
      return;
    }
    if (command === STOP_ALL_AGENTS_COMMAND) {
      void runtime.applyKillSwitch(true, 'hotkey');
    }
  });

  api.notifications?.onClicked?.addListener((id) => {
    if (id.startsWith('tabpilot-approval-')) {
      void runtime.openApprovalFromNotification(id);
    }
  });

  api.notifications?.onButtonClicked?.addListener((id, index) => {
    if (id.startsWith('tabpilot-approval-')) {
      void runtime.approvals.handleNotificationButton(id, index);
    }
  });

  api.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
    const handled = runtime.handlePanelMessage(message, sender);
    if (handled === undefined) {
      return false;
    }
    void handled.then(
      (response) => {
        sendResponse(response ?? { ok: false, error: 'no response' });
        return undefined;
      },
      (cause: unknown) => {
        sendResponse({ ok: false, error: messageOf(cause) });
        return undefined;
      },
    );
    return true;
  });

  const onInstalled = (): void => {
    try {
      void api.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {
        // Side panel behaviour is a convenience, not a requirement.
      });
    } catch {
      // The API may be unavailable in older browsers or test environments.
    }
  };
  onInstalled();
  api.runtime?.onInstalled?.addListener(onInstalled);
  api.runtime?.onStartup?.addListener(() => {
    runtime.start();
  });

  return runtime;
}

/** True when running inside a real extension service worker. */
export function isExtensionEnvironment(): boolean {
  if (typeof chrome === 'undefined') {
    return false;
  }
  return chrome.runtime !== undefined && chrome.runtime.id !== undefined;
}

/** Create, register and start the runtime. */
export function bootstrap(options: BackgroundRuntimeOptions = {}): BackgroundRuntime {
  const runtime = createBackgroundRuntime(options);
  registerBackground(runtime, options.chromeApi);
  runtime.start();
  return runtime;
}

/** Test hook: forget the registered runtime. */
export function resetBackgroundForTests(): void {
  registered = undefined;
}

if (isExtensionEnvironment()) {
  bootstrap();
}
