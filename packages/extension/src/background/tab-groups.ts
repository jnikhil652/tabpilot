/**
 * Session ⇄ Chrome tab-group mapping.
 *
 * One agent session gets one colour-coded group named `<Agent> · <short id>`.
 * Every tab tool is scoped to that group: `tabs_context` lists only its tabs and
 * `tabs_close` refuses a tab from anywhere else with `TAB_NOT_IN_SESSION`. The
 * group is collapsed when the session ends and closed 10 minutes later unless
 * the user pinned it with "Keep tabs".
 *
 * The manager keeps an in-memory tab set *and* consults `chrome.tabs.get` so a
 * tab that was dragged out of the group (or a group Chrome restored) is still
 * judged by its real group id.
 */

import { TabPilotErrorCode } from '@tabpilot/protocol';

import { NEXT_STEPS, ToolError } from './errors.js';

export const DEFAULT_SESSION_CLEANUP_MS = 10 * 60 * 1000;

export type TabGroupColor =
  | 'grey'
  | 'blue'
  | 'red'
  | 'yellow'
  | 'green'
  | 'pink'
  | 'purple'
  | 'cyan'
  | 'orange';

const TAB_GROUP_COLORS: ReadonlySet<string> = new Set<TabGroupColor>([
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
]);

const AGENT_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  'claude-code': 'Claude Code',
  claude: 'Claude Code',
  codex: 'Codex',
  cursor: 'Cursor',
  opencode: 'OpenCode',
  agy: 'AGY',
  gemini: 'Gemini',
  'gemini-cli': 'Gemini CLI',
  windsurf: 'Windsurf',
  cline: 'Cline',
  aider: 'Aider',
  'tabpilot-cli': 'TabPilot CLI',
  'tabpilot-mcp': 'TabPilot',
};

const AGENT_COLORS: Readonly<Record<string, TabGroupColor>> = {
  'claude-code': 'orange',
  claude: 'orange',
  codex: 'green',
  cursor: 'blue',
  opencode: 'purple',
  agy: 'cyan',
  gemini: 'cyan',
  'gemini-cli': 'cyan',
};

const CYCLING_COLORS: readonly TabGroupColor[] = ['grey', 'pink', 'yellow', 'red'];

export interface SessionTab {
  tabId: number;
  url: string;
  title: string;
  active: boolean;
  groupId?: number;
}

export interface SessionTabList {
  tabs: SessionTab[];
}

export interface SessionMeta {
  agentName?: string;
  label?: string;
  color?: string;
  /** Window a new tab should open in. */
  windowId?: number;
}

export interface SessionSummary {
  sessionId: string;
  agentName: string;
  label: string;
  color: TabGroupColor;
  groupId?: number;
  tabCount: number;
  pinned: boolean;
  collapsed: boolean;
  createdAt: number;
}

export interface TabGroupManagerOptions {
  /** Injected `chrome` namespace. Resolved from the global when omitted. */
  chromeApi?: unknown;
  /** Default 10 minutes. */
  cleanupDelayMs?: number;
  /** Default `Date.now`. */
  now?: () => number;
  /** Diagnostics sink. */
  logger?: (message: string) => void;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** `sess_a3f` → `a3f`; keeps the group label short. */
export function shortSessionId(sessionId: string): string {
  const compact = sessionId.replace(/[^a-z0-9]/gi, '').toLowerCase();
  if (compact.length >= 3) {
    return compact.slice(-3);
  }
  return compact.padStart(3, '0');
}

/** `codex` → `Codex`, `claude-code` → `Claude Code`. */
export function displayAgentName(agentName: string | undefined): string {
  const key = (agentName ?? '').trim().toLowerCase();
  if (key === '') {
    return 'TabPilot';
  }
  const known = AGENT_DISPLAY_NAMES[key];
  if (known !== undefined) {
    return known;
  }
  return key
    .split(/[-_\s]+/)
    .filter((word) => word !== '')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export function normalizeTabGroupColor(color: string | undefined, cycleIndex = 0): TabGroupColor {
  const value = (color ?? '').trim().toLowerCase();
  if (TAB_GROUP_COLORS.has(value)) {
    return value as TabGroupColor;
  }
  const fixed = AGENT_COLORS[value];
  if (fixed !== undefined) {
    return fixed;
  }
  const index = Math.abs(cycleIndex) % CYCLING_COLORS.length;
  return CYCLING_COLORS[index] ?? 'grey';
}

export function buildGroupLabel(sessionId: string, agentName: string | undefined): string {
  return `${displayAgentName(agentName)} · ${shortSessionId(sessionId)}`;
}

export function tabNotInSessionError(tabId?: number): ToolError {
  return new ToolError(
    TabPilotErrorCode.TAB_NOT_IN_SESSION,
    'tab not in your session — call tabs_context',
    NEXT_STEPS.tabsContext,
    tabId === undefined ? undefined : { tabId },
  );
}

// ---------------------------------------------------------------------------
// Minimal Chrome surface
// ---------------------------------------------------------------------------

interface TabLike {
  id?: number;
  url?: string;
  title?: string;
  active?: boolean;
  groupId?: number;
  windowId?: number;
}

interface TabsApi {
  create?(props: { url?: string; active?: boolean; windowId?: number }): Promise<TabLike>;
  get?(tabId: number): Promise<TabLike>;
  query?(info: { groupId?: number; windowId?: number }): Promise<TabLike[]>;
  remove?(tabId: number | number[]): Promise<void>;
  group?(options: { tabIds: number[]; groupId?: number }): Promise<number>;
  update?(tabId: number, props: { url?: string; active?: boolean }): Promise<TabLike>;
}

interface TabGroupsApi {
  update?(
    groupId: number,
    props: { title?: string; color?: string; collapsed?: boolean },
  ): Promise<TabLike>;
}

interface ChromeLike {
  tabs?: TabsApi;
  tabGroups?: TabGroupsApi;
}

interface SessionState {
  sessionId: string;
  agentName: string;
  label: string;
  color: TabGroupColor;
  groupId?: number;
  tabs: Set<number>;
  pinned: boolean;
  collapsed: boolean;
  createdAt: number;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function tabIdOf(tab: TabLike, action: string): number {
  if (typeof tab.id !== 'number') {
    throw new ToolError(
      TabPilotErrorCode.INTERNAL_ERROR,
      `${action} did not return a tab id — retry the tool`,
      'Retry the tool; if it keeps failing, reload the extension',
    );
  }
  return tab.id;
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export class TabGroupManager {
  readonly #chrome: ChromeLike;
  readonly #cleanupDelayMs: number;
  readonly #now: () => number;
  readonly #logger: (message: string) => void;
  readonly #sessions = new Map<string, SessionState>();
  #colorCursor = 0;

  constructor(options: TabGroupManagerOptions = {}) {
    this.#chrome =
      (options.chromeApi as ChromeLike | undefined) ??
      (globalThis as { chrome?: ChromeLike }).chrome ??
      {};
    this.#cleanupDelayMs = options.cleanupDelayMs ?? DEFAULT_SESSION_CLEANUP_MS;
    this.#now = options.now ?? Date.now;
    this.#logger =
      options.logger ?? ((message: string): void => void console.warn(`[tabpilot] ${message}`));
  }

  /** Create (or fetch) the in-memory session record. */
  ensureSession(sessionId: string, meta: SessionMeta = {}): SessionSummary {
    const session = this.#session(sessionId, meta);
    return this.#summary(session);
  }

  /** Register a session without opening a tab or a group yet. */
  registerSession(sessionId: string, meta: SessionMeta = {}): SessionSummary {
    return this.ensureSession(sessionId, meta);
  }

  listSessions(): SessionSummary[] {
    return [...this.#sessions.values()].map((session) => this.#summary(session));
  }

  getSession(sessionId: string): SessionSummary | undefined {
    const session = this.#sessions.get(sessionId);
    return session === undefined ? undefined : this.#summary(session);
  }

  async tabsContext(sessionId: string): Promise<SessionTabList> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined || session.groupId === undefined) {
      return { tabs: [] };
    }

    const tabsApi = this.#tabs();
    if (tabsApi.query === undefined) {
      return { tabs: [] };
    }

    const tabs = await tabsApi.query({ groupId: session.groupId });
    const seen = new Set<number>();
    const result: SessionTab[] = [];
    for (const tab of tabs) {
      if (typeof tab.id !== 'number') {
        continue;
      }
      // A stale group id from Chrome must not leak another session's tabs.
      if (tab.groupId !== undefined && tab.groupId !== session.groupId) {
        continue;
      }
      seen.add(tab.id);
      result.push({
        tabId: tab.id,
        url: tab.url ?? '',
        title: tab.title ?? '',
        active: tab.active === true,
        ...(tab.groupId === undefined ? {} : { groupId: tab.groupId }),
      });
    }

    // Keep the optimistic set honest: tabs the user moved out are gone.
    session.tabs = seen;
    return { tabs: result };
  }

  async tabsCreate(
    sessionId: string,
    url?: string,
    active = true,
    meta: SessionMeta = {},
  ): Promise<{ tabId: number; url: string; title: string }> {
    const session = this.#session(sessionId, meta);
    const tabsApi = this.#tabs();
    if (tabsApi.create === undefined) {
      throw this.#unavailable('chrome.tabs.create');
    }

    const props: { url?: string; active?: boolean; windowId?: number } = { active };
    if (url !== undefined && url !== '') {
      props.url = url;
    }
    const windowId = meta.windowId;
    if (windowId !== undefined) {
      props.windowId = windowId;
    }

    const tab = await tabsApi.create(props);
    const tabId = tabIdOf(tab, 'tabs_create');

    if (session.groupId === undefined) {
      session.groupId = await this.#groupTabs([tabId], undefined);
      await this.#updateGroup(session.groupId, {
        title: session.label,
        color: session.color,
        collapsed: false,
      });
    } else {
      await this.#groupTabs([tabId], session.groupId);
    }

    session.tabs.add(tabId);
    session.collapsed = false;
    return {
      tabId,
      url: tab.url ?? url ?? '',
      title: tab.title ?? '',
    };
  }

  /** Throw `TAB_NOT_IN_SESSION` unless the tab is inside this session's group. */
  async assertTabInSession(sessionId: string, tabId: number): Promise<void> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw tabNotInSessionError(tabId);
    }
    if (session.tabs.has(tabId)) {
      return;
    }

    const tab = await this.#tryGetTab(tabId);
    if (
      tab !== undefined &&
      session.groupId !== undefined &&
      tab.groupId === session.groupId
    ) {
      session.tabs.add(tabId);
      return;
    }
    throw tabNotInSessionError(tabId);
  }

  async tabsClose(sessionId: string, tabId: number): Promise<{ closed: true }> {
    await this.assertTabInSession(sessionId, tabId);
    const tabsApi = this.#tabs();
    if (tabsApi.remove === undefined) {
      throw this.#unavailable('chrome.tabs.remove');
    }
    await tabsApi.remove(tabId);
    this.#sessions.get(sessionId)?.tabs.delete(tabId);
    return { closed: true };
  }

  async tabsAdopt(
    sessionId: string,
    tabId: number,
    approved: boolean,
    meta: SessionMeta = {},
  ): Promise<{ tabId: number; url: string; title: string }> {
    if (!approved) {
      throw new ToolError(
        TabPilotErrorCode.HIGH_RISK_DENIED,
        'high-risk action denied — the user rejected the confirmation',
        'Open a tab with tabs_create instead',
        { tabId },
      );
    }

    const session = this.#session(sessionId, meta);
    const tab = await this.#requireTab(tabId, 'tabs_adopt');

    if (session.groupId === undefined) {
      session.groupId = await this.#groupTabs([tabId], undefined);
      await this.#updateGroup(session.groupId, {
        title: session.label,
        color: session.color,
        collapsed: false,
      });
    } else {
      await this.#groupTabs([tabId], session.groupId);
    }

    session.tabs.add(tabId);
    return {
      tabId,
      url: tab.url ?? '',
      title: tab.title ?? '',
    };
  }

  /** "Keep tabs": a pinned session is never auto-closed. */
  async pinSession(sessionId: string, pinned: boolean): Promise<{ pinned: boolean }> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw tabNotInSessionError();
    }

    session.pinned = pinned;
    if (pinned) {
      this.#cancelCleanup(session);
      if (session.groupId !== undefined) {
        await this.#updateGroup(session.groupId, { collapsed: false });
      }
    }
    return { pinned };
  }

  /**
   * Session ended: collapse the group and close it after the cleanup delay,
   * unless it is pinned. The daemon calls this on `session_update: collapsed`.
   */
  async endSession(sessionId: string): Promise<{ collapsed: boolean; closeScheduled: boolean }> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      return { collapsed: false, closeScheduled: false };
    }

    session.collapsed = true;
    if (session.groupId !== undefined) {
      await this.#updateGroup(session.groupId, { collapsed: true });
    }

    if (session.pinned) {
      this.#cancelCleanup(session);
      return { collapsed: true, closeScheduled: false };
    }

    this.#scheduleCleanup(session);
    return { collapsed: true, closeScheduled: true };
  }

  /** Close a session now: remove its tabs and forget it. */
  async closeSession(sessionId: string): Promise<boolean> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      return false;
    }
    this.#cancelCleanup(session);
    await this.#removeTabs([...session.tabs]);
    this.#sessions.delete(sessionId);
    return true;
  }

  /** Stop cleanup timers; used by tests and service-worker teardown. */
  dispose(): void {
    for (const session of this.#sessions.values()) {
      this.#cancelCleanup(session);
    }
  }

  // -- internals ------------------------------------------------------------

  #session(sessionId: string, meta: SessionMeta): SessionState {
    let session = this.#sessions.get(sessionId);
    if (session === undefined) {
      const agentName = meta.agentName?.trim() ?? 'tabpilot-mcp';
      const color = normalizeTabGroupColor(meta.color ?? agentName, this.#colorCursor);
      this.#colorCursor += 1;
      session = {
        sessionId,
        agentName,
        label: meta.label ?? buildGroupLabel(sessionId, agentName),
        color,
        tabs: new Set<number>(),
        pinned: false,
        collapsed: false,
        createdAt: this.#now(),
      };
      this.#sessions.set(sessionId, session);
    }
    return session;
  }

  #summary(session: SessionState): SessionSummary {
    return {
      sessionId: session.sessionId,
      agentName: session.agentName,
      label: session.label,
      color: session.color,
      tabCount: session.tabs.size,
      pinned: session.pinned,
      collapsed: session.collapsed,
      createdAt: session.createdAt,
      ...(session.groupId === undefined ? {} : { groupId: session.groupId }),
    };
  }

  #tabs(): TabsApi {
    return this.#chrome.tabs ?? {};
  }

  #unavailable(method: string): ToolError {
    return new ToolError(
      TabPilotErrorCode.INTERNAL_ERROR,
      `${method} is unavailable — reload the extension`,
      'Reload the extension and retry',
    );
  }

  async #tryGetTab(tabId: number): Promise<TabLike | undefined> {
    const tabsApi = this.#tabs();
    if (tabsApi.get === undefined) {
      return undefined;
    }
    try {
      return await tabsApi.get(tabId);
    } catch {
      return undefined;
    }
  }

  async #requireTab(tabId: number, action: string): Promise<TabLike> {
    const tab = await this.#tryGetTab(tabId);
    if (tab === undefined) {
      throw new ToolError(
        TabPilotErrorCode.TAB_NOT_IN_SESSION,
        `tab ${tabId} no longer exists — call tabs_context`,
        NEXT_STEPS.tabsContext,
        { tabId, action },
      );
    }
    return tab;
  }

  async #groupTabs(tabIds: number[], groupId: number | undefined): Promise<number> {
    const tabsApi = this.#tabs();
    if (tabsApi.group === undefined) {
      throw this.#unavailable('chrome.tabs.group');
    }
    const options: { tabIds: number[]; groupId?: number } = { tabIds };
    if (groupId !== undefined) {
      options.groupId = groupId;
    }
    return tabsApi.group(options);
  }

  async #updateGroup(
    groupId: number,
    props: { title?: string; color?: string; collapsed?: boolean },
  ): Promise<void> {
    const tabGroups = this.#chrome.tabGroups;
    if (tabGroups?.update === undefined) {
      return;
    }
    try {
      await tabGroups.update(groupId, props);
    } catch (cause) {
      this.#logger(`tabGroups.update(${groupId}) failed: ${messageOf(cause)}`);
    }
  }

  async #removeTabs(tabIds: readonly number[]): Promise<void> {
    const tabsApi = this.#tabs();
    if (tabsApi.remove === undefined) {
      return;
    }
    await Promise.allSettled(
      tabIds.map(async (tabId) => {
        try {
          await tabsApi.remove?.(tabId);
        } catch {
          // Already closed by the user.
        }
      }),
    );
  }

  #scheduleCleanup(session: SessionState): void {
    this.#cancelCleanup(session);
    if (this.#cleanupDelayMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      session.cleanupTimer = undefined;
      void (async (): Promise<void> => {
        if (session.pinned) {
          return;
        }
        await this.#removeTabs([...session.tabs]);
        this.#sessions.delete(session.sessionId);
      })();
    }, this.#cleanupDelayMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    session.cleanupTimer = timer;
  }

  #cancelCleanup(session: SessionState): void {
    if (session.cleanupTimer !== undefined) {
      clearTimeout(session.cleanupTimer);
      session.cleanupTimer = undefined;
    }
  }
}
