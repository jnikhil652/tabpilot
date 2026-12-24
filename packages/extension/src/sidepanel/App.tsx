import { useEffect, useRef, useState } from 'preact/hooks';

/**
 * Side panel IPC matches `src/background/index.ts`:
 * get_state, resolve_approval, toggle_kill_switch, pin_session, end_session,
 * update_settings, panel_visible, share_tab, record_start, record_stop, plus broadcasts tabpilot_state,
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
  versionWarning?: string;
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

interface ActiveTabState {
  tabId?: number;
  url?: string;
  title?: string;
  shareable: boolean;
  reason?: string;
}

interface RecordingSummary {
  id: string;
  count: number;
}

interface PanelState {
  readOnly: boolean;
  replayShots: boolean;
  recording?: RecordingSummary;
  killSwitchActive: boolean;
  yoloMode: boolean;
  native: NativeStatus;
  identity: BrowserIdentityState;
  sessions: SessionSummary[];
  pendingApprovals: PendingApproval[];
  attachedTabs: number[];
  activeTab: ActiveTabState;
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
  yoloMode: false,
  readOnly: false,
  replayShots: false,
  native: { connected: false, reconnectAttempt: 0, queued: 0 },
  identity: { loaded: false },
  sessions: [],
  pendingApprovals: [],
  attachedTabs: [],
  activeTab: { shareable: false, reason: 'No focused tab' },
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

/** Extension version from the manifest, e.g. "0.2.0". */
function extensionVersion(): string | undefined {
  return runtime()?.getManifest?.().version;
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
  if (kind === 'rule') {
    return 'Your rule';
  }
  if (kind === 'handoff') {
    return 'Your turn';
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

function parseRecording(value: unknown): RecordingSummary | undefined {
  const id = isRecord(value) ? asString(value['id']) : undefined;
  if (!isRecord(value) || id === undefined) {
    return undefined;
  }
  return { id, count: asNumber(value['count']) ?? 0 };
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
  const versionWarning = asString(native['versionWarning']);
  const recording = parseRecording(value['recording']);
  return {
    ...(recording === undefined ? {} : { recording }),
    killSwitchActive: asBoolean(value['killSwitchActive']) ?? false,
    yoloMode: asBoolean(value['yoloMode']) ?? false,
    readOnly: asBoolean(value['readOnly']) ?? false,
    replayShots: asBoolean(value['replayShots']) ?? false,
    native: {
      connected: asBoolean(native['connected']) ?? false,
      reconnectAttempt: asNumber(native['reconnectAttempt']) ?? 0,
      queued: asNumber(native['queued']) ?? 0,
      ...(lastError === undefined ? {} : { lastError }),
      ...(versionWarning === undefined ? {} : { versionWarning }),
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
    activeTab: parseActiveTab(value['activeTab']),
  };
}

function parseActiveTab(value: unknown): ActiveTabState {
  if (!isRecord(value)) {
    return { shareable: false, reason: 'No focused tab' };
  }
  const tabId = asNumber(value['tabId']);
  const url = asString(value['url']);
  const title = asString(value['title']);
  const reason = asString(value['reason']);
  return {
    shareable: asBoolean(value['shareable']) ?? false,
    ...(tabId === undefined ? {} : { tabId }),
    ...(url === undefined ? {} : { url }),
    ...(title === undefined ? {} : { title }),
    ...(reason === undefined ? {} : { reason }),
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

function RecordTab(props: {
  state: PanelState;
  last: RecordingSummary | undefined;
  onToggle: (start: boolean) => void;
}) {
  const { recording, activeTab, native } = props.state;
  const web = /^https?:/.test(activeTab.url ?? '');
  const command =
    props.last === undefined ? '' : `tabpilot flow draft my-flow --session ${props.last.id}`;
  return (
    <article class="card record-card">
      <h3>Record a flow</h3>
      {recording === undefined ? (
        <p class="meta">
          {web
            ? 'Do the task once by hand in this tab. What you type is never saved.'
            : 'Open a web page to record it.'}
        </p>
      ) : (
        <p role="status">
          <span class="status-dot pending" /> Recording · {recording.count}{' '}
          {recording.count === 1 ? 'action' : 'actions'}
        </p>
      )}
      <button
        type="button"
        class={recording === undefined ? '' : 'danger'}
        disabled={recording === undefined && (!web || !native.connected)}
        onClick={() => props.onToggle(recording === undefined)}
      >
        {recording === undefined ? 'Start recording' : 'Stop recording'}
      </button>
      {recording === undefined && props.last !== undefined ? (
        props.last.count === 0 ? (
          <p class="meta">Nothing was recorded.</p>
        ) : (
          <div>
            <p class="meta">
              Recorded {props.last.count} {props.last.count === 1 ? 'action' : 'actions'}. Ask your
              agent to save it as a flow, or run:
            </p>
            <code class="mono record-command">{command}</code>
            <button type="button" onClick={() => { void navigator.clipboard.writeText(command); }}>
              Copy command
            </button>
          </div>
        )
      ) : null}
    </article>
  );
}

function ShareTab(props: { state: PanelState; onShare: (sessionId: string) => void }) {
  const active = props.state.activeTab;
  const sessions = props.state.sessions;
  const blocked = active.shareable !== true;
  const idle = sessions.length === 0;
  const disabled = blocked || idle;
  let hint = 'Choose a session';
  if (blocked) {
    hint = active.reason ?? 'This tab cannot be shared';
  } else if (idle) {
    hint = 'No active session';
  }
  const page = active.title !== undefined && active.title !== '' ? active.title : active.url;
  return (
    <article class="card share-card">
      <h3>Share this tab</h3>
      <label>
        Share this tab with…
        <select
          aria-label="Share this tab with…"
          disabled={disabled}
          value=""
          onChange={(event) => {
            const sessionId = event.currentTarget.value;
            if (sessionId !== '') {
              props.onShare(sessionId);
            }
          }}
        >
          <option value="">{hint}</option>
          {sessions.map((session) => (
            <option key={session.sessionId} value={session.sessionId}>
              {session.label} · {session.agentName}
            </option>
          ))}
        </select>
      </label>
      {page === undefined ? null : <p class="meta origin" title={active.url}>{page}</p>}
    </article>
  );
}

export function App() {
  const [tab, setTab] = useState<TabId>('sessions');
  const [state, setState] = useState<PanelState>(EMPTY_STATE);
  const [lastRecording, setLastRecording] = useState<RecordingSummary>();
  const [activity, setActivity] = useState<ActivityEvent[]>([]);
  const [rules, setRules] = useState<OriginRule[]>([]);
  const [evalJs, setEvalJs] = useState<Record<string, boolean>>({});
  const [idleSeconds, setIdleSeconds] = useState(String(DEFAULT_IDLE_MS / 1000));
  const [originInput, setOriginInput] = useState('');
  const [ruleDecision, setRuleDecision] = useState<StoredDecision>('always');
  const [agentInput, setAgentInput] = useState('');
  const [evalOrigin, setEvalOrigin] = useState('');
  const [error, setError] = useState('');
  const [idleSaved, setIdleSaved] = useState(false);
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
        const yoloMode = asBoolean(payload['yoloMode']);
        if (yoloMode !== undefined) {
          setState((current) => ({ ...current, yoloMode }));
        }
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
    if (error === '') {
      return undefined;
    }
    const timer = setTimeout(() => setError(''), 8000);
    return () => clearTimeout(timer);
  }, [error]);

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

  const toggleReplay = async (): Promise<void> => {
    const enabled = !state.replayShots;
    const response = await send({ type: 'set_replay_shots', enabled });
    if (!fail(response, 'Could not change replay screenshots')) {
      setState((current) => ({ ...current, replayShots: enabled }));
    }
  };

  const toggleReadOnly = async (): Promise<void> => {
    const enabled = !state.readOnly;
    const response = await send({ type: 'set_read_only', enabled });
    if (!fail(response, 'Could not change read-only mode')) {
      setState((current) => ({ ...current, readOnly: enabled }));
    }
  };

  const toggleYolo = async (): Promise<void> => {
    const enabled = !state.yoloMode;
    const response = await send({ type: 'set_yolo_mode', enabled });
    if (!fail(response, 'Could not change YOLO mode')) {
      setState((current) => ({ ...current, yoloMode: enabled }));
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

  const toggleRecording = async (start: boolean): Promise<void> => {
    const response = await send({ type: start ? 'record_start' : 'record_stop' });
    if (fail(response, 'Could not change the recording')) {
      return;
    }
    const recording = isRecord(response) ? parseRecording(response['recording']) : undefined;
    setLastRecording(start ? undefined : recording);
    void refresh();
  };

  const share = async (sessionId: string): Promise<void> => {
    const tabId = state.activeTab.tabId;
    const response = await send({
      type: 'share_tab',
      sessionId,
      ...(tabId === undefined ? {} : { tabId }),
    });
    if (fail(response, 'Could not share this tab')) {
      return;
    }
    const session = state.sessions.find((entry) => entry.sessionId === sessionId);
    pushActivity({
      agent: session?.agentName ?? 'You',
      tool: 'share_tab',
      origin: state.activeTab.url ?? '',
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
    setIdleSaved(true);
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
        <div class="brand">
          <img class="logo" src={iconUrl()} alt="" width="22" height="22" />
          <h1>TabPilot</h1>
          <span class="connection" title={pillTitle} role="status"><span class={connected ? 'status-dot ok' : 'status-dot'} />{connected ? 'Connected' : 'Offline'}</span>
        </div>
        <div class="header-actions">
          <button type="button" class={state.yoloMode ? 'yolo yolo-on' : 'yolo'} aria-pressed={state.yoloMode} onClick={() => { void toggleYolo(); }}><span class="yolo-dot" />{state.yoloMode ? 'YOLO ON' : 'YOLO'}</button>
          <button type="button" class={state.killSwitchActive ? 'kill kill-active' : 'kill'} onClick={() => { void toggleKill(); }} aria-pressed={state.killSwitchActive}>{state.killSwitchActive ? 'Resume' : 'Stop'} <kbd>{shortcutLabel()}</kbd></button>
        </div>
      </header>

      {error !== '' ? <p class="error-line" role="alert">{error}</p> : null}
      {state.native.versionWarning ? <section class="banner" role="status"><h2><span class="status-dot pending" /> Update needed</h2><p class="meta">{state.native.versionWarning}</p></section> : null}
      {state.pendingApprovals.length > 0 ? (
        <section class="banner" aria-live="assertive">
          <h2><span class="status-dot pending" /> Pending approvals <span class="count">{state.pendingApprovals.length}</span></h2>
          {state.pendingApprovals.map((approval) => (
            <article class="approval" key={approval.id}>
              <div class="approval-heading"><span class="kind">{kindLabel(approval.kind)}</span><strong>{approval.agentName}</strong></div>
              {approval.origin !== '' ? <p class="mono origin" title={approval.origin}>{approval.origin}</p> : null}
              <p>{approval.description}</p>
              {approval.tool !== undefined || approval.actionText ? <p class="meta">{[approval.tool, approval.actionText].filter(Boolean).join(' · ')}</p> : null}
              {approval.kind === 'handoff' || approval.kind === 'rule' ? (
                <div class="actions">
                  <button type="button" class="primary" onClick={() => { void resolve(approval.id, 'allow_once'); }}>{approval.kind === 'handoff' ? 'Done, continue' : 'Allow once'}</button>
                  <button type="button" onClick={() => { void resolve(approval.id, 'deny'); }}>{approval.kind === 'handoff' ? 'Cancel' : 'Deny'}</button>
                </div>
              ) : <div class="actions">
                <button type="button" class="primary" onClick={() => { void resolve(approval.id, 'allow_once'); }}>Allow once</button>
                <button type="button" onClick={() => { void resolve(approval.id, 'allow_agent'); }}>Allow agent</button>
                <button type="button" onClick={() => { void resolve(approval.id, 'always'); }}>Always</button>
                <button type="button" class="danger" onClick={() => { void resolve(approval.id, 'block'); }}>Block</button>
                <button type="button" onClick={() => { void resolve(approval.id, 'deny'); }}>Deny</button>
              </div>}
            </article>
          ))}
        </section>
      ) : null}

      <nav class="tabs" role="tablist" aria-label="Side panel">
        {(['sessions', 'activity', 'settings'] as const).map((id) => (
          <button key={id} type="button" role="tab" id={`tab-${id}`} aria-selected={tab === id} aria-controls={`panel-${id}`} onClick={() => { setTab(id); }}>
            {id === 'sessions' ? 'Sessions' : id === 'activity' ? 'Activity' : 'Settings'}
            {id !== 'settings' ? <span class="count">{id === 'sessions' ? state.sessions.length : activity.length}</span> : null}
          </button>
        ))}
      </nav>

      {tab === 'sessions' ? (
        <section class="panel" role="tabpanel" id="panel-sessions" aria-labelledby="tab-sessions">
          <RecordTab state={state} last={lastRecording} onToggle={(start) => { void toggleRecording(start); }} />
          <ShareTab state={state} onShare={(sessionId) => { void share(sessionId); }} />
          {state.sessions.length === 0 ? (
            <div class="empty-state"><div class="empty-icon" aria-hidden="true">⌘</div><strong>No active sessions</strong><p>Start one with <code>tabpilot tabs_create</code></p></div>
          ) : state.sessions.map((session) => (
            <article class="card session" key={session.sessionId}>
              <div class="session-heading"><span class="dot" data-color={session.color} aria-hidden="true" /><div class="session-title"><h3>{session.label}</h3><span class="mono session-id" title={session.sessionId}>{session.sessionId}</span></div><span class="count tab-count">{session.tabCount} {session.tabCount === 1 ? 'tab' : 'tabs'}</span></div>
              <div class="card-actions"><button type="button" class="pin" aria-pressed={session.pinned} onClick={() => { void pin(session.sessionId, !session.pinned); }}>{session.pinned ? 'Pinned' : 'Keep tabs'}</button><span class="session-detail">{session.collapsed ? 'Collapsed' : ''}</span><button type="button" class="ghost" onClick={() => { void collapse(session.sessionId); }}>End</button></div>
            </article>
          ))}
        </section>
      ) : null}

      {tab === 'activity' ? (
        <section class="panel activity-panel" role="tabpanel" id="panel-activity" aria-labelledby="tab-activity" aria-live="polite">
          {activity.length === 0 ? <div class="empty-state"><div class="empty-icon" aria-hidden="true">≡</div><strong>No activity yet</strong><p>Approvals and agent actions will appear here.</p></div> : activity.map((event) => (
            <article class="feed-item" key={event.id}>
              <time dateTime={new Date(event.ts).toISOString()}>{formatTime(event.ts)}</time><span class={`status-dot ${event.status}`} title={event.status} aria-label={event.status} />
              <div class="feed-main"><div class="feed-line"><span class="badge">{event.agent}</span><span class="tool" title={event.tool}>{event.tool}</span></div><div class="origin" title={event.origin}>{event.origin || '—'}</div></div><span class="duration">{formatDuration(event.durationMs)}</span>
            </article>
          ))}
        </section>
      ) : null}

      {tab === 'settings' ? (
        <section class="panel settings-panel" role="tabpanel" id="panel-settings" aria-labelledby="tab-settings">
          <div class="card"><div class="setting-heading"><div><h3>Read-only mode</h3><p class="meta">Agents can open and read pages in this profile, but not click, type, upload or run scripts.</p></div><button type="button" class="switch" role="switch" aria-label="Read-only mode" aria-checked={state.readOnly} onClick={() => { void toggleReadOnly(); }}><span /></button></div></div>
          <div class="card"><div class="setting-heading"><div><h3>Replay screenshots</h3><p class="meta">Save a picture of each step on this computer for <code>tabpilot replay</code>. They can show what was typed. Pages with a password field are skipped. Deleted after 14 days.</p></div><button type="button" class="switch" role="switch" aria-label="Replay screenshots" aria-checked={state.replayShots} onClick={() => { void toggleReplay(); }}><span /></button></div></div>
          <div class="card"><div class="setting-heading"><div><h3>YOLO Mode</h3><p class="meta">Never asks for permission. Blocked and read-only sites, password redaction and the kill switch stay active.</p></div><button type="button" class="switch" role="switch" aria-label="YOLO Mode" aria-checked={state.yoloMode} onClick={() => { void toggleYolo(); }}><span /></button></div></div>
          <div class="card">
            <h3>Browser alias</h3>
            <p class="meta" id="browser-alias-help">Local to this browser profile. Agents select it with <code>--browser</code>.</p>
            <form class="inline-form" onSubmit={(event) => { void saveAlias(event); }}>
              <input
                aria-label="Alias for this browser profile"
                aria-describedby="browser-alias-help"
                value={aliasInput}
                placeholder="work"
                autoComplete="off"
                maxLength={64}
                onInput={(event) => {
                  aliasEdited.current = true;
                  setAliasInput(event.currentTarget.value);
                  setAliasFeedback(undefined);
                }}
              />
              <button type="submit">Save alias</button>
            </form>
            {aliasFeedback === undefined ? null : (
              <p
                class={aliasFeedback.kind === 'ok' ? 'saved' : 'alias-error'}
                role={aliasFeedback.kind === 'ok' ? 'status' : 'alert'}
              >
                {aliasFeedback.message}
              </p>
            )}
            {state.identity.error === undefined ? null : (
              <p class="alias-error" role="alert">{state.identity.error}</p>
            )}
          </div>
          <div class="card"><h3>Site Approval Rules</h3><p class="meta">Manage access for specific sites and agents.</p>
            <form class="inline-form" onSubmit={(event) => { void addRule(event); }}><input aria-label="Origin" value={originInput} placeholder="https://example.com" onInput={(event) => { setOriginInput(event.currentTarget.value); }} /><select aria-label="Decision" value={ruleDecision} onChange={(event) => { setRuleDecision(event.currentTarget.value as StoredDecision); }}><option value="always">Always allow</option><option value="allow_agent">Allow agent</option><option value="block">Block</option></select>{ruleDecision === 'allow_agent' ? <input aria-label="Agent" value={agentInput} placeholder="Agent name" onInput={(event) => { setAgentInput(event.currentTarget.value); }} /> : null}<button type="submit" class="primary">Add</button></form>
            {rules.length === 0 ? <p class="empty-copy">No saved rules.</p> : <div class="rule-list">{rules.map((rule) => <div class="rule" key={`${rule.origin}:${rule.decision}:${rule.agent ?? ''}`}><span class="mono origin" title={rule.origin}>{rule.origin}</span><span class={rule.decision === 'block' ? 'badge rule-block' : 'badge'}>{decisionLabel(rule.decision, rule.agent)}</span><button type="button" class="remove" aria-label={`Remove rule for ${rule.origin}`} onClick={() => { void removeRule(rule); }}>×</button></div>)}</div>}
          </div>
          <div class="card"><h3>JavaScript <code>(eval_js)</code> Access</h3><p class="meta">Control JavaScript access per origin.</p>
            <form class="inline-form" onSubmit={(event) => { void addEvalOrigin(event); }}><input aria-label="JavaScript origin" value={evalOrigin} placeholder="https://example.com" onInput={(event) => { setEvalOrigin(event.currentTarget.value); }} /><button type="submit" class="primary">Add</button></form>
            {evalOrigins.length === 0 ? <p class="empty-copy">Available by default until disabled for an origin.</p> : <div class="rule-list">{evalOrigins.map((origin) => <div class="rule" key={origin}><span class="mono origin" title={origin}>{origin}</span><button type="button" class="switch" role="switch" aria-label={`Allow eval_js on ${origin}`} aria-checked={evalJs[origin] !== false} onClick={() => { void setEval(origin, evalJs[origin] === false); }}><span /></button></div>)}</div>}
          </div>
          <div class="card"><h3>Debugger Idle Detach</h3><p class="meta">Detach after inactivity. Set to 0 to stay attached.</p><form class="inline-form idle-form" onSubmit={(event) => { void saveIdle(event); }}><input aria-label="Idle detach timeout in seconds" type="number" min="0" step="1" value={idleSeconds} onInput={(event) => { setIdleSeconds(event.currentTarget.value); setIdleSaved(false); }} /><span class="meta">seconds</span><button type="submit">Save</button>{idleSaved ? <span class="saved" role="status">Saved</span> : null}</form></div>
          <div class="note"><strong>Debugger infobar</strong><p>Chrome shows a debugging bar while TabPilot is attached. By default, it detaches after 30 seconds of inactivity and reconnects on the next action.</p></div>
          {extensionVersion() ? <p class="version-footer">TabPilot v{extensionVersion()}</p> : null}
        </section>
      ) : null}
    </div>
  );
}
