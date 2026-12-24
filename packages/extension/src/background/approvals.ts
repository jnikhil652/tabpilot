/**
 * Site approvals, high-risk confirmations, tab adoption and enterprise policy.
 *
 * Every browser action an agent attempts goes through `checkOriginAccess`.
 * The decision order is fixed and mirrored by the pure helpers below so it can
 * be unit tested without Chrome:
 *
 *   1. built-in blocklist + managed `blockedUrlPatterns`  → `BLOCKED_URL`
 *   2. managed `allowedAgents` (when configured)          → `BLOCKED_URL`
 *   3. a stored `block` rule for the origin               → `BLOCKED_URL`
 *   4. stored `always` / `allow_agent` rules              → allow
 *   5. otherwise queue an `ApprovalRequest` and wait 120 s
 *
 * Grants live in `chrome.storage.local`; enterprise policy is read from
 * `chrome.storage.managed` and never overridden by a stored rule.
 *
 * See `docs/PLAN.md` §6 and `docs/PROTOCOL.md` §4.6–§4.7.
 */

import {
  createToolError,
  isUrlBlocked,
  ManagedPolicySchema,
  TabPilotErrorCode,
  type ManagedPolicy,
} from '@tabpilot/protocol';

import { NEXT_STEPS, ToolError } from './errors.js';

/** `chrome.storage.local` keys owned by this module. */
export const APPROVALS_STORAGE_KEY = 'tabpilot.approvals';
export const SITE_SETTINGS_STORAGE_KEY = 'tabpilot.siteSettings';
export const YOLO_MODE_STORAGE_KEY = 'tabpilot.yoloMode';
/** Chrome normally answers within 3 seconds of a cold start. */
const MANAGED_POLICY_TIMEOUT_MS = 3_000;
export const READ_ONLY_STORAGE_KEY = 'tabpilot.readOnly';
export const REPLAY_STORAGE_KEY = 'tabpilot.replayShots';
export const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;

/** Notification id prefix; the approval id follows it. */
const APPROVAL_NOTIFICATION_PREFIX = 'tabpilot-approval-';

export type ApprovalDecision = 'allow_once' | 'allow_agent' | 'always' | 'block' | 'deny';
export type StoredApprovalDecision = 'always' | 'allow_agent' | 'block';
export type ApprovalKind = 'site' | 'high_risk' | 'adopt' | 'rule' | 'handoff';

export interface ApprovalRule {
  origin: string;
  decision: StoredApprovalDecision;
  /** Present for `allow_agent`: the rule only covers this agent. */
  agent?: string;
  updatedAt: number;
}

export interface PendingApprovalInfo {
  id: string;
  kind: ApprovalKind;
  sessionId: string;
  agentName: string;
  origin: string;
  tool?: string;
  description: string;
  actionText?: string;
  tabId?: number;
  createdAt: number;
  timeoutMs: number;
}

export interface AccessGrant {
  decision: 'always' | 'allow_agent' | 'allow_once';
}

export type AccessEvaluation =
  | { outcome: 'allow'; decision: AccessGrant['decision'] }
  | { outcome: 'queue' }
  | { outcome: 'deny'; code: TabPilotErrorCode; message: string; nextStep?: string };

export interface ApprovalManagerOptions {
  /** Injected `chrome` namespace. Resolved from the global when omitted. */
  chromeApi?: unknown;
  /** Default 120000 ms. */
  timeoutMs?: number;
  /** Default `Date.now`. */
  now?: () => number;
  /** Diagnostics sink. */
  logger?: (message: string) => void;
  /** Called after every stored decision, so the entrypoint can emit an event. */
  onDecision?: (info: PendingApprovalInfo, decision: ApprovalDecision) => void;
}

// ---------------------------------------------------------------------------
// Minimal Chrome surface (structural, so tests can pass tiny fakes)
// ---------------------------------------------------------------------------

interface StorageAreaLike {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

interface RuntimeLike {
  sendMessage?(message: unknown): Promise<unknown>;
}

interface NotificationsLike {
  create?(id: string, options: Record<string, unknown>): Promise<string> | void;
  clear?(id: string): Promise<unknown> | void;
}

interface ChromeLike {
  storage?: { local?: StorageAreaLike; managed?: StorageAreaLike; onChanged?: {
    addListener(listener: (changes: Record<string, { newValue?: unknown }>, area: string) => void): void;
    removeListener?(listener: (changes: Record<string, { newValue?: unknown }>, area: string) => void): void;
  } };
  runtime?: RuntimeLike;
  notifications?: NotificationsLike;
  windows?: { getLastFocused?(): Promise<{ focused?: boolean } | undefined> };
  action?: {
    setBadgeText?: (details: { text: string }) => unknown;
    setBadgeBackgroundColor?: (details: { color: string }) => unknown;
  };
}

interface PendingEntry {
  info: PendingApprovalInfo;
  resolve: (decision: ApprovalDecision) => void;
  reject: (error: ToolError) => void;
  timer?: ReturnType<typeof setTimeout>;
  reminderTimers: Array<ReturnType<typeof setTimeout>>;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

let idCounter = 0;

function newApprovalId(): string {
  const cryptoApi = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (cryptoApi?.randomUUID !== undefined) {
    return `apv_${cryptoApi.randomUUID()}`;
  }
  idCounter += 1;
  return `apv_${Date.now().toString(36)}_${idCounter}`;
}

/** Lower-cased origin of `url`, or `undefined` for non-http(s) schemes. */
export function originOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

function normalizeAgent(agentName: string): string {
  return agentName.trim().toLowerCase();
}

/** Enterprise `allowedAgents`: empty/absent means "no restriction". */
export function isAgentAllowedByPolicy(
  agentName: string,
  managed: ManagedPolicy | undefined,
): boolean {
  const allowed = managed?.allowedAgents;
  if (allowed === undefined || allowed.length === 0) {
    return true;
  }
  const agent = normalizeAgent(agentName);
  return allowed.some((entry) => {
    const candidate = entry.trim().toLowerCase();
    return candidate === '*' || candidate === agent;
  });
}

/** Rules that apply to one origin (block rules have no agent). */
export function findOriginRules(
  origin: string,
  rules: readonly ApprovalRule[],
): ApprovalRule[] {
  const wanted = origin.toLowerCase();
  return rules.filter((rule) => rule.origin.toLowerCase() === wanted);
}

/** True when the origin has an `always` rule or an `allow_agent` rule for this agent. */
export function isOriginAllowlisted(
  origin: string,
  agentName: string,
  rules: readonly ApprovalRule[],
): boolean {
  const agent = normalizeAgent(agentName);
  return findOriginRules(origin, rules).some((rule) => {
    if (rule.decision === 'always') {
      return true;
    }
    return rule.decision === 'allow_agent' && normalizeAgent(rule.agent ?? '') === agent;
  });
}

/**
 * Decide whether a URL may be driven, without any side effects. This is the
 * single source of truth for the approval order documented at the top.
 */
export function evaluateOriginAccess(input: {
  url: string;
  agentName: string;
  rules: readonly ApprovalRule[];
  managed?: ManagedPolicy;
}): AccessEvaluation {
  const blocked = isUrlBlocked(input.url, input.managed?.blockedUrlPatterns ?? []);
  if (blocked.blocked) {
    return {
      outcome: 'deny',
      code: TabPilotErrorCode.BLOCKED_URL,
      message: 'url is blocked — open a different site',
      nextStep: NEXT_STEPS.differentSite,
    };
  }

  if (!isAgentAllowedByPolicy(input.agentName, input.managed)) {
    return {
      outcome: 'deny',
      code: TabPilotErrorCode.BLOCKED_URL,
      message: `agent "${input.agentName}" is not permitted by managed policy — ask your administrator`,
      nextStep: 'Ask your administrator to add this agent to allowedAgents',
    };
  }

  const origin = originOf(input.url);
  if (origin === undefined) {
    return {
      outcome: 'deny',
      code: TabPilotErrorCode.BLOCKED_URL,
      message: 'url is blocked — open a different site',
      nextStep: NEXT_STEPS.differentSite,
    };
  }

  const rules = findOriginRules(origin, input.rules);
  if (rules.some((rule) => rule.decision === 'block')) {
    return {
      outcome: 'deny',
      code: TabPilotErrorCode.BLOCKED_URL,
      message: 'url is blocked — open a different site',
      nextStep: 'Unblock the site in the side panel, then retry',
    };
  }

  if (rules.some((rule) => rule.decision === 'always')) {
    return { outcome: 'allow', decision: 'always' };
  }

  const agent = normalizeAgent(input.agentName);
  if (
    rules.some(
      (rule) => rule.decision === 'allow_agent' && normalizeAgent(rule.agent ?? '') === agent,
    )
  ) {
    return { outcome: 'allow', decision: 'allow_agent' };
  }

  return { outcome: 'queue' };
}

/** Merge a decision into the rule list, returning the new list. */
export function applyDecisionToRules(
  rules: readonly ApprovalRule[],
  origin: string,
  decision: StoredApprovalDecision,
  agentName: string,
  now = Date.now(),
): ApprovalRule[] {
  const agent = normalizeAgent(agentName);
  // Block is origin-wide, always supersedes per-agent grants, and a new grant
  // clears an earlier block so the user can change their mind.
  const kept = rules.filter((rule) => {
    if (rule.origin.toLowerCase() !== origin.toLowerCase()) {
      return true;
    }
    if (decision === 'block') {
      return false;
    }
    if (rule.decision === 'block') {
      return false;
    }
    if (decision === 'always') {
      return false;
    }
    // allow_agent: replace only the same agent's grant.
    return !(rule.decision === 'allow_agent' && normalizeAgent(rule.agent ?? '') === agent);
  });

  const next: ApprovalRule = { origin, decision, updatedAt: now };
  if (decision === 'allow_agent') {
    next.agent = agent;
  }
  kept.push(next);
  return kept;
}

/** Parse the stored rule array defensively (older builds, hand edits). */
export function normalizeRules(value: unknown): ApprovalRule[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const rules: ApprovalRule[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      continue;
    }
    const origin = entry['origin'];
    const decision = entry['decision'];
    if (typeof origin !== 'string' || origin === '') {
      continue;
    }
    if (decision !== 'always' && decision !== 'allow_agent' && decision !== 'block') {
      continue;
    }
    const rule: ApprovalRule = {
      origin,
      decision,
      updatedAt: typeof entry['updatedAt'] === 'number' ? entry['updatedAt'] : 0,
    };
    if (typeof entry['agent'] === 'string' && entry['agent'] !== '') {
      rule.agent = entry['agent'];
    }
    rules.push(rule);
  }
  return rules;
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export class ApprovalManager {
  readonly #chrome: ChromeLike;
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #logger: (message: string) => void;
  readonly #onDecision?: (info: PendingApprovalInfo, decision: ApprovalDecision) => void;
  readonly #pending = new Map<string, PendingEntry>();
  #rules: ApprovalRule[] = [];
  #loaded = false;
  #loadPromise?: Promise<void>;
  #managed?: ManagedPolicy;
  #managedWait?: Promise<void>;
  #panelOpen = false;
  #yoloMode = false;
  #readOnly = false;
  #replayShots = false;
  readonly #onStorageChanged = (changes: Record<string, { newValue?: unknown }>, area: string): void => {
    if (area === 'local' && changes[YOLO_MODE_STORAGE_KEY] !== undefined) {
      this.#applyYoloMode(changes[YOLO_MODE_STORAGE_KEY]?.newValue === true);
    }
    if (area === 'local' && changes[READ_ONLY_STORAGE_KEY] !== undefined) {
      this.#readOnly = changes[READ_ONLY_STORAGE_KEY]?.newValue === true;
    }
    if (area === 'local' && changes[REPLAY_STORAGE_KEY] !== undefined) {
      this.#replayShots = changes[REPLAY_STORAGE_KEY]?.newValue === true;
    }
  };

  constructor(options: ApprovalManagerOptions = {}) {
    this.#chrome =
      (options.chromeApi as ChromeLike | undefined) ??
      (globalThis as { chrome?: ChromeLike }).chrome ??
      {};
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
    this.#logger =
      options.logger ?? ((message: string): void => void console.warn(`[tabpilot] ${message}`));
    this.#onDecision = options.onDecision;
    this.#chrome.storage?.onChanged?.addListener(this.#onStorageChanged);
  }

  async init(): Promise<void> {
    await this.#ensureLoaded();
  }

  get yoloMode(): boolean {
    return this.#yoloMode;
  }

  get readOnly(): boolean {
    return this.#readOnly;
  }

  /** Save replay screenshots for every session in this profile. Off by default. */
  get replayShots(): boolean {
    return this.#replayShots;
  }

  async setReplayShots(enabled: boolean): Promise<void> {
    await this.#ensureLoaded();
    await this.#chrome.storage?.local?.set({ [REPLAY_STORAGE_KEY]: enabled });
    this.#replayShots = enabled;
  }

  /** The user's switch for this browser profile. Agents have no way to change it. */
  async setReadOnly(enabled: boolean): Promise<void> {
    await this.#ensureLoaded();
    await this.#chrome.storage?.local?.set({ [READ_ONLY_STORAGE_KEY]: enabled });
    this.#readOnly = enabled;
  }

  async setYoloMode(enabled: boolean): Promise<void> {
    await this.#ensureLoaded();
    await this.#chrome.storage?.local?.set({ [YOLO_MODE_STORAGE_KEY]: enabled });
    this.#applyYoloMode(enabled);
  }

  #applyYoloMode(enabled: boolean): void {
    this.#yoloMode = enabled;
    if (enabled) {
      for (const [id, entry] of this.#pending) {
        // A handoff waits for the user to do something, so it is not a permission prompt.
        if (entry.info.kind !== 'handoff') {
          void this.resolveApproval(id, 'allow_once');
        }
      }
    }
  }

  /** Tell the manager whether the side panel is currently visible. */
  setPanelOpen(open: boolean): void {
    this.#panelOpen = open;
  }

  get panelOpen(): boolean {
    return this.#panelOpen;
  }

  // -- policy ---------------------------------------------------------------

  /**
   * Every caller shares one read. Chrome can take seconds to load the policy after a
   * start, and sometimes never answers, so the wait is capped. A late answer still
   * applies to every call after it.
   */
  async getManagedPolicy(): Promise<ManagedPolicy> {
    if (this.#managed === undefined) {
      this.#managedWait ??= this.#waitForManagedPolicy();
      await this.#managedWait;
    }
    return this.#managed ?? {};
  }

  async #waitForManagedPolicy(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = this.#readManagedPolicy().then((policy) => {
      this.#managed = policy;
    });
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.#logger('Chrome did not return the managed policy in time; continuing without it');
        resolve();
      }, MANAGED_POLICY_TIMEOUT_MS);
    });
    await Promise.race([read, timeout]);
    clearTimeout(timer);
  }

  async #readManagedPolicy(): Promise<ManagedPolicy> {
    const managed = this.#chrome.storage?.managed;
    if (managed === undefined) {
      return {};
    }
    try {
      const parsed = ManagedPolicySchema.safeParse(await managed.get());
      if (parsed.success) {
        return parsed.data;
      }
      this.#logger('managed policy did not match managed_schema.json; ignoring it');
    } catch (cause) {
      this.#logger(`cannot read managed policy: ${messageOf(cause)}`);
    }
    return {};
  }

  async reloadManagedPolicy(): Promise<ManagedPolicy> {
    this.#managed = undefined;
    this.#managedWait = undefined;
    return this.getManagedPolicy();
  }

  // -- rule persistence -----------------------------------------------------

  async listRules(): Promise<ApprovalRule[]> {
    await this.#ensureLoaded();
    return this.#rules.map((rule) => ({ ...rule }));
  }

  async setRule(rule: {
    origin: string;
    decision: StoredApprovalDecision;
    agent?: string;
  }): Promise<ApprovalRule[]> {
    await this.#ensureLoaded();
    this.#rules = applyDecisionToRules(
      this.#rules,
      rule.origin,
      rule.decision,
      rule.agent ?? '',
      this.#now(),
    );
    await this.#persist();
    return this.listRules();
  }

  async removeRule(origin: string, agent?: string): Promise<ApprovalRule[]> {
    await this.#ensureLoaded();
    const wantedOrigin = origin.toLowerCase();
    const wantedAgent = agent === undefined ? undefined : normalizeAgent(agent);
    this.#rules = this.#rules.filter((rule) => {
      if (rule.origin.toLowerCase() !== wantedOrigin) {
        return true;
      }
      if (wantedAgent === undefined) {
        return false;
      }
      return rule.decision !== 'allow_agent' || normalizeAgent(rule.agent ?? '') !== wantedAgent;
    });
    await this.#persist();
    return this.listRules();
  }

  // -- per-site settings ----------------------------------------------------

  async isEvalJsAllowed(url: string): Promise<boolean> {
    const origin = originOf(url);
    if (origin === undefined) {
      return false;
    }
    const settings = await this.#readSiteSettings();
    return settings[origin]?.evalJs !== false;
  }

  async setEvalJsAllowed(url: string, allowed: boolean): Promise<void> {
    const origin = originOf(url);
    if (origin === undefined) {
      throw new ToolError(
        TabPilotErrorCode.BLOCKED_URL,
        'url is blocked — open a different site',
        NEXT_STEPS.differentSite,
      );
    }
    const settings = await this.#readSiteSettings();
    settings[origin] = { ...settings[origin], evalJs: allowed };
    await this.#writeSetting(SITE_SETTINGS_STORAGE_KEY, settings);
  }

  /** Side-panel settings: `{ evalJs: { "https://example.com": false } }`. */
  async updateSettings(settings: { evalJs?: Record<string, boolean> }): Promise<void> {
    const current = await this.#readSiteSettings();
    for (const [origin, allowed] of Object.entries(settings.evalJs ?? {})) {
      current[origin.toLowerCase()] = { ...current[origin.toLowerCase()], evalJs: allowed };
    }
    await this.#writeSetting(SITE_SETTINGS_STORAGE_KEY, current);
  }

  // -- access checks --------------------------------------------------------

  /**
   * Resolve access to `url` for one agent. Allows immediately when a rule or
   * policy covers it, otherwise queues an approval and waits `timeoutMs`.
   */
  async checkOriginAccess(
    sessionId: string,
    agentName: string,
    url: string,
    tool?: string,
  ): Promise<AccessGrant> {
    await this.#ensureLoaded();
    const managed = await this.getManagedPolicy();
    const evaluation = evaluateOriginAccess({
      url,
      agentName,
      rules: this.#rules,
      managed,
    });

    if (evaluation.outcome === 'allow') {
      return { decision: evaluation.decision };
    }
    if (evaluation.outcome === 'deny') {
      throw new ToolError(evaluation.code, evaluation.message, evaluation.nextStep);
    }
    if (this.#yoloMode) {
      return { decision: 'allow_once' };
    }

    const origin = originOf(url);
    if (origin === undefined) {
      throw new ToolError(
        TabPilotErrorCode.BLOCKED_URL,
        'url is blocked — open a different site',
        NEXT_STEPS.differentSite,
      );
    }

    const decision = await this.#request({
      kind: 'site',
      sessionId,
      agentName,
      origin,
      description: `${agentName} wants to act on ${origin}`,
      ...(tool === undefined ? {} : { tool }),
    });

    if (decision === 'deny' || decision === 'block') {
      throw new ToolError(
        TabPilotErrorCode.SITE_NOT_APPROVED,
        'site not approved — waiting for user in side panel',
        NEXT_STEPS.approval,
        { origin },
      );
    }

    return {
      decision: decision === 'allow_agent' || decision === 'always' ? decision : 'allow_once',
    };
  }

  /** Confirm a high-risk click on a site that is not allowlisted for everyone. */
  async requestHighRiskConfirmation(input: {
    sessionId: string;
    agentName: string;
    origin: string;
    tool?: string;
    description: string;
    actionText?: string;
    tabId?: number;
  }): Promise<void> {
    await this.#ensureLoaded();
    if (this.#yoloMode) {
      return;
    }
    if (
      findOriginRules(input.origin, this.#rules).some((rule) => rule.decision === 'always')
    ) {
      return;
    }

    const decision = await this.#request({
      kind: 'high_risk',
      sessionId: input.sessionId,
      agentName: input.agentName,
      origin: input.origin,
      description: input.description,
      ...(input.tool === undefined ? {} : { tool: input.tool }),
      ...(input.actionText === undefined ? {} : { actionText: input.actionText }),
      ...(input.tabId === undefined ? {} : { tabId: input.tabId }),
    });

    if (decision === 'deny' || decision === 'block') {
      throw new ToolError(
        TabPilotErrorCode.HIGH_RISK_DENIED,
        'high-risk action denied — the user rejected the confirmation',
        'Ask the user to perform the action, or choose a different element',
        { origin: input.origin },
      );
    }
    await this.#storeIfGranted(input.origin, input.agentName, decision);
  }

  /** A site rule asks every time, except in YOLO mode. The answer is never stored. */
  async requestRuleConfirmation(
    input: Omit<PendingApprovalInfo, 'id' | 'kind' | 'createdAt' | 'timeoutMs'>,
  ): Promise<void> {
    await this.#ensureLoaded();
    if (this.#yoloMode) {
      return;
    }
    const decision = await this.#request({ ...input, kind: 'rule' });
    if (decision === 'deny' || decision === 'block') {
      throw new ToolError(
        TabPilotErrorCode.POLICY_DENIED,
        'the user refused this action',
        'Do not retry it another way; ask the user how to continue',
      );
    }
  }

  /** Wait for the user to finish in a tab. `onOpen` gets the id to settle it early. */
  async requestHandoff(
    input: Omit<PendingApprovalInfo, 'id' | 'kind' | 'createdAt' | 'timeoutMs'>,
    timeoutMs: number,
    onOpen: (id: string) => void,
  ): Promise<void> {
    await this.#ensureLoaded();
    const decision = await this.#request({ ...input, kind: 'handoff' }, { timeoutMs, onOpen });
    if (decision === 'deny' || decision === 'block') {
      throw new ToolError(
        TabPilotErrorCode.POLICY_DENIED,
        'the user cancelled the handoff',
        'Ask the user how to continue',
      );
    }
  }

  /** Ask the user to let a session adopt one of their existing tabs. */
  async requestAdoptApproval(input: {
    sessionId: string;
    agentName: string;
    tabId: number;
    url: string;
    description?: string;
  }): Promise<void> {
    await this.#ensureLoaded();
    if (this.#yoloMode) {
      // No prompt, but the blocklist, block rules and managed policy still apply.
      await this.checkOriginAccess(input.sessionId, input.agentName, input.url, 'tabs_adopt');
      return;
    }
    const origin = originOf(input.url) ?? 'unknown origin';
    const decision = await this.#request({
      kind: 'adopt',
      sessionId: input.sessionId,
      agentName: input.agentName,
      origin,
      tabId: input.tabId,
      tool: 'tabs_adopt',
      description:
        input.description ?? `${input.agentName} wants to take over the tab "${input.url}"`,
    });

    if (decision === 'deny' || decision === 'block') {
      throw new ToolError(
        TabPilotErrorCode.HIGH_RISK_DENIED,
        'high-risk action denied — the user rejected the confirmation',
        'Open a tab with tabs_create instead',
        { tabId: input.tabId, origin },
      );
    }
    if (this.#yoloMode) {
      // YOLO mode may have been turned on while this waited.
      await this.checkOriginAccess(input.sessionId, input.agentName, input.url, 'tabs_adopt');
    }
    if (origin !== 'unknown origin') {
      await this.#storeIfGranted(origin, input.agentName, decision);
    }
  }

  // -- pending queue --------------------------------------------------------

  listPending(): PendingApprovalInfo[] {
    return [...this.#pending.values()].map((entry) => Object.assign({}, entry.info));
  }

  /** Settle one pending approval from the side panel. */
  async resolveApproval(id: string, decision: ApprovalDecision): Promise<boolean> {
    const entry = this.#pending.get(id);
    if (entry === undefined) {
      return false;
    }
    this.#pending.delete(id);
    this.#syncBadge();
    this.#clearEntryTimers(entry);
    this.#clearNotification(id);

    const oneTime = entry.info.kind === 'rule' || entry.info.kind === 'handoff';
    if (!oneTime && (decision === 'allow_agent' || decision === 'always' || decision === 'block')) {
      await this.#storeIfGranted(entry.info.origin, entry.info.agentName, decision);
    }

    entry.resolve(decision);
    this.#notifyPanel({ type: 'approval_resolved', id, decision, approval: entry.info });
    this.#notifyDecision(entry.info, decision);
    return true;
  }

  /** Pending approval behind a notification id (`tabpilot-approval-<id>`), if any. */
  approvalForNotification(notificationId: string): PendingApprovalInfo | undefined {
    if (!notificationId.startsWith(APPROVAL_NOTIFICATION_PREFIX)) {
      return undefined;
    }
    const entry = this.#pending.get(notificationId.slice(APPROVAL_NOTIFICATION_PREFIX.length));
    return entry === undefined ? undefined : { ...entry.info };
  }

  /** Settle an approval from a notification button. False when nothing matched. */
  async handleNotificationButton(notificationId: string, buttonIndex: number): Promise<boolean> {
    const info = this.approvalForNotification(notificationId);
    if (info === undefined) {
      return false;
    }
    if (info.kind === 'handoff') {
      return buttonIndex === 0 ? this.resolveApproval(info.id, 'allow_once') : false;
    }
    if (buttonIndex === 0) {
      return this.resolveApproval(info.id, 'allow_once');
    }
    return buttonIndex === 1 ? this.resolveApproval(info.id, 'deny') : false;
  }

  /** Reject every pending approval, e.g. on the kill switch. */
  cancelAll(
    code: TabPilotErrorCode = TabPilotErrorCode.APPROVAL_TIMEOUT,
    message = 'approval timed out — approve the site in the side panel and retry',
  ): void {
    for (const [id, entry] of this.#pending) {
      this.#pending.delete(id);
      this.#syncBadge();
      this.#clearEntryTimers(entry);
      this.#clearNotification(id);
      entry.reject(new ToolError(code, message, NEXT_STEPS.approval, { origin: entry.info.origin }));
      this.#notifyPanel({ type: 'approval_resolved', id, decision: 'deny', approval: entry.info });
    }
  }

  /** Stop every timer; used by tests and the kill switch. */
  dispose(): void {
    this.cancelAll();
    this.#chrome.storage?.onChanged?.removeListener?.(this.#onStorageChanged);
  }

  // -- internals ------------------------------------------------------------

  async #ensureLoaded(): Promise<void> {
    if (this.#loaded) {
      return;
    }
    this.#loadPromise ??= this.#load();
    await this.#loadPromise;
  }

  async #load(): Promise<void> {
    const local = this.#chrome.storage?.local;
    if (local !== undefined) {
      try {
        const raw = await local.get([
          APPROVALS_STORAGE_KEY,
          YOLO_MODE_STORAGE_KEY,
          READ_ONLY_STORAGE_KEY,
          REPLAY_STORAGE_KEY,
        ]);
        this.#replayShots = raw[REPLAY_STORAGE_KEY] === true;
        this.#readOnly = raw[READ_ONLY_STORAGE_KEY] === true;
        this.#rules = normalizeRules(raw[APPROVALS_STORAGE_KEY]);
        this.#applyYoloMode(raw[YOLO_MODE_STORAGE_KEY] === true);
      } catch (cause) {
        this.#logger(`cannot read approval rules: ${messageOf(cause)}`);
      }
    }
    this.#loaded = true;
  }

  async #persist(): Promise<void> {
    const local = this.#chrome.storage?.local;
    if (local === undefined) {
      return;
    }
    try {
      await local.set({ [APPROVALS_STORAGE_KEY]: this.#rules });
    } catch (cause) {
      this.#logger(`cannot store approval rules: ${messageOf(cause)}`);
    }
  }

  async #storeIfGranted(
    origin: string,
    agentName: string,
    decision: ApprovalDecision,
  ): Promise<void> {
    if (decision === 'allow_agent' || decision === 'always' || decision === 'block') {
      this.#rules = applyDecisionToRules(
        this.#rules,
        origin,
        decision,
        agentName,
        this.#now(),
      );
      await this.#persist();
    }
  }

  async #readSiteSettings(): Promise<Record<string, { evalJs?: boolean }>> {
    const local = this.#chrome.storage?.local;
    if (local === undefined) {
      return {};
    }
    try {
      const raw = await local.get(SITE_SETTINGS_STORAGE_KEY);
      const value = raw[SITE_SETTINGS_STORAGE_KEY];
      if (!isRecord(value)) {
        return {};
      }
      const settings: Record<string, { evalJs?: boolean }> = {};
      for (const [origin, entry] of Object.entries(value)) {
        if (isRecord(entry)) {
          settings[origin.toLowerCase()] = {
            evalJs: typeof entry['evalJs'] === 'boolean' ? entry['evalJs'] : undefined,
          };
        }
      }
      return settings;
    } catch (cause) {
      this.#logger(`cannot read site settings: ${messageOf(cause)}`);
      return {};
    }
  }

  async #writeSetting(key: string, value: unknown): Promise<void> {
    const local = this.#chrome.storage?.local;
    if (local === undefined) {
      return;
    }
    try {
      await local.set({ [key]: value });
    } catch (cause) {
      this.#logger(`cannot store ${key}: ${messageOf(cause)}`);
    }
  }

  #request(
    input: Omit<PendingApprovalInfo, 'id' | 'createdAt' | 'timeoutMs'>,
    options: { timeoutMs?: number; onOpen?: (id: string) => void } = {},
  ): Promise<ApprovalDecision> {
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs;
    const info: PendingApprovalInfo = {
      ...input,
      id: newApprovalId(),
      createdAt: this.#now(),
      timeoutMs,
    };

    return new Promise<ApprovalDecision>((resolve, reject) => {
      const entry: PendingEntry = { info, resolve, reject, reminderTimers: [] };
      if (timeoutMs > 0) {
        const timer = setTimeout(() => {
          this.#pending.delete(info.id);
          this.#clearEntryTimers(entry);
          this.#clearNotification(info.id);
          this.#syncBadge();
          reject(
            new ToolError(
              TabPilotErrorCode.APPROVAL_TIMEOUT,
              info.kind === 'handoff'
                ? 'the user did not finish in time — ask them before trying again'
                : 'approval timed out — approve the site in the side panel and retry',
              info.kind === 'handoff' ? 'Ask the user how to continue' : NEXT_STEPS.approval,
              { origin: info.origin },
            ),
          );
          this.#notifyPanel({
            type: 'approval_resolved',
            id: info.id,
            decision: 'deny',
            approval: info,
          });
        }, timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        entry.timer = timer;
      }

      // Nudge again if nobody answers: once at 60 s, plus once 15 s before the
      // timeout on long waits. No-timeout approvals only get the 60 s one.
      if (timeoutMs <= 0 || timeoutMs > 60_000) {
        entry.reminderTimers.push(this.#scheduleReminder(info, 60_000));
      }
      if (timeoutMs > 90_000) {
        entry.reminderTimers.push(this.#scheduleReminder(info, timeoutMs - 15_000));
      }

      this.#pending.set(info.id, entry);
      options.onOpen?.(info.id);
      this.#syncBadge();
      this.#notifyPanel({ type: 'approval_pending', approval: info });
      this.#notifyIfNeeded(info);
    });
  }

  #syncBadge(): void {
    try {
      const action = this.#chrome.action;
      if (this.#pending.size > 0) {
        void Promise.resolve(action?.setBadgeBackgroundColor?.({ color: '#f59e0b' })).catch(() => {});
      }
      void Promise.resolve(
        action?.setBadgeText?.({ text: this.#pending.size > 0 ? '!' : '' }),
      ).catch(() => {});
    } catch {
      // The toolbar badge is best effort.
    }
  }

  #notifyPanel(message: Record<string, unknown>): void {
    const runtime = this.#chrome.runtime;
    if (runtime?.sendMessage === undefined) {
      return;
    }
    try {
      const result = runtime.sendMessage(message);
      if (result instanceof Promise) {
        result.catch(() => {
          // No side panel is listening; the notification is the fallback.
        });
      }
    } catch {
      // A closed panel must never break the tool call.
    }
  }

  #clearEntryTimers(entry: PendingEntry): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
    }
    for (const timer of entry.reminderTimers) {
      clearTimeout(timer);
    }
  }

  #scheduleReminder(info: PendingApprovalInfo, delayMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.#notifyIfNeeded(info, true);
    }, delayMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    return timer;
  }

  /**
   * Whether to pop a notification: always, unless the side panel is open in a
   * Chrome window that actually has focus. An unreadable focus state counts as
   * unfocused, so the user still gets told.
   */
  async #shouldNotify(): Promise<boolean> {
    if (!this.#panelOpen) {
      return true;
    }
    let focused = false;
    try {
      focused = (await this.#chrome.windows?.getLastFocused?.())?.focused === true;
    } catch {
      focused = false;
    }
    return !focused;
  }

  /** Fire-and-forget: the focus check must never delay or break the approval. */
  #notifyIfNeeded(info: PendingApprovalInfo, reminder = false): void {
    void this.#shouldNotify()
      .then((shouldNotify) => {
        if (shouldNotify && this.#pending.has(info.id)) {
          this.#showNotification(info, reminder);
        }
      })
      .catch(() => {
        // Notifications are best effort.
      });
  }

  #clearNotification(id: string): void {
    try {
      const cleared = this.#chrome.notifications?.clear?.(`${APPROVAL_NOTIFICATION_PREFIX}${id}`);
      if (cleared instanceof Promise) {
        cleared.catch(() => {
          // Notifications are best effort.
        });
      }
    } catch {
      // Notifications are best effort.
    }
  }

  #showNotification(info: PendingApprovalInfo, reminder = false): void {
    const notifications = this.#chrome.notifications;
    if (notifications?.create === undefined) {
      return;
    }
    try {
      const baseTitle =
        info.kind === 'handoff' ? 'Your agent needs you' : 'TabPilot needs your approval';
      const created = notifications.create(`${APPROVAL_NOTIFICATION_PREFIX}${info.id}`, {
        type: 'basic',
        iconUrl: 'icons/icon-128.png',
        title: reminder ? `Still waiting: ${baseTitle}` : baseTitle,
        message: info.description,
        priority: 2,
        requireInteraction: true,
        buttons:
          info.kind === 'handoff'
            ? [{ title: "I'm done" }]
            : [{ title: 'Allow once' }, { title: 'Deny' }],
      });
      if (created instanceof Promise) {
        created.catch(() => {
          // Notifications are best effort.
        });
      }
    } catch (cause) {
      this.#logger(`cannot show notification: ${messageOf(cause)}`);
    }
  }

  #notifyDecision(info: PendingApprovalInfo, decision: ApprovalDecision): void {
    try {
      this.#onDecision?.(info, decision);
    } catch (cause) {
      this.#logger(`approval decision listener failed: ${messageOf(cause)}`);
    }
  }
}

/** Convenience: the payload shape a failed access check would have carried. */
export function blockedUrlPayload(url: string): ReturnType<typeof createToolError> {
  return createToolError(
    TabPilotErrorCode.BLOCKED_URL,
    'url is blocked — open a different site',
    NEXT_STEPS.differentSite,
    { url },
  );
}
