import { useEffect, useRef, useState } from 'preact/hooks';

/**
 * Side panel IPC matches `src/background/index.ts`:
 * get_state, resolve_approval, toggle_kill_switch, pin_session, end_session,
 * update_settings, panel_visible, plus broadcasts tabpilot_state,
 * approval_pending and approval_resolved.
 */

const APPROVALS_KEY = 'tabpilot.approvals';
const SITE_SETTINGS_KEY = 'tabpilot.siteSettings';
const IDLE_KEY = 'tabpilot.idleDetachMs';
const DEFAULT_IDLE_MS = 30_000;

type TabId = 'sessions' | 'activity' | 'settings';
type ApprovalDecision = 'allow_once' | 'allow_agent' | 'always' | 'block' | 'deny';
type StoredDecision = 'always' | 'allow_agent' | 'block';
type ActivityStatus = 'ok' | 'error' | 'pending';

interface NativeStatus {
  connected: boolean;
  reconnectAttempt: number;
  queued: number;
  lastError?: string;
}

interface SessionSummary {
  sessionId: string;
  agentName: string;
  label: string;
  color: string;
  tabCount: number;
  pinned: boolean;
  collapsed: boolean;
}

interface PendingApproval {
  id: string;
  kind: string;
  sessionId: string;
  agentName: string;
  origin: string;
  tool?: string;
  description: string;
  actionText?: string;
  createdAt: number;
}

interface PanelState {
  killSwitchActive: boolean;
  native: NativeStatus;
  identity: BrowserIdentityState;
  sessions: SessionSummary[];
  pendingApprovals: PendingApproval[];
  attachedTabs: number[];
}

interface BrowserIdentityState {
  loaded: boolean;
  browserId?: string;
  browserAlias?: string;
  error?: string;
}

interface OriginRule {
  origin: string;
  decision: StoredDecision;
  agent?: string;
  updatedAt: number;
}

interface ActivityEvent {
  id: string;
  ts: number;
  agent: string;
  tool: string;
  origin: string;
  status: ActivityStatus;
  durationMs?: number;
}

const EMPTY_STATE: PanelState = {
  killSwitchActive: false,
  native: { connected: false, reconnectAttempt: 0, queued: 0 },
  identity: { loaded: false },
  sessions: [],
  pendingApprovals: [],
  attachedTabs: [],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function runtime(): typeof chrome.runtime | undefined {
  if (typeof chrome === 'undefined') {
    return undefined;
  }
  return chrome.runtime;
}

function storageLocal(): chrome.storage.LocalStorageArea | undefined {
  if (typeof chrome === 'undefined') {
    return undefined;
  }
  return chrome.storage?.local;
}

async function send(message: Record<string, unknown>): Promise<unknown> {
  const api = runtime();
  if (api?.sendMessage === undefined) {
    return undefined;
  }
  return api.sendMessage(message);
}

function iconUrl(): string {
  const api = runtime();
  if (api?.getURL !== undefined) {
    return api.getURL('icons/icon.svg');
  }
  return 'icons/icon.svg';
}

function shortcutLabel(): string {
  const platform = typeof navigator === 'undefined' ? '' : navigator.platform;
  return /mac/i.test(platform) ? '⌘⇧.' : 'Ctrl+Shift+.';
}

function kindLabel(kind: string): string {
  if (kind === 'adopt') {
    return 'Tab adoption';
  }
  if (kind === 'high_risk') {
    return 'High-risk action';
  }
  return 'Site approval';
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined) {
    return '—';
  }
  if (ms < 1000) {
    return `${Math.max(0, Math.round(ms))} ms`;
  }
  return `${(ms / 1000).toFixed(1)} s`;
}

function decisionLabel(decision: StoredDecision, agent: string | undefined): string {
  if (decision === 'block') {
    return 'Block';
  }
  if (decision === 'allow_agent') {
    return `Allow ${agent ?? 'agent'}`;
  }
  return 'Always';
}

function normalizeOrigin(input: string): string | undefined {
  const trimmed = input.trim();
  if (trimmed === '') {
    return undefined;
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return undefined;
    }
    return url.origin.toLowerCase();
  } catch {
    return undefined;
  }
}

const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Mirrors `BrowserAliasSchema`; an empty value means "clear the alias". */
function validateAlias(input: string): string | undefined {
  const trimmed = input.trim();
  if (trimmed === '') {
    return undefined;
  }
  if (trimmed.length > 64) {
    return 'Use 64 characters or fewer.';
  }
  if (!ALIAS_PATTERN.test(trimmed)) {
    return 'Start with a letter or digit; use letters, digits, hyphens or underscores.';
  }
  return undefined;
}

function parseApproval(value: unknown): PendingApproval | undefined {
  if (!isRecord(value) || asString(value['id']) === undefined) {
    return undefined;
  }
  return {
    id: asString(value['id']) ?? '',
    kind: asString(value['kind']) ?? 'site',
    sessionId: asString(value['sessionId']) ?? '',
    agentName: asString(value['agentName']) ?? 'Agent',
    origin: asString(value['origin']) ?? '',
    ...(asString(value['tool']) === undefined ? {} : { tool: asString(value['tool']) }),
    description: asString(value['description']) ?? 'Approval needed',
    ...(asString(value['actionText']) === undefined
      ? {}
      : { actionText: asString(value['actionText']) }),
    createdAt: asNumber(value['createdAt']) ?? Date.now(),
  };
}

function parseSession(value: unknown): SessionSummary | undefined {
  if (!isRecord(value) || asString(value['sessionId']) === undefined) {
    return undefined;
  }
  const sessionId = asString(value['sessionId']) ?? '';
  return {
    sessionId,
    agentName: asString(value['agentName']) ?? 'Agent',
    label: asString(value['label']) ?? sessionId,
    color: asString(value['color']) ?? 'grey',
    tabCount: asNumber(value['tabCount']) ?? 0,
    pinned: asBoolean(value['pinned']) ?? false,
    collapsed: asBoolean(value['collapsed']) ?? false,
  };
}

function parseState(value: unknown): PanelState {
  if (!isRecord(value)) {
    return EMPTY_STATE;
  }
  const native = isRecord(value['native']) ? value['native'] : {};
  const identityRaw = isRecord(value['identity']) ? value['identity'] : {};
  const browserId = asString(identityRaw['browserId']);
  const browserAlias = asString(identityRaw['browserAlias']);
  const identityError = asString(identityRaw['error']);
  const sessions = Array.isArray(value['sessions'])
    ? value['sessions'].flatMap((entry) => {
        const session = parseSession(entry);
        return session === undefined ? [] : [session];
      })
    : [];
  const pendingApprovals = Array.isArray(value['pendingApprovals'])
    ? value['pendingApprovals'].flatMap((entry) => {
        const approval = parseApproval(entry);
        return approval === undefined ? [] : [approval];
      })
    : [];
  const lastError = asString(native['lastError']);
  return {
    killSwitchActive: asBoolean(value['killSwitchActive']) ?? false,
    native: {
      connected: asBoolean(native['connected']) ?? false,
      reconnectAttempt: asNumber(native['reconnectAttempt']) ?? 0,
      queued: asNumber(native['queued']) ?? 0,
      ...(lastError === undefined ? {} : { lastError }),
    },
    identity: {
      loaded: asBoolean(identityRaw['loaded']) ?? false,
      ...(browserId === undefined ? {} : { browserId }),
      ...(browserAlias === undefined ? {} : { browserAlias }),
      ...(identityError === undefined ? {} : { error: identityError }),
    },
    sessions,
    pendingApprovals,
    attachedTabs: Array.isArray(value['attachedTabs'])
      ? value['attachedTabs'].filter((entry): entry is number => typeof entry === 'number')
      : [],
  };
}

function parseRules(value: unknown): OriginRule[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const rules: OriginRule[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) {
      continue;
    }
    const origin = asString(entry['origin']);
    const decision = entry['decision'];
    if (origin === undefined || origin === '') {
      continue;
    }
    if (decision !== 'always' && decision !== 'allow_agent' && decision !== 'block') {
      continue;
    }
    const agent = asString(entry['agent']);
    rules.push({
      origin,
      decision,
      updatedAt: asNumber(entry['updatedAt']) ?? 0,
      ...(agent === undefined || agent === '' ? {} : { agent }),
    });
  }
  return rules;
}

function parseEvalJs(value: unknown): Record<string, boolean> {
  if (!isRecord(value)) {
    return {};
  }
  const mapped: Record<string, boolean> = {};
  for (const [origin, entry] of Object.entries(value)) {
    if (isRecord(entry) && typeof entry['evalJs'] === 'boolean') {
      mapped[origin.toLowerCase()] = entry['evalJs'];
    }
  }
  return mapped;
}

let activitySeq = 0;

function nextActivityId(): string {
  activitySeq += 1;
  return `act_${activitySeq}`;
}

export function App() {
  const [tab, setTab] = useState<TabId>('sessions');
  const [state, setState] = useState<PanelState>(EMPTY_STATE);
  const [activity, setActivity] = useState<ActivityEvent[]>([]);
  const [rules, setRules] = useState<OriginRule[]>([]);
  const [evalJs, setEvalJs] = useState<Record<string, boolean>>({});
  const [idleSeconds, setIdleSeconds] = useState(String(DEFAULT_IDLE_MS / 1000));
  const [originInput, setOriginInput] = useState('');
  const [ruleDecision, setRuleDecision] = useState<StoredDecision>('always');
  const [agentInput, setAgentInput] = useState('');
  const [evalOrigin, setEvalOrigin] = useState('');
  const [error, setError] = useState('');
  const [aliasInput, setAliasInput] = useState('');
  const [aliasFeedback, setAliasFeedback] = useState<
    { kind: 'ok' | 'error'; message: string } | undefined
  >(undefined);
  const aliasEdited = useRef(false);

  const pushActivity = (event: Omit<ActivityEvent, 'id' | 'ts'> & { ts?: number }): void => {
    const { ts, ...rest } = event;
    const entry: ActivityEvent = { id: nextActivityId(), ts: ts ?? Date.now(), ...rest };
    setActivity((current) => [entry, ...current].slice(0, 80));
  };

  const refresh = async (): Promise<void> => {
    const response = await send({ type: 'get_state' });
    if (isRecord(response) && response['ok'] === true) {
      setState(parseState(response['state']));
      setError('');
    }
  };

  const loadSettings = async (): Promise<void> => {
    const local = storageLocal();
    if (local === undefined) {
      return;
    }
    const raw = await local.get([APPROVALS_KEY, SITE_SETTINGS_KEY, IDLE_KEY]);
    setRules(parseRules(raw[APPROVALS_KEY]));
    setEvalJs(parseEvalJs(raw[SITE_SETTINGS_KEY]));
    const idle = asNumber(raw[IDLE_KEY]);
    if (idle !== undefined) {
      setIdleSeconds(String(Math.max(0, Math.round(idle / 1000))));
    }
  };

  useEffect(() => {
    void send({ type: 'panel_visible', visible: true });
    void refresh();
    void loadSettings();

    const timer = setInterval(() => {
      void refresh();
    }, 2000);

    const api = runtime();
    const onMessage = (message: unknown): void => {
      if (!isRecord(message) || message['target'] === 'offscreen') {
        return;
      }
      const type = asString(message['type']);
      if (type === 'tabpilot_state' && isRecord(message['payload'])) {
        const payload = message['payload'];
        const active = asBoolean(payload['killSwitchActive']);
        if (active !== undefined) {
          setState((current) => ({ ...current, killSwitchActive: active }));
          pushActivity({
            agent: 'You',
            tool: 'kill_switch',
            origin: '',
            status: active ? 'error' : 'ok',
          });
        }
        if ('browserAlias' in payload) {
          const alias = asString(payload['browserAlias']);
          setState((current) => {
            const nextIdentity = { ...current.identity, loaded: true };
            if (alias === undefined) {
              delete nextIdentity.browserAlias;
            } else {
              nextIdentity.browserAlias = alias;
            }
            return { ...current, identity: nextIdentity };
          });
        }
        return;
      }
      if (type === 'approval_pending') {
        const approval = parseApproval(message['approval']);
        if (approval === undefined) {
          return;
        }
        setState((current) => ({
          ...current,
          pendingApprovals: [
            approval,
            ...current.pendingApprovals.filter((entry) => entry.id !== approval.id),
          ],
        }));
        pushActivity({
          agent: approval.agentName,
          tool: approval.tool ?? approval.kind,
          origin: approval.origin,
          status: 'pending',
          ts: approval.createdAt,
        });
        return;
      }
      if (type === 'approval_resolved') {
        const id = asString(message['id']);
        const approval = parseApproval(message['approval']);
        const decision = asString(message['decision']);
        if (id !== undefined) {
          setState((current) => ({
            ...current,
            pendingApprovals: current.pendingApprovals.filter((entry) => entry.id !== id),
          }));
        }
        if (approval !== undefined) {
          const denied = decision === 'deny' || decision === 'block';
          pushActivity({
            agent: approval.agentName,
            tool: approval.tool ?? approval.kind,
            origin: approval.origin,
            status: denied ? 'error' : 'ok',
            durationMs: Math.max(0, Date.now() - approval.createdAt),
          });
        }
        void loadSettings();
      }
    };

    api?.onMessage.addListener(onMessage);
    const storageApi = typeof chrome === 'undefined' ? undefined : chrome.storage;
    const onStorage = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ): void => {
      if (area !== 'local') {
        return;
      }
      if (
        changes[APPROVALS_KEY] !== undefined ||
        changes[SITE_SETTINGS_KEY] !== undefined ||
        changes[IDLE_KEY] !== undefined
      ) {
        void loadSettings();
      }
    };
    storageApi?.onChanged.addListener(onStorage);

    const onHide = (): void => {
      void send({ type: 'panel_visible', visible: false });
    };
    window.addEventListener('pagehide', onHide);

    return () => {
      clearInterval(timer);
      api?.onMessage.removeListener(onMessage);
      storageApi?.onChanged.removeListener(onStorage);
      window.removeEventListener('pagehide', onHide);
      void send({ type: 'panel_visible', visible: false });
    };
  }, []);

  useEffect(() => {
    if (!state.identity.loaded || aliasEdited.current) {
      return;
    }
    setAliasInput(state.identity.browserAlias ?? '');
  }, [state.identity.loaded, state.identity.browserAlias]);

  const fail = (response: unknown, fallback: string): boolean => {
    if (!isRecord(response) || response['ok'] !== true) {
      const message = isRecord(response) ? asString(response['error']) : undefined;
      setError(message ?? fallback);
      return true;
    }
    setError('');
    return false;
  };

  const toggleKill = async (): Promise<void> => {
    const active = !state.killSwitchActive;
    const response = await send({
      type: 'toggle_kill_switch',
      active,
      reason: active ? 'panel' : 'resume',
    });
    if (fail(response, 'Could not change the kill switch')) {
      return;
    }
    if (isRecord(response) && asBoolean(response['killSwitchActive']) !== undefined) {
      setState((current) => ({
        ...current,
        killSwitchActive: asBoolean(response['killSwitchActive']) ?? active,
      }));
    }
  };

  const resolve = async (id: string, decision: ApprovalDecision): Promise<void> => {
    const response = await send({ type: 'resolve_approval', id, decision });
    if (fail(response, 'Could not resolve the approval')) {
      return;
    }
    setState((current) => ({
      ...current,
      pendingApprovals: current.pendingApprovals.filter((entry) => entry.id !== id),
    }));
    void refresh();
  };

  const pin = async (sessionId: string, pinned: boolean): Promise<void> => {
    const response = await send({ type: 'pin_session', sessionId, pinned });
    if (fail(response, 'Could not update Keep tabs')) {
      return;
    }
    const session = state.sessions.find((entry) => entry.sessionId === sessionId);
    pushActivity({
      agent: session?.agentName ?? 'Agent',
      tool: 'pin_session',
      origin: '',
      status: 'ok',
    });
    void refresh();
  };

  const collapse = async (sessionId: string): Promise<void> => {
    const response = await send({ type: 'end_session', sessionId });
    if (fail(response, 'Could not collapse the session')) {
      return;
    }
    const session = state.sessions.find((entry) => entry.sessionId === sessionId);
    pushActivity({
      agent: session?.agentName ?? 'Agent',
      tool: 'end_session',
      origin: '',
      status: 'ok',
    });
    void refresh();
  };

  const saveRules = async (next: OriginRule[]): Promise<void> => {
    const local = storageLocal();
    if (local === undefined) {
      setError('Extension storage is unavailable');
      return;
    }
    await local.set({ [APPROVALS_KEY]: next });
    setRules(next);
    setError('');
  };

  const addRule = async (event: Event): Promise<void> => {
    event.preventDefault();
    const origin = normalizeOrigin(originInput);
    if (origin === undefined) {
      setError('Enter an http(s) origin');
      return;
    }
    if (ruleDecision === 'allow_agent' && agentInput.trim() === '') {
      setError('Enter the agent name for this rule');
      return;
    }
    const next = rules.filter((rule) => {
      if (rule.origin.toLowerCase() !== origin) {
        return true;
      }
      if (ruleDecision === 'allow_agent') {
        return rule.decision !== 'allow_agent' || (rule.agent ?? '').toLowerCase() !== agentInput.trim().toLowerCase();
      }
      return false;
    });
    const rule: OriginRule = {
      origin,
      decision: ruleDecision,
      updatedAt: Date.now(),
      ...(ruleDecision === 'allow_agent' ? { agent: agentInput.trim().toLowerCase() } : {}),
    };
    next.push(rule);
    await saveRules(next);
    setOriginInput('');
    pushActivity({
      agent: 'You',
      tool: 'site_rule',
      origin,
      status: ruleDecision === 'block' ? 'error' : 'ok',
    });
  };

  const removeRule = async (rule: OriginRule): Promise<void> => {
    const next = rules.filter((entry) => entry !== rule);
    await saveRules(next);
  };

  const setEval = async (origin: string, allowed: boolean): Promise<void> => {
    const response = await send({
      type: 'update_settings',
      settings: { evalJs: { [origin]: allowed } },
    });
    if (fail(response, 'Could not update eval_js')) {
      return;
    }
    setEvalJs((current) => ({ ...current, [origin]: allowed }));
    pushActivity({
      agent: 'You',
      tool: 'eval_js',
      origin,
      status: allowed ? 'ok' : 'error',
    });
  };

  const addEvalOrigin = async (event: Event): Promise<void> => {
    event.preventDefault();
    const origin = normalizeOrigin(evalOrigin);
    if (origin === undefined) {
      setError('Enter an http(s) origin');
      return;
    }
    await setEval(origin, true);
    setEvalOrigin('');
  };

  const saveIdle = async (event: Event): Promise<void> => {
    event.preventDefault();
    const seconds = Number(idleSeconds);
    if (!Number.isFinite(seconds) || seconds < 0) {
      setError('Idle detach must be a number of seconds, or 0 to stay attached');
      return;
    }
    const local = storageLocal();
    if (local === undefined) {
      setError('Extension storage is unavailable');
      return;
    }
    await local.set({ [IDLE_KEY]: Math.round(seconds * 1000) });
    setError('');
  };

  const saveAlias = async (event: Event): Promise<void> => {
    event.preventDefault();
    const trimmed = aliasInput.trim();
    const validation = validateAlias(trimmed);
    if (validation !== undefined) {
      setAliasFeedback({ kind: 'error', message: validation });
      return;
    }
    const response = await send({ type: 'update_browser_alias', alias: trimmed });
    if (!isRecord(response) || response['ok'] !== true) {
      const message = isRecord(response) ? asString(response['error']) : undefined;
      setAliasFeedback({
        kind: 'error',
        message: message ?? 'Could not save the browser alias',
      });
      return;
    }
    const saved = asString(response['browserAlias']);
    setAliasInput(saved ?? '');
    aliasEdited.current = false;
    setAliasFeedback({
      kind: 'ok',
      message: saved === undefined ? 'Alias cleared' : `Saved as ${saved}`,
    });
    setState((current) => {
      const nextIdentity = { ...current.identity, loaded: true };
      if (saved === undefined) {
        delete nextIdentity.browserAlias;
      } else {
        nextIdentity.browserAlias = saved;
      }
      return { ...current, identity: nextIdentity };
    });
  };

  const evalOrigins = [...new Set([...Object.keys(evalJs), ...rules.map((rule) => rule.origin)])].toSorted();
  const connected = state.native.connected;
  const pillTitle = connected
    ? 'Native host connected'
    : (state.native.lastError ?? 'Native host disconnected');

  return (
    <div class="app">
      <header class="header">
        <div class="header-row">
          <div class="brand">
            <img src={iconUrl()} alt="" width="28" height="28" />
            <h1>TabPilot</h1>
          </div>
          <span class={connected ? 'pill pill-ok' : 'pill pill-off'} title={pillTitle} role="status">
            <span class="pill-dot" aria-hidden="true" />
            {connected ? 'Connected' : 'Disconnected'}
          </span>
        </div>
        <button
          type="button"
          class={state.killSwitchActive ? 'kill kill-resume' : 'kill'}
          onClick={() => {
            void toggleKill();
          }}
          aria-pressed={state.killSwitchActive}
        >
          <strong>{state.killSwitchActive ? 'Resume Agents' : 'Stop All Agents'}</strong>
          <kbd>{shortcutLabel()}</kbd>
        </button>
      </header>

      {error !== '' ? <p class="error-line" role="alert">{error}</p> : null}

      {state.pendingApprovals.length > 0 ? (
        <section class="banner" aria-live="assertive">
          <h2>Pending approvals</h2>
          {state.pendingApprovals.map((approval) => (
            <article class="approval" key={approval.id}>
              <p>
                <strong>{kindLabel(approval.kind)}</strong>
                {' · '}
                {approval.description}
              </p>
              <p class="meta">
                {approval.agentName}
                {approval.origin === '' ? '' : ` · ${approval.origin}`}
                {approval.tool === undefined ? '' : ` · ${approval.tool}`}
                {approval.actionText === undefined || approval.actionText === ''
                  ? ''
                  : ` · ${approval.actionText}`}
              </p>
              <div class="actions">
                <button type="button" onClick={() => { void resolve(approval.id, 'allow_once'); }}>Allow once</button>
                <button type="button" onClick={() => { void resolve(approval.id, 'allow_agent'); }}>Allow for this agent</button>
                <button type="button" onClick={() => { void resolve(approval.id, 'always'); }}>Always</button>
                <button type="button" class="danger" onClick={() => { void resolve(approval.id, 'block'); }}>Block</button>
                <button type="button" onClick={() => { void resolve(approval.id, 'deny'); }}>Deny</button>
              </div>
            </article>
          ))}
        </section>
      ) : null}

      <div class="tabs" role="tablist" aria-label="Side panel">
        {(['sessions', 'activity', 'settings'] as const).map((id) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`panel-${id}`}
            onClick={() => { setTab(id); }}
          >
            {id === 'sessions' ? 'Sessions' : id === 'activity' ? 'Activity' : 'Settings'}
          </button>
        ))}
      </div>

      {tab === 'sessions' ? (
        <section class="panel" role="tabpanel" id="panel-sessions" aria-labelledby="tab-sessions">
          {state.sessions.length === 0 ? (
            <p class="empty">No active sessions. Agents show up here when they connect.</p>
          ) : (
            state.sessions.map((session) => (
              <article class="card" key={session.sessionId}>
                <div class="card-top">
                  <span class="dot" data-color={session.color} aria-hidden="true" />
                  <h3>{session.label}</h3>
                </div>
                <p class="meta">
                  {session.tabCount} {session.tabCount === 1 ? 'tab' : 'tabs'}
                  {session.collapsed ? ' · collapsed' : ''}
                </p>
                <div class="card-actions">
                  <button
                    type="button"
                    class="pin"
                    aria-pressed={session.pinned}
                    onClick={() => { void pin(session.sessionId, !session.pinned); }}
                  >
                    Keep tabs
                  </button>
                  <button type="button" class="ghost" onClick={() => { void collapse(session.sessionId); }}>
                    Collapse
                  </button>
                </div>
              </article>
            ))
          )}
        </section>
      ) : null}

      {tab === 'activity' ? (
        <section class="panel" role="tabpanel" id="panel-activity" aria-labelledby="tab-activity" aria-live="polite">
          {activity.length === 0 ? (
            <p class="empty">No activity yet. Approvals and agent actions show up here with their tool, origin and timing.</p>
          ) : (
            activity.map((event) => (
              <article class="feed-item" key={event.id}>
                <time dateTime={new Date(event.ts).toISOString()}>{formatTime(event.ts)}</time>
                <div class="feed-main">
                  <div>
                    <span class="badge">{event.agent}</span>
                    <span class="tool">{event.tool}</span>
                    <span class={`status status-${event.status}`}>{event.status}</span>
                  </div>
                  <div class="origin">
                    {event.origin === '' ? '—' : event.origin}
                    {' · '}
                    {formatDuration(event.durationMs)}
                  </div>
                </div>
              </article>
            ))
          )}
        </section>
      ) : null}

      {tab === 'settings' ? (
        <section class="panel" role="tabpanel" id="panel-settings" aria-labelledby="tab-settings">
          <p class="section-label">Browser alias</p>
          <form class="form" onSubmit={(event) => { void saveAlias(event); }}>
            <label>
              Alias for this browser profile
              <input
                value={aliasInput}
                placeholder="jnikhil652"
                autoComplete="off"
                maxLength={64}
                aria-describedby="browser-alias-help"
                onInput={(event) => {
                  aliasEdited.current = true;
                  setAliasInput(event.currentTarget.value);
                  setAliasFeedback(undefined);
                }}
              />
            </label>
            <button type="submit" class="primary">Save alias</button>
            <p class="meta" id="browser-alias-help">
              Local to this browser profile. Agents select it with <code>--browser</code>.
            </p>
            <p class="meta">
              {state.identity.browserAlias === undefined
                ? 'No alias set.'
                : `Current alias: ${state.identity.browserAlias}`}
            </p>
            {aliasFeedback === undefined ? null : (
              <p
                class={
                  aliasFeedback.kind === 'ok'
                    ? 'form-status form-status-ok'
                    : 'form-status form-status-error'
                }
                role={aliasFeedback.kind === 'ok' ? 'status' : 'alert'}
              >
                {aliasFeedback.message}
              </p>
            )}
            {state.identity.error === undefined ? null : (
              <p class="form-status form-status-error" role="alert">
                {state.identity.error}
              </p>
            )}
          </form>

          <p class="note">
            <strong>Debugging infobar</strong>
            Chrome shows “TabPilot started debugging this browser” while the debugger is attached.
            TabPilot detaches after 30 seconds of idle time so that bar stays brief, then attaches again on the next action.
          </p>

          <form class="form" onSubmit={(event) => { void saveIdle(event); }}>
            <label>
              Idle detach timeout (seconds)
              <input
                type="number"
                min="0"
                step="1"
                value={idleSeconds}
                onInput={(event) => { setIdleSeconds(event.currentTarget.value); }}
              />
            </label>
            <button type="submit" class="primary">Save timeout</button>
            <p class="meta">0 keeps the debugger attached. 30 seconds is the idle detach default.</p>
          </form>

          <p class="section-label">Origin rules</p>
          <form class="form" onSubmit={(event) => { void addRule(event); }}>
            <label>
              Origin
              <input
                value={originInput}
                placeholder="https://example.com"
                onInput={(event) => { setOriginInput(event.currentTarget.value); }}
              />
            </label>
            <div class="form-row">
              <label>
                Rule
                <select
                  value={ruleDecision}
                  onChange={(event) => { setRuleDecision(event.currentTarget.value as StoredDecision); }}
                >
                  <option value="always">Always allow</option>
                  <option value="allow_agent">Allow for agent</option>
                  <option value="block">Block</option>
                </select>
              </label>
              {ruleDecision === 'allow_agent' ? (
                <label>
                  Agent
                  <input
                    value={agentInput}
                    placeholder="codex"
                    onInput={(event) => { setAgentInput(event.currentTarget.value); }}
                  />
                </label>
              ) : null}
            </div>
            <button type="submit" class="primary">Add origin rule</button>
          </form>
          {rules.length === 0 ? <p class="empty">No saved allow or block rules.</p> : null}
          {rules.map((rule) => (
            <div class="rule" key={`${rule.origin}:${rule.decision}:${rule.agent ?? ''}`}>
              <span>
                {rule.origin}
                {' · '}
                {decisionLabel(rule.decision, rule.agent)}
              </span>
              <button type="button" class="ghost" onClick={() => { void removeRule(rule); }}>
                Remove
              </button>
            </div>
          ))}

          <p class="section-label">eval_js</p>
          <form class="form" onSubmit={(event) => { void addEvalOrigin(event); }}>
            <label>
              Allow eval_js on origin
              <input
                value={evalOrigin}
                placeholder="https://example.com"
                onInput={(event) => { setEvalOrigin(event.currentTarget.value); }}
              />
            </label>
            <button type="submit" class="primary">Add eval_js origin</button>
          </form>
          {evalOrigins.length === 0 ? (
            <p class="empty">eval_js stays available until you turn it off for an origin.</p>
          ) : (
            evalOrigins.map((origin) => (
              <label class="setting-row" key={origin}>
                <span>{origin}</span>
                <input
                  type="checkbox"
                  checked={evalJs[origin] !== false}
                  onChange={(event) => { void setEval(origin, event.currentTarget.checked); }}
                  aria-label={`Allow eval_js on ${origin}`}
                />
              </label>
            ))
          )}
        </section>
      ) : null}
    </div>
  );
}
