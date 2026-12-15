/**
 * Sessions, tab ownership, locks and the connected-browser registry.
 *
 * A session is one MCP connection or one CLI `--session` name. Each session gets
 * a colour-coded Chrome tab group label (`Codex · a3f`), owns a set of tabs, and
 * runs its tab actions serialized per tab. Actions that need the OS-level
 * focused window are serialized globally across every session.
 */

import { randomBytes } from 'node:crypto';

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

/** Fixed Chrome tab-group colour per agent. */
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

/** Colours for agents without a fixed colour, cycled per new session. */
const CYCLING_COLORS: readonly TabGroupColor[] = ['grey', 'pink', 'yellow', 'red'];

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

const ACRONYMS = new Set(['cli', 'mcp', 'agy', 'ai', 'js', 'ide']);

export function normalizeAgentName(agentName: string | undefined): string {
  const trimmed = agentName?.trim().toLowerCase();
  return trimmed !== undefined && trimmed !== '' ? trimmed : 'tabpilot-cli';
}

/** Human label for the tab group: `claude-code` → `Claude Code`. */
export function formatAgentDisplay(agentName: string): string {
  const key = normalizeAgentName(agentName);
  const known = AGENT_DISPLAY_NAMES[key];
  if (known !== undefined) {
    return known;
  }

  const words = key.split(/[-_\s]+/).filter((word) => word !== '');
  if (words.length === 0) {
    return 'TabPilot';
  }

  return words
    .map((word) => {
      if (ACRONYMS.has(word)) {
        return word.toUpperCase();
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

/**
 * Chrome tab-group colour for an agent name. Unknown agents cycle through
 * `grey`, `pink`, `yellow`, `red` using `cycleIndex`.
 */
export function colorForAgent(agentName: string, cycleIndex = 0): TabGroupColor {
  const key = normalizeAgentName(agentName);
  const fixed = AGENT_COLORS[key];
  if (fixed !== undefined) {
    return fixed;
  }
  if (key.startsWith('gemini') || key.startsWith('agy')) {
    return 'cyan';
  }
  if (key.startsWith('claude')) {
    return 'orange';
  }

  const index = Math.abs(cycleIndex) % CYCLING_COLORS.length;
  return CYCLING_COLORS[index] ?? 'grey';
}

export type SessionState = 'active' | 'collapsed' | 'closed';

export interface AgentSession {
  sessionId: string;
  /** Normalised agent name. */
  agentName: string;
  /** Optional user-facing session name from `TABPILOT_SESSION` / `--session`. */
  sessionName?: string;
  /** Set once by the client; stays for the life of the session. */
  readOnly?: boolean;
  /** Screenshots are saved for `tabpilot replay`. */
  replay?: boolean;
  /** Chrome tab-group title, e.g. `Codex · a3f`. */
  tabGroupLabel: string;
  tabGroupColor: TabGroupColor;
  tabs: Set<number>;
  /** Browser this session pinned with `select_browser`. */
  browserId?: string;
  /** "Keep tabs": a pinned session is never auto-closed. */
  pinned: boolean;
  state: SessionState;
  createdAt: number;
  endedAt?: number;
  /** Connection that created the session, for diagnostics. */
  connectionId?: string;
}

export interface SessionStateChange {
  session: AgentSession;
  state: SessionState;
}

export interface SessionManagerOptions {
  /** How long a collapsed group is kept before it is closed. Default 10 min. */
  cleanupDelayMs?: number;
  /** Called on every session state transition (active → collapsed → closed). */
  onStateChange?: (change: SessionStateChange) => void;
  /** Clock injection for tests. */
  now?: () => number;
}

export interface BrowserRegistration {
  browserId?: string;
  /** Optional display alias; omitting it clears a previously registered alias. */
  browserAlias?: string;
  browser: string;
  profile: string;
  extVersion?: string;
  /** Defaults to true: the browser that just connected is the last-focused one. */
  focused?: boolean;
}

export interface ConnectedBrowser {
  browserId: string;
  browserAlias?: string;
  browser: string;
  profile: string;
  extVersion: string;
  focused: boolean;
  connectedAt: number;
}

export const DEFAULT_SESSION_CLEANUP_MS = 10 * 60 * 1000;

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug === '' ? 'default' : slug;
}

/** Trim a `--session` name. Empty names stay unnamed so each connection is new. */
function normalizeSessionName(sessionName: string | undefined): string | undefined {
  const trimmed = sessionName?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

/** Stable browser id: `br_<browser>_<profile>`. */
export function deriveBrowserId(browser: string, profile: string): string {
  return `br_${slugify(browser)}_${slugify(profile)}`;
}

export class SessionManager {
  private readonly cleanupDelayMs: number;
  private readonly onStateChange?: (change: SessionStateChange) => void;
  private readonly now: () => number;
  private readonly sessions = new Map<string, AgentSession>();
  /** Normalised `sessionName` → `sessionId` for CLI `--session` reuse. */
  private readonly sessionsByName = new Map<string, string>();
  private readonly cleanupTimers = new Map<string, NodeJS.Timeout>();
  private readonly browsers = new Map<string, ConnectedBrowser>();
  private readonly tabLocks = new Map<number, Promise<void>>();
  private lastFocusedBrowserId?: string;
  private colorCursor = 0;
  private focusLock: Promise<void> = Promise.resolve();

  constructor(options: SessionManagerOptions = {}) {
    this.cleanupDelayMs = options.cleanupDelayMs ?? DEFAULT_SESSION_CLEANUP_MS;
    this.onStateChange = options.onStateChange;
    this.now = options.now ?? Date.now;
  }

  createSession(
    agentName: string,
    options: { sessionName?: string; connectionId?: string } = {},
  ): AgentSession {
    const sessionName = normalizeSessionName(options.sessionName);
    if (sessionName !== undefined) {
      const existing = this.sessionForName(sessionName);
      if (existing !== undefined) {
        return this.resumeSession(existing, options.connectionId);
      }
    }

    const normalized = normalizeAgentName(agentName);
    const suffix = randomBytes(2).toString('hex').slice(0, 3);

    const session: AgentSession = {
      sessionId: this.createSessionId(),
      agentName: normalized,
      ...(sessionName === undefined ? {} : { sessionName }),
      tabGroupLabel: `${formatAgentDisplay(normalized)} · ${suffix}`,
      tabGroupColor: colorForAgent(normalized, this.colorCursor),
      tabs: new Set<number>(),
      pinned: false,
      state: 'active',
      createdAt: this.now(),
      connectionId: options.connectionId,
    };

    this.colorCursor += 1;
    this.sessions.set(session.sessionId, session);
    if (sessionName !== undefined) {
      this.sessionsByName.set(sessionName, session.sessionId);
    }
    return session;
  }

  getSession(sessionId: string): AgentSession | undefined {
    return this.sessions.get(sessionId);
  }

  listSessions(): AgentSession[] {
    return [...this.sessions.values()];
  }

  /**
   * Mark a session collapsed (connection closed) and close it after the cleanup
   * delay unless it is pinned with "Keep tabs".
   */
  endSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (session === undefined || session.state === 'closed') {
      return false;
    }
    if (session.state === 'collapsed') {
      return true;
    }

    session.state = 'collapsed';
    session.endedAt = this.now();
    this.emit(session, 'collapsed');
    this.scheduleCleanup(session);
    return true;
  }

  /** Pin ("Keep tabs") or unpin a session. */
  pinSession(sessionId: string, pinned = true): boolean {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return false;
    }

    session.pinned = pinned;
    if (pinned) {
      this.cancelCleanup(sessionId);
    } else if (session.state === 'collapsed') {
      this.scheduleCleanup(session);
    }
    return true;
  }

  /** Close a session now and forget its tabs. */
  closeSession(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return false;
    }

    this.cancelCleanup(sessionId);
    session.state = 'closed';
    session.tabs.clear();
    this.sessions.delete(sessionId);
    if (
      session.sessionName !== undefined &&
      this.sessionsByName.get(session.sessionName) === sessionId
    ) {
      this.sessionsByName.delete(session.sessionName);
    }
    this.emit(session, 'closed');
    return true;
  }

  addTab(sessionId: string, tabId: number): boolean {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return false;
    }
    session.tabs.add(tabId);
    return true;
  }

  removeTab(sessionId: string, tabId: number): boolean {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return false;
    }
    return session.tabs.delete(tabId);
  }

  hasTab(sessionId: string, tabId: number): boolean {
    return this.sessions.get(sessionId)?.tabs.has(tabId) ?? false;
  }

  getSessionTabs(sessionId: string): number[] {
    const session = this.sessions.get(sessionId);
    return session === undefined ? [] : [...session.tabs];
  }

  /** Serialize actions on one tab; different tabs run concurrently. */
  async withTabLock<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
    const previous = this.tabLocks.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.tabLocks.set(tabId, tail);

    await previous.catch(() => {
      // A failed action must not wedge the queue for this tab.
    });

    try {
      return await fn();
    } finally {
      release();
      if (this.tabLocks.get(tabId) === tail) {
        this.tabLocks.delete(tabId);
      }
    }
  }

  /** Serialize actions that need the OS-level focused window. */
  async withFocusLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.focusLock;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.focusLock = previous.then(() => gate);

    await previous.catch(() => {
      // Keep the queue moving.
    });

    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Register a connected browser profile (a `tabpilot host`). */
  registerBrowser(input: BrowserRegistration): ConnectedBrowser {
    const browserId = input.browserId ?? deriveBrowserId(input.browser, input.profile);
    const existing = this.browsers.get(browserId);
    const browser: ConnectedBrowser = {
      browserId,
      ...(input.browserAlias === undefined ? {} : { browserAlias: input.browserAlias }),
      browser: input.browser,
      profile: input.profile,
      extVersion: input.extVersion ?? existing?.extVersion ?? '0.0.0',
      focused: false,
      connectedAt: existing?.connectedAt ?? this.now(),
    };
    this.browsers.set(browserId, browser);

    if (input.focused !== false) {
      this.lastFocusedBrowserId = browserId;
    }
    return this.snapshot(browser);
  }

  unregisterBrowser(browserId: string): boolean {
    const existed = this.browsers.delete(browserId);

    // Keep session pins: a pinned session must fail with NO_BROWSER_CONNECTED
    // rather than silently falling back to another connected profile. It
    // recovers when the same immutable id reconnects or the client reselects.
    if (this.lastFocusedBrowserId === browserId) {
      this.lastFocusedBrowserId = this.browsers.keys().next().value;
    }
    return existed;
  }

  listBrowsers(): ConnectedBrowser[] {
    return [...this.browsers.values()].map((browser) => this.snapshot(browser));
  }

  markBrowserFocused(browserId: string): boolean {
    if (!this.browsers.has(browserId)) {
      return false;
    }
    this.lastFocusedBrowserId = browserId;
    return true;
  }

  selectBrowser(sessionId: string, browserId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (session === undefined) {
      return false;
    }
    session.browserId = browserId;
    return true;
  }

  /**
   * Session pin, else the last-focused connected browser, else any browser.
   * A pin is returned even while its profile is disconnected so callers fail
   * with NO_BROWSER_CONNECTED instead of rerouting to another profile.
   */
  getActiveBrowser(sessionId: string): string | undefined {
    const session = this.sessions.get(sessionId);
    if (session?.browserId !== undefined) {
      return session.browserId;
    }

    if (
      this.lastFocusedBrowserId !== undefined &&
      this.browsers.has(this.lastFocusedBrowserId)
    ) {
      return this.lastFocusedBrowserId;
    }

    return this.browsers.keys().next().value;
  }

  /** Stop every timer and forget all state. */
  dispose(): void {
    for (const timer of this.cleanupTimers.values()) {
      clearTimeout(timer);
    }
    this.cleanupTimers.clear();
    this.sessions.clear();
    this.sessionsByName.clear();
    this.browsers.clear();
    this.tabLocks.clear();
    this.lastFocusedBrowserId = undefined;
    this.focusLock = Promise.resolve();
  }

  /**
   * Active or collapsed session for this `--session` name.
   * A hit cancels idle cleanup and marks the session active again.
   */
  private sessionForName(sessionName: string): AgentSession | undefined {
    const indexedId = this.sessionsByName.get(sessionName);
    if (indexedId !== undefined) {
      const indexed = this.sessions.get(indexedId);
      if (
        indexed !== undefined &&
        indexed.state !== 'closed' &&
        indexed.sessionName === sessionName
      ) {
        return indexed;
      }
      this.sessionsByName.delete(sessionName);
    }

    for (const session of this.sessions.values()) {
      if (session.sessionName === sessionName && session.state !== 'closed') {
        this.sessionsByName.set(sessionName, session.sessionId);
        return session;
      }
    }
    return undefined;
  }

  private resumeSession(session: AgentSession, connectionId: string | undefined): AgentSession {
    this.cancelCleanup(session.sessionId);
    const wasCollapsed = session.state === 'collapsed';
    session.state = 'active';
    session.endedAt = undefined;
    if (connectionId !== undefined) {
      session.connectionId = connectionId;
    }
    if (wasCollapsed) {
      this.emit(session, 'active');
    }
    return session;
  }

  private createSessionId(): string {
    for (;;) {
      const sessionId = `s_${randomBytes(4).toString('hex')}`;
      if (!this.sessions.has(sessionId)) {
        return sessionId;
      }
    }
  }

  private snapshot(browser: ConnectedBrowser): ConnectedBrowser {
    return { ...browser, focused: browser.browserId === this.lastFocusedBrowserId };
  }

  private scheduleCleanup(session: AgentSession): void {
    if (session.pinned) {
      return;
    }
    this.cancelCleanup(session.sessionId);
    const timer = setTimeout(() => {
      this.cleanupTimers.delete(session.sessionId);
      this.closeSession(session.sessionId);
    }, this.cleanupDelayMs);
    timer.unref();
    this.cleanupTimers.set(session.sessionId, timer);
  }

  private cancelCleanup(sessionId: string): void {
    const timer = this.cleanupTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.cleanupTimers.delete(sessionId);
    }
  }

  private emit(session: AgentSession, state: SessionState): void {
    try {
      this.onStateChange?.({ session, state });
    } catch {
      // Session bookkeeping must survive a broken listener.
    }
  }
}
