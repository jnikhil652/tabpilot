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
/** Wait this long for `tabs.remove` before treating a hang as a leave prompt. */
export const TABS_CLOSE_PROMPT_GRACE_MS = 3_000;
/** Give up closing a tab after this long in total. */
export const TABS_CLOSE_TIMEOUT_MS = 10_000;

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

/** Optional debugger hooks for `tabsClose`; the tool dispatcher supplies them. */
export interface TabsCloseOptions {
  /** Attach the debugger (enabling the Page domain) before removing the tab. */
  ensureDebuggerAttached?: (tabId: number) => Promise<void>;
  /** Accept a "Leave site?" prompt blocking the close. Called at most once. */
  acceptLeavePrompt?: (tabId: number) => Promise<void>;
  /** Whether accepting a leave prompt is allowed for this tab (never during a handoff). */
  canAcceptLeavePrompt?: (tabId: number) => boolean;
  /** How long to wait for the prompt before accepting it. Default 3000 ms. */
  promptGraceMs?: number;
  /** How long to wait in total for the tab to close. Default 10000 ms. */
  totalTimeoutMs?: number;
}

export interface SessionMeta {
  agentName?: string;
  label?: string;
  color?: string;
  /** Window a new tab should open in. */
  windowId?: number;
}

/** A tab the user can hand to a session, or the reason the side panel disables sharing. */
export interface ActiveTabShare {
  tabId?: number;
  url?: string;
  title?: string;
  shareable: boolean;
  reason?: string;
}

export interface AdoptCandidate {
  tabId: number;
  url: string;
  title: string;
}

/** Exactly one of `tabId`, `active`, or `url`. `title` only narrows `url`. */
export interface AdoptSelector {
  tabId?: number;
  active?: boolean;
  url?: string;
  title?: string;
}

export type AdoptResolution =
  | { kind: 'tab'; tab: AdoptCandidate }
  | { kind: 'ambiguous'; candidates: AdoptCandidate[] };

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
  discarded?: boolean;
  autoDiscardable?: boolean;
}

interface TabsQuery {
  groupId?: number;
  windowId?: number;
  active?: boolean;
}

interface TabsApi {
  create?(props: { url?: string; active?: boolean; windowId?: number }): Promise<TabLike>;
  get?(tabId: number): Promise<TabLike>;
  query?(info: TabsQuery): Promise<TabLike[]>;
  remove?(tabId: number | number[]): Promise<void>;
  group?(options: { tabIds: number[]; groupId?: number }): Promise<number>;
  ungroup?(tabIds: number | number[]): Promise<void>;
  onActivated?: { addListener(listener: (info: { tabId: number }) => void): void };
  update?(
    tabId: number,
    props: { url?: string; active?: boolean; autoDiscardable?: boolean },
  ): Promise<TabLike>;
}

interface WindowLike {
  id?: number;
  type?: string;
}

interface WindowsApi {
  create?(props: { url?: string; focused?: boolean }): Promise<{ tabs?: TabLike[] } | undefined>;
  getLastFocused?(query?: {
    populate?: boolean;
    windowTypes?: readonly string[];
  }): Promise<WindowLike>;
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
  windows?: WindowsApi;
}

/** Chrome's "not in a group" sentinel. A real TabPilot group id is never -1. */
const TAB_GROUP_ID_NONE = -1;

/**
 * Pages an agent must not pick up by URL, and that the side panel will not share.
 * `chrome://` and `chrome-extension://` are browser UI. The Web Store is the
 * same class of page: Chrome blocks extensions from driving it.
 */
export function isUnshareablePageUrl(url: string): boolean {
  const trimmed = url.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('chrome://') || lower.startsWith('chrome-extension://')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    if (host === 'chromewebstore.google.com') {
      return true;
    }
    if (host === 'chrome.google.com' && (path === '/webstore' || path.startsWith('/webstore/'))) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function includesFold(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.trim().toLowerCase());
}

function candidateOf(tab: TabLike, tabId: number): AdoptCandidate {
  return {
    tabId,
    url: tab.url ?? '',
    title: tab.title ?? '',
  };
}

interface SessionState {
  sessionId: string;
  agentName: string;
  label: string;
  color: TabGroupColor;
  groupId?: number;
  tabs: Set<number>;
  /**
   * Tabs the agent opened in the background that were never brought to the
   * front. Only these may be closed when the session ends: any other tab may
   * hold the user's work, such as a half-filled form.
   */
  closableTabs: Set<number>;
  /**
   * The tab calls without a tab id go to: the last one opened, adopted or
   * named. Tabs open in the background, so Chrome's selected tab can't say.
   */
  currentTabId?: number;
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

/** Race `promise` against a timer. Rejects when `promise` rejects. */
async function raceTimer<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ timedOut: true }), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        return resolve({ timedOut: false, value });
      },
      (cause: unknown) => {
        clearTimeout(timer);
        return reject(cause);
      },
    );
  });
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
    this.#chrome.tabs?.onActivated?.addListener(({ tabId }) => this.#keepTab(tabId));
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
    if (session.currentTabId !== undefined && !seen.has(session.currentTabId)) {
      delete session.currentTabId;
    }
    const current = session.currentTabId;
    if (current !== undefined) {
      for (const tab of result) tab.active = tab.tabId === current;
    }
    return { tabs: result };
  }

  async tabsCreate(
    sessionId: string,
    url?: string,
    active = false,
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

    let tab: Awaited<ReturnType<typeof tabsApi.create>>;
    try {
      tab = await tabsApi.create(props);
    } catch (cause) {
      // Chrome can run with every window closed. Open one, then use its tab.
      const open = this.#chrome.windows?.create;
      if (open === undefined || !/no current window/i.test(String(cause))) throw cause;
      // Unfocused, so Chrome does not jump in front of the user's work.
      const opened = await open.call(this.#chrome.windows, {
        ...(props.url === undefined ? {} : { url: props.url }),
        focused: active,
      });
      const first = opened?.tabs?.[0];
      if (first === undefined) throw cause;
      tab = first;
    }
    const tabId = tabIdOf(tab, 'tabs_create');
    await this.#markNotAutoDiscardable(tabId);

    await this.#placeInGroup(session, tabId);

    session.tabs.add(tabId);
    if (!active && tab.active !== true) session.closableTabs.add(tabId);
    session.currentTabId = tabId;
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

  async tabsClose(
    sessionId: string,
    tabId: number,
    options: TabsCloseOptions = {},
  ): Promise<{ closed: true }> {
    await this.assertTabInSession(sessionId, tabId);
    const tabsApi = this.#tabs();
    if (tabsApi.remove === undefined) {
      throw this.#unavailable('chrome.tabs.remove');
    }
    // With the debugger attached and Page enabled, a leave prompt can be
    // answered over CDP. Pages Chrome will not debug just close as before.
    if (options.ensureDebuggerAttached !== undefined) {
      try {
        await options.ensureDebuggerAttached(tabId);
      } catch (cause) {
        this.#logger(
          `could not attach debugger before closing tab ${tabId}: ${messageOf(cause)}`,
        );
      }
    }
    const remove = tabsApi.remove(tabId);
    // A close that gives up below must not surface a late rejection.
    remove.catch(() => undefined);
    const graceMs = options.promptGraceMs ?? TABS_CLOSE_PROMPT_GRACE_MS;
    const totalMs = Math.max(graceMs, options.totalTimeoutMs ?? TABS_CLOSE_TIMEOUT_MS);
    const first = await raceTimer(remove, graceMs);
    if (first.timedOut) {
      // `chrome.tabs.remove` does not settle while Chrome shows the prompt.
      let canAccept = options.acceptLeavePrompt !== undefined;
      try {
        canAccept = options.canAcceptLeavePrompt?.(tabId) ?? canAccept;
      } catch {
        canAccept = false;
      }
      if (canAccept && options.acceptLeavePrompt !== undefined) {
        try {
          await options.acceptLeavePrompt(tabId);
        } catch {
          // No dialog is showing; keep waiting for the close.
        }
      }
      const second = await raceTimer(remove, totalMs - graceMs);
      if (second.timedOut) {
        throw new ToolError(
          TabPilotErrorCode.APPROVAL_TIMEOUT,
          "The tab is waiting on a 'Leave site?' prompt and did not close",
          'Answer the prompt with `dialog accept` or ask the user, then call tabs_close again',
          { tabId },
        );
      }
    }
    const session = this.#sessions.get(sessionId);
    session?.tabs.delete(tabId);
    if (session?.currentTabId === tabId) delete session.currentTabId;
    return { closed: true };
  }

  /** Send later calls without a tab id to this tab, if the session owns it. */
  setCurrentTab(sessionId: string, tabId: number): void {
    const session = this.#sessions.get(sessionId);
    if (session?.tabs.has(tabId) === true) session.currentTabId = tabId;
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
    await this.#markNotAutoDiscardable(tabId);

    await this.#placeInGroup(session, tabId);

    session.tabs.add(tabId);
    this.#keepTab(tabId);
    session.currentTabId = tabId;
    session.collapsed = false;
    this.#cancelCleanup(session);
    for (const other of this.#sessions.values()) {
      if (other !== session) {
        other.tabs.delete(tabId);
      }
    }
    if (session.groupId !== undefined) {
      await this.#updateGroup(session.groupId, { collapsed: false });
    }
    return {
      tabId,
      url: tab.url ?? '',
      title: tab.title ?? '',
    };
  }

  /**
   * Pick the tab an agent asked to adopt. Does not move it and does not ask
   * for approval. Zero URL matches throw. Several matches come back unadopted
   * so the caller can show them and wait for a `tabId`.
   */
  async resolveAdopt(selector: AdoptSelector): Promise<AdoptResolution> {
    const hasTabId = selector.tabId !== undefined;
    const hasActive = selector.active === true;
    const url = selector.url?.trim();
    const hasUrl = url !== undefined && url !== '';
    const selectors = [hasTabId, hasActive, hasUrl].filter(Boolean).length;
    if (selectors !== 1) {
      throw new ToolError(
        TabPilotErrorCode.INVALID_ARGS,
        'invalid arguments — tabs_adopt requires exactly one of tabId, active: true, or url',
        NEXT_STEPS.invalidArgs,
      );
    }
    if (selector.title !== undefined && !hasUrl) {
      throw new ToolError(
        TabPilotErrorCode.INVALID_ARGS,
        'invalid arguments — title is only valid together with url',
        NEXT_STEPS.invalidArgs,
      );
    }

    if (hasTabId && selector.tabId !== undefined) {
      const tab = await this.#requireTab(selector.tabId, 'tabs_adopt');
      return { kind: 'tab', tab: candidateOf(tab, selector.tabId) };
    }

    if (hasActive) {
      const tab = await this.#focusedTab();
      const tabId = tabIdOf(tab, 'tabs_adopt');
      return { kind: 'tab', tab: candidateOf(tab, tabId) };
    }

    const title = selector.title?.trim();
    const matches = (await this.#allTabs())
      .flatMap((tab) => {
        if (typeof tab.id !== 'number' || this.#inAnyTabPilotGroup(tab)) {
          return [];
        }
        const tabUrl = tab.url ?? '';
        if (isUnshareablePageUrl(tabUrl) || url === undefined || !includesFold(tabUrl, url)) {
          return [];
        }
        const tabTitle = tab.title ?? '';
        if (title !== undefined && title !== '' && !includesFold(tabTitle, title)) {
          return [];
        }
        return [{ tabId: tab.id, url: tabUrl, title: tabTitle }];
      })
      .toSorted((left, right) => left.tabId - right.tabId);

    if (matches.length === 0) {
      const quoted =
        title === undefined || title === '' ? `"${url}"` : `"${url}" with title "${title}"`;
      throw new ToolError(
        TabPilotErrorCode.INVALID_ARGS,
        `no open tab matches ${quoted} — call tabs_adopt with a tabId or active: true`,
        'Grouped TabPilot tabs and chrome://, extension, and Web Store pages are skipped. Pass one tabId, or active: true for the focused tab.',
        { url, ...(title === undefined || title === '' ? {} : { title }) },
      );
    }

    if (matches.length > 1) {
      return { kind: 'ambiguous', candidates: matches };
    }

    const only = matches[0];
    if (only === undefined) {
      throw new ToolError(
        TabPilotErrorCode.INTERNAL_ERROR,
        'tabs_adopt lost its only match — retry',
        NEXT_STEPS.invalidArgs,
      );
    }
    return { kind: 'tab', tab: only };
  }

  /**
   * The focused tab of the last-focused normal window, and whether the side
   * panel may hand it to a session. Never throws: a missing window is
   * "not shareable".
   */
  async activeTabShare(): Promise<ActiveTabShare> {
    let tab: TabLike | undefined;
    try {
      tab = await this.#focusedTab();
    } catch {
      tab = undefined;
    }
    if (tab === undefined || typeof tab.id !== 'number') {
      return { shareable: false, reason: 'No focused tab in a normal window' };
    }
    return this.#shareStateFor(tab, tab.id);
  }

  /**
   * User-initiated share from the side panel. Moves the tab into the session
   * group with no adopt approval. Refuses browser-internal pages and tabs
   * that already sit in a TabPilot group.
   */
  async shareTab(
    sessionId: string,
    tabId?: number,
  ): Promise<{ tabId: number; url: string; title: string; sessionId: string }> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      throw new ToolError(
        TabPilotErrorCode.INVALID_ARGS,
        'that session is not active — start it before sharing this tab',
        'Wait for the agent session to appear in the side panel, then share again',
      );
    }

    const tab =
      tabId === undefined
        ? await this.#focusedTab()
        : await this.#requireTab(tabId, 'share_tab');
    const resolvedId = tabIdOf(tab, 'share_tab');
    const state = this.#shareStateFor(tab, resolvedId);
    if (!state.shareable) {
      throw new ToolError(
        TabPilotErrorCode.INVALID_ARGS,
        state.reason ?? 'this tab cannot be shared',
        'Switch to a normal page that is not already in a TabPilot group',
        { tabId: resolvedId },
      );
    }

    const adopted = await this.tabsAdopt(sessionId, resolvedId, true, {
      agentName: session.agentName,
    });
    return { ...adopted, sessionId };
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

  /**
   * Forget a session now. Closes only tabs the user never looked at; the rest
   * leave the group and stay open.
   */
  async closeSession(sessionId: string): Promise<boolean> {
    const session = this.#sessions.get(sessionId);
    if (session === undefined) {
      return false;
    }
    this.#cancelCleanup(session);
    await this.#releaseTabs(session);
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
        closableTabs: new Set<number>(),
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

  /**
   * Keep Chrome's memory saver from discarding a background tab we own.
   * Best effort: a failure here must never fail create or adopt. Called as
   * a method on the tabs object, since unbound Chrome API calls throw.
   */
  async #markNotAutoDiscardable(tabId: number): Promise<void> {
    const tabsApi = this.#tabs();
    if (typeof tabsApi.update !== 'function') {
      return;
    }
    try {
      await tabsApi.update(tabId, { autoDiscardable: false });
    } catch (cause) {
      this.#logger(
        `could not disable auto-discard for tab ${tabId}: ${messageOf(cause)}`,
      );
    }
  }

  #shareStateFor(tab: TabLike, tabId: number): ActiveTabShare {
    const url = tab.url ?? '';
    const title = tab.title ?? '';
    if (isUnshareablePageUrl(url)) {
      return {
        tabId,
        url,
        title,
        shareable: false,
        reason: 'Chrome pages cannot be shared',
      };
    }
    if (this.#inAnyTabPilotGroup(tab)) {
      return {
        tabId,
        url,
        title,
        shareable: false,
        reason: 'This tab is already in a TabPilot group',
      };
    }
    return { tabId, url, title, shareable: true };
  }

  #inAnyTabPilotGroup(tab: TabLike): boolean {
    for (const session of this.#sessions.values()) {
      if (tab.id !== undefined && session.tabs.has(tab.id)) {
        return true;
      }
      if (
        session.groupId !== undefined &&
        session.groupId !== TAB_GROUP_ID_NONE &&
        tab.groupId === session.groupId
      ) {
        return true;
      }
    }
    return false;
  }

  async #focusedTab(): Promise<TabLike> {
    const getLastFocused = this.#chrome.windows?.getLastFocused;
    if (getLastFocused === undefined) {
      throw new ToolError(
        TabPilotErrorCode.INTERNAL_ERROR,
        'chrome.windows.getLastFocused is unavailable — reload the extension',
        'Reload the extension and retry',
      );
    }
    const window = await getLastFocused({ windowTypes: ['normal'] });
    const windowId = window?.id;
    if (windowId === undefined) {
      throw new ToolError(
        TabPilotErrorCode.INVALID_ARGS,
        'no focused tab in a normal window — focus a Chrome window and retry',
        'Focus a normal window, or pass tabId or url',
      );
    }
    const query = this.#tabs().query;
    if (query === undefined) {
      throw this.#unavailable('chrome.tabs.query');
    }
    const tabs = await query({ active: true, windowId });
    const tab = tabs.find((entry) => typeof entry.id === 'number');
    if (tab === undefined) {
      throw new ToolError(
        TabPilotErrorCode.INVALID_ARGS,
        'no focused tab in a normal window — focus a Chrome window and retry',
        'Focus a normal window, or pass tabId or url',
      );
    }
    return tab;
  }

  async #allTabs(): Promise<TabLike[]> {
    const query = this.#tabs().query;
    if (query === undefined) {
      throw this.#unavailable('chrome.tabs.query');
    }
    return query({});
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

  /**
   * Put a tab in the session's group. Chrome deletes a group with its last tab,
   * so a remembered group id can be gone; start a new group in that case.
   */
  async #placeInGroup(session: SessionState, tabId: number): Promise<void> {
    if (session.groupId !== undefined) {
      try {
        await this.#groupTabs([tabId], session.groupId);
        return;
      } catch (cause) {
        if (!/no group with id/i.test(messageOf(cause))) throw cause;
        session.groupId = undefined;
      }
    }
    session.groupId = await this.#groupTabs([tabId], undefined);
    await this.#updateGroup(session.groupId, {
      title: session.label,
      color: session.color,
      collapsed: false,
    });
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

  /** The user has seen or handed over this tab, so never close it for them. */
  #keepTab(tabId: number): void {
    for (const session of this.#sessions.values()) {
      session.closableTabs.delete(tabId);
    }
  }

  async #releaseTabs(session: SessionState): Promise<void> {
    const close: number[] = [];
    const keep: number[] = [];
    for (const tabId of session.tabs) {
      const tab = await this.#tryGetTab(tabId);
      if (tab === undefined) continue;
      const closable =
        !session.pinned && session.closableTabs.has(tabId) && tab.active !== true;
      (closable ? close : keep).push(tabId);
    }
    const tabsApi = this.#tabs();
    await Promise.allSettled(
      keep.map(async (tabId) => {
        try {
          await tabsApi.ungroup?.(tabId);
        } catch (cause) {
          this.#logger(`could not ungroup tab ${tabId}: ${messageOf(cause)}`);
        }
      }),
    );
    await this.#removeTabs(close);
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
        await this.#releaseTabs(session);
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
