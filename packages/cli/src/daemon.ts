/**
 * `tabpilotd` — the local broker.
 *
 * Listens on a Unix domain socket (mode `0600`) and speaks NDJSON. A connected
 * Chrome extension registers as a `host`; an MCP server or CLI registers as a
 * `client` and gets a session with its own tab group. The daemon routes tool
 * calls to the right browser, serializes per-tab work, enforces the blocklist and
 * `eval_js` rules, holds the kill switch, offloads large results into the payload
 * store and writes every attempt to the audit log.
 *
 * Nothing listens on the network. There is no TCP or HTTP path.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import {
  type ApprovalResponseMessage,
  checkEvalJsSafety,
  createToolError,
  encodeNdjson,
  type HelloMessage,
  HelloMessageSchema,
  isUrlBlocked,
  NdjsonDecoder,
  PROTOCOL_VERSION,
  SWITCH_BROWSER_DEFAULT_TIMEOUT_MS,
  type TabPilotError,
  TabPilotErrorCode,
  TOOL_INPUT_SCHEMAS,
  TOOL_NAMES,
  JournalMetaSchema,
  RecordedActionPayloadSchema,
  compareVersions,
  evaluatePolicy,
  HANDOFF_DEFAULT_TIMEOUT_MS,
  isWriteCall,
  type Policy,
  type JournalMeta,
  versionMismatchHint,
} from '@tabpilot/protocol';

import { AuditLogger, type AuditStatus } from './audit.js';
import { Journal } from './journal.js';
import { countNotes, siteKey } from './notes.js';
import { getRulesPath, readRules } from './rules.js';
import {
  daemonSocketError,
  isDaemonSocketPermissionErrno,
  probeDaemonSocket,
} from './client.js';
import { getAuditDir, getPayloadsDir, getPidPath, getRunsDir, getSocketPath, ensurePrivateDir } from './paths.js';
import { PayloadStore } from './payload-store.js';
import {
  type ConnectedBrowser,
  deriveBrowserId,
  SessionManager,
} from './sessions.js';
import { CLI_VERSION } from './version.js';

export type KillSwitchReason = 'hotkey' | 'panel' | 'resume';
export type ApprovalDecision = ApprovalResponseMessage['decision'];

const TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(TOOL_NAMES);

export interface DaemonOptions {
  /** Defaults to `<home>/run.sock`. */
  socketPath?: string;
  /** Defaults to `<home>/daemon.pid`. */
  pidPath?: string;
  /** Defaults to `<home>/audit`. */
  auditDir?: string;
  /** Action journals. Defaults to `runs` next to the audit directory. */
  runsDir?: string;
  /** Site rules. Defaults to `rules.json` next to the audit directory. */
  rulesPath?: string;
  /** Defaults to `<home>/payloads`. */
  payloadsDir?: string;
  /** Results over this size are replaced by a handle. Default 32 KiB. */
  maxInlineBytes?: number;
  /** Payload TTL. Default 30 minutes. */
  payloadTtlMs?: number;
  /** How often expired payloads are deleted. Default 5 minutes. */
  payloadSweepMs?: number;
  /** Collapsed-session cleanup delay. Default 10 minutes. */
  sessionCleanupMs?: number;
  /** Ring-buffer size for the in-memory audit feed. Default 200. */
  auditRingSize?: number;
  /** Extra blocked URL patterns on top of the built-in blocklist. */
  blockedUrlPatterns?: string[];
  /** How long to wait for a browser's `tool_result`. Default 120 s. */
  toolTimeoutMs?: number;
  /**
   * Version reported in `hello_ack`. Defaults to this build's package version.
   * Tests pass an older string to simulate a broker left over from an upgrade.
   */
  version?: string;
  /** Omit `daemonVersion` so clients see a pre-0.2 broker. `startedAt` is omitted too. */
  omitDaemonVersion?: boolean;
  /** Unix ms reported as `startedAt`. Defaults to when this object was constructed. */
  startedAt?: number;
  /**
   * One-line status while `switch_browser` is waiting for a profile.
   * Defaults to stderr. A spawned daemon's stdio is ignored; the client also
   * prints the same line when it receives the `browser_wait` event.
   */
  notice?: (text: string) => void;
}

/** First extension that enforces site rules. */
const MIN_POLICY_EXTENSION = '0.6.0';

const tabKey = (browserId: string, tabId: number): string => `${browserId}:${tabId}`;

function handoffTimeout(args: Record<string, unknown>): number {
  return typeof args['timeoutMs'] === 'number' ? args['timeoutMs'] : HANDOFF_DEFAULT_TIMEOUT_MS;
}

interface Peer {
  id: string;
  /** The CLI command behind this connection, if it reads the results itself. */
  via?: string;
  socket: net.Socket;
  decoder: NdjsonDecoder;
  role?: 'host' | 'client';
  sessionId?: string;
  browserId?: string;
  closed: boolean;
}

interface CallRecord {
  key: string;
  /** Client-facing correlation id. */
  id: string;
  sessionId: string;
  agent: string;
  tool: string;
  args: Record<string, unknown>;
  /** Optional exact-browser guard carried by an explicit CLI `--browser`. */
  expectedBrowserId?: string;
  peer: Peer;
  startedAt: number;
  settled: boolean;
  journal?: JournalMeta;
}

interface ToolResultPayload {
  ok: boolean;
  result?: unknown;
  error?: TabPilotError;
  _meta?: Record<string, unknown>;
}

interface PendingHostCall {
  wireId: string;
  host: Peer;
  record: CallRecord;
  resolve: (payload: ToolResultPayload) => void;
  timer: NodeJS.Timeout;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function originOfUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function parseToolError(value: unknown): TabPilotError {
  if (!isRecord(value)) {
    return createToolError(
      TabPilotErrorCode.INTERNAL_ERROR,
      'browser returned an error without details — retry the call',
    );
  }

  const code = typeof value['code'] === 'string' ? value['code'] : undefined;
  const message =
    typeof value['message'] === 'string' && value['message'] !== ''
      ? value['message']
      : 'the browser reported a failure — retry the call';

  if (code !== undefined && (Object.values(TabPilotErrorCode) as string[]).includes(code)) {
    return createToolError(code as TabPilotErrorCode, message);
  }
  return createToolError(
    TabPilotErrorCode.INTERNAL_ERROR,
    code === undefined ? message : `${code}: ${message}`,
  );
}

type EventName =
  | 'kill_switch'
  | 'session_update'
  | 'audit'
  | 'browser_list'
  | 'browser_wait'
  | 'approval_pending';

/** The stderr line `switch_browser` prints while it waits for Chrome. */
export function switchBrowserWaitNotice(selector: string | undefined): string {
  if (selector === undefined) {
    return 'waiting for a new Chrome profile to connect — open it with the TabPilot extension enabled';
  }
  return `waiting for Chrome profile ${selector} to connect — open it with the TabPilot extension enabled`;
}

interface BrowserWaiter {
  peer: Peer;
  timer: NodeJS.Timeout;
  resolve: (payload: ToolResultPayload) => void;
  check: () => ToolResultPayload | undefined;
}

export class TabPilotDaemon {
  readonly socketPath: string;
  readonly pidPath: string;
  readonly audit: AuditLogger;
  private readonly journal: Journal;
  private readonly rulesPath: string;
  /** Tabs the user is working in right now. */
  private readonly handoffTabs = new Set<string>();
  readonly payloadStore: PayloadStore;
  readonly sessions: SessionManager;

  private readonly maxInlineBytes: number;
  private readonly toolTimeoutMs: number;
  private readonly blockedUrlPatterns: readonly string[];
  private readonly peers = new Set<Peer>();
  private readonly hosts = new Map<string, Peer>();
  private readonly clients = new Map<string, Peer>();
  private readonly inFlight = new Map<string, CallRecord>();
  private readonly pendingHostCalls = new Map<string, PendingHostCall>();
  private readonly approvalWaiters = new Map<string, (decision: ApprovalDecision) => void>();
  private readonly browserWaiters: BrowserWaiter[] = [];
  private readonly notice: (text: string) => void;
  private readonly version: string;
  private readonly omitDaemonVersion: boolean;
  private readonly startedAt: number;
  private server?: net.Server;
  private readonly payloadSweepMs: number;
  private payloadSweep?: ReturnType<typeof setInterval>;
  /** True only after this process successfully bound `socketPath`. */
  private socketBound = false;
  private killSwitch = false;
  private stopped = false;

  constructor(options: DaemonOptions = {}) {
    this.socketPath = options.socketPath ?? getSocketPath();
    this.pidPath = options.pidPath ?? getPidPath();
    this.maxInlineBytes = options.maxInlineBytes ?? 32_768;
    this.payloadSweepMs = options.payloadSweepMs ?? 5 * 60_000;
    this.toolTimeoutMs = options.toolTimeoutMs ?? 120_000;
    this.blockedUrlPatterns = options.blockedUrlPatterns ?? [];
    this.version = options.version ?? CLI_VERSION;
    this.omitDaemonVersion = options.omitDaemonVersion ?? false;
    this.startedAt = options.startedAt ?? Date.now();
    this.notice =
      options.notice ?? ((text: string): void => void process.stderr.write(text));

    this.audit = new AuditLogger({
      dir: options.auditDir ?? getAuditDir(),
      ringSize: options.auditRingSize,
    });
    this.journal = new Journal({
      dir:
        options.runsDir ??
        (options.auditDir === undefined
          ? getRunsDir()
          : path.join(path.dirname(options.auditDir), 'runs')),
    });
    this.journal.prune();
    this.rulesPath =
      options.rulesPath ??
      (options.auditDir === undefined
        ? getRulesPath()
        : path.join(path.dirname(options.auditDir), 'rules.json'));
    this.payloadStore = new PayloadStore({
      dir: options.payloadsDir ?? getPayloadsDir(),
      maxInlineBytes: this.maxInlineBytes,
      ttlMs: options.payloadTtlMs,
    });
    this.sessions = new SessionManager({
      cleanupDelayMs: options.sessionCleanupMs,
      onStateChange: (change) => {
        this.broadcastEvent('session_update', {
          sessionId: change.session.sessionId,
          state: change.state,
          label: change.session.tabGroupLabel,
          color: change.session.tabGroupColor,
        });
      },
    });
  }

  get killSwitchActive(): boolean {
    return this.killSwitch;
  }

  /** Start listening. Creates the private home dir, cleans stale sockets, writes the pid file. */
  async start(): Promise<void> {
    if (this.server !== undefined) {
      return;
    }
    ensurePrivateDir(path.dirname(this.socketPath));
    await this.clearStaleSocket(this.socketPath);

    const server = net.createServer((socket) => {
      this.handleConnection(socket);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (cause: Error): void => {
        server.off('listening', onListening);
        reject(cause);
      };
      const onListening = (): void => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.socketPath);
    });

    this.socketBound = true;
    fs.chmodSync(this.socketPath, 0o600);
    fs.writeFileSync(this.pidPath, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(this.pidPath, 0o600);
    this.payloadSweep = setInterval(() => void this.payloadStore.cleanup(), this.payloadSweepMs);
    this.payloadSweep.unref();
  }

  /** Close sockets, settle pending calls, clear timers, unlink socket and pid file. */
  async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    clearInterval(this.payloadSweep);
    this.cancelBrowserWaiters({
      ok: false,
      error: createToolError(
        TabPilotErrorCode.INTERNAL_ERROR,
        'daemon is shutting down — retry the call',
      ),
    });

    for (const call of this.inFlight.values()) {
      this.finishCall(call, {
        ok: false,
        error: createToolError(
          TabPilotErrorCode.INTERNAL_ERROR,
          'daemon is shutting down — retry the call',
        ),
      });
    }

    for (const pending of this.pendingHostCalls.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingHostCalls.clear();

    for (const waiter of this.approvalWaiters.values()) {
      waiter('deny');
    }
    this.approvalWaiters.clear();

    for (const peer of this.peers) {
      peer.closed = true;
      try {
        peer.socket.destroy();
      } catch {
        // Already gone.
      }
    }
    this.peers.clear();
    this.hosts.clear();
    this.clients.clear();
    this.sessions.dispose();

    const server = this.server;
    this.server = undefined;
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }

    if (this.socketBound) {
      fs.rmSync(this.socketPath, { force: true });
    }
    this.socketBound = false;
    fs.rmSync(this.pidPath, { force: true });
  }

  /**
   * Latch or release the stop-all switch. Every host and client gets a
   * `kill_switch` event; while latched, in-flight and queued calls fail with
   * `KILL_SWITCH_ACTIVE`.
   */
  setKillSwitch(active: boolean, reason?: KillSwitchReason): void {
    this.killSwitch = active;
    const effectiveReason: KillSwitchReason = reason ?? (active ? 'panel' : 'resume');
    this.broadcastEvent('kill_switch', { active, reason: effectiveReason });

    if (!active) {
      return;
    }

    this.cancelBrowserWaiters(this.killSwitchPayload());

    for (const call of this.inFlight.values()) {
      this.finishCall(call, {
        ok: false,
        error: createToolError(
          TabPilotErrorCode.KILL_SWITCH_ACTIVE,
          'kill switch is on — resume from the side panel',
        ),
      });
    }

    for (const pending of this.pendingHostCalls.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingHostCalls.clear();
  }

  /** Await an extension approval decision for an `approval_request` id. */
  waitForApproval(approvalId: string, timeoutMs = 120_000): Promise<ApprovalDecision> {
    return new Promise<ApprovalDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.approvalWaiters.delete(approvalId);
        resolve('deny');
      }, timeoutMs);
      timer.unref();

      this.approvalWaiters.set(approvalId, (decision) => {
        clearTimeout(timer);
        this.approvalWaiters.delete(approvalId);
        resolve(decision);
      });
    });
  }

  private handleConnection(socket: net.Socket): void {
    if (this.stopped) {
      socket.destroy();
      return;
    }

    socket.setNoDelay(true);
    const peer: Peer = {
      id: `conn_${randomBytes(4).toString('hex')}`,
      socket,
      decoder: new NdjsonDecoder(),
      closed: false,
    };
    this.peers.add(peer);

    socket.on('data', (chunk: Buffer) => {
      this.handleChunk(peer, chunk);
    });
    socket.on('error', () => {
      this.dropPeer(peer);
    });
    socket.on('close', () => {
      this.dropPeer(peer);
    });
  }

  private handleChunk(peer: Peer, chunk: Buffer): void {
    let messages: unknown[];
    try {
      messages = peer.decoder.push(chunk);
    } catch {
      // Invalid JSON is fatal for this connection per the protocol.
      this.dropPeer(peer);
      return;
    }

    for (const message of messages) {
      try {
        this.handleMessage(peer, message);
      } catch (cause) {
        console.error(`tabpilot: bad message from ${peer.id}: ${errorMessage(cause)}`);
      }
    }
  }

  private handleMessage(peer: Peer, message: unknown): void {
    if (!isRecord(message)) {
      this.dropPeer(peer);
      return;
    }

    const type = message['type'];
    if (type === 'hello') {
      this.handleHello(peer, message);
      return;
    }
    if (type === 'ping') {
      this.send(peer, {
        v: PROTOCOL_VERSION,
        id: typeof message['id'] === 'string' ? message['id'] : randomUUID(),
        type: 'pong',
        ts: Date.now(),
      });
      return;
    }
    if (peer.role === undefined) {
      this.dropPeer(peer);
      return;
    }

    switch (type) {
      case 'tool_call':
        void this.handleToolCall(peer, message).catch((cause: unknown) => {
          console.error(`tabpilot: tool call failed: ${errorMessage(cause)}`);
        });
        break;
      case 'tool_result':
        this.handleToolResult(peer, message);
        break;
      case 'event':
        this.handleEvent(message);
        break;
      case 'approval_response':
        this.handleApprovalResponse(message);
        break;
      case 'pong':
        break;
      case 'shutdown':
        this.handleShutdown(peer, message);
        break;
      default: {
        const id = typeof message['id'] === 'string' ? message['id'] : undefined;
        if (id !== undefined) {
          this.send(peer, {
            v: PROTOCOL_VERSION,
            id,
            type: 'tool_result',
            sessionId: peer.sessionId ?? 'unknown',
            ok: false,
            error: createToolError(
              TabPilotErrorCode.INVALID_ARGS,
              `unknown message type "${String(type)}" — check the protocol version`,
            ),
          });
        }
        break;
      }
    }
  }

  private handleHello(peer: Peer, raw: Record<string, unknown>): void {
    const parsed = HelloMessageSchema.safeParse(raw);
    if (!parsed.success) {
      this.dropPeer(peer);
      return;
    }
    const hello = parsed.data;
    const id = typeof raw['id'] === 'string' ? raw['id'] : randomUUID();

    if (peer.role !== undefined) {
      // A host may send hello again to refresh its alias or report a changed
      // identity on the same connection. Clients keep one handshake.
      if (peer.role === 'host' && hello.role === 'host') {
        this.registerHost(peer, hello, id);
        return;
      }
      this.dropPeer(peer);
      return;
    }

    if (hello.role === 'host') {
      this.registerHost(peer, hello, id);
      return;
    }

    const agentName = hello.agentName ?? hello.sessionName ?? 'tabpilot-cli';
    const session = this.sessions.createSession(agentName, {
      sessionName: hello.sessionName,
      connectionId: peer.id,
    });
    if (hello.readOnly === true) {
      session.readOnly = true;
    }
    if (hello.replay === true) {
      session.replay = true;
    }
    peer.role = 'client';
    if (hello.via !== undefined) {
      peer.via = hello.via;
    }
    peer.sessionId = session.sessionId;
    this.clients.set(session.sessionId, peer);

    const ack: Record<string, unknown> = {
      v: PROTOCOL_VERSION,
      id,
      type: 'hello_ack',
      protocolVersion: PROTOCOL_VERSION,
      sessionId: session.sessionId,
      tabGroupLabel: session.tabGroupLabel,
      tabGroupColor: session.tabGroupColor,
      killSwitchActive: this.killSwitch,
      ...this.daemonIdentity(),
    };
    const activeBrowser = this.sessions.getActiveBrowser(session.sessionId);
    if (activeBrowser !== undefined) {
      ack['browserId'] = activeBrowser;
    }
    this.send(peer, ack);
  }

  private registerHost(
    peer: Peer,
    hello: HelloMessage,
    id: string,
  ): void {
    const browser = hello.browser ?? 'chrome';
    const profile = hello.profile ?? 'Default';
    const browserId = hello.browserId ?? deriveBrowserId(browser, profile);
    const sameRegistration =
      peer.role === 'host' &&
      peer.browserId === browserId &&
      this.hosts.get(browserId) === peer;

    // If this connection changed identity, forget the old registry entry so no
    // stale profile is left behind.
    const previousIdentity = peer.browserId;
    if (
      peer.role === 'host' &&
      previousIdentity !== undefined &&
      previousIdentity !== browserId &&
      this.hosts.get(previousIdentity) === peer
    ) {
      this.hosts.delete(previousIdentity);
      this.sessions.unregisterBrowser(previousIdentity);
    }

    const previous = this.hosts.get(browserId);
    if (previous !== undefined && previous !== peer) {
      this.hosts.delete(browserId);
      this.dropPeer(previous);
    }
    peer.role = 'host';
    peer.browserId = browserId;
    this.hosts.set(browserId, peer);
    this.sessions.registerBrowser({
      browserId,
      browser,
      profile,
      browserAlias: hello.browserAlias,
      extVersion: hello.extVersion,
      // A repeated hello may rename an alias; it must not steal focus.
      focused: !sameRegistration,
    });
    this.notifyBrowserWaiters();

    this.send(peer, {
      v: PROTOCOL_VERSION,
      id,
      type: 'hello_ack',
      protocolVersion: PROTOCOL_VERSION,
      browserId,
      killSwitchActive: this.killSwitch,
      ...this.daemonIdentity(),
    });
  }

  /** Fields a pre-0.2 broker did not send. Missing `daemonVersion` means stale. */
  private daemonIdentity(): Record<string, unknown> {
    if (this.omitDaemonVersion) {
      return {};
    }
    return {
      daemonVersion: this.version,
      startedAt: this.startedAt,
    };
  }

  /**
   * Exit so a newer build can take the socket. Only a client on this machine
   * may ask; host connections and non-local sockets are refused.
   */
  private handleShutdown(peer: Peer, raw: Record<string, unknown>): void {
    const id = typeof raw['id'] === 'string' && raw['id'] !== '' ? raw['id'] : randomUUID();
    if (peer.role !== 'client' || !isLocalPeerSocket(peer.socket)) {
      this.send(peer, {
        v: PROTOCOL_VERSION,
        id,
        type: 'tool_result',
        sessionId: peer.sessionId ?? 'unknown',
        ok: false,
        error: createToolError(
          TabPilotErrorCode.INVALID_ARGS,
          'shutdown is only accepted from a local client',
        ),
      });
      return;
    }

    const ack = encodeNdjson({
      v: PROTOCOL_VERSION,
      id,
      type: 'shutdown_ack',
    });
    const halt = (): void => {
      void this.stop();
    };
    try {
      peer.socket.end(ack, halt);
    } catch {
      halt();
    }
  }

  private async handleToolCall(peer: Peer, raw: Record<string, unknown>): Promise<void> {
    const id = typeof raw['id'] === 'string' && raw['id'] !== '' ? raw['id'] : randomUUID();
    const rawSessionId = typeof raw['sessionId'] === 'string' ? raw['sessionId'] : peer.sessionId;

    if (peer.role !== 'client' || peer.sessionId === undefined) {
      this.sendResult(peer, id, rawSessionId ?? 'unknown', {
        ok: false,
        error: createToolError(
          TabPilotErrorCode.INVALID_ARGS,
          'tool calls need a client hello first — reconnect with role "client"',
        ),
      });
      return;
    }

    if (rawSessionId !== peer.sessionId) {
      this.sendResult(peer, id, peer.sessionId, {
        ok: false,
        error: createToolError(
          TabPilotErrorCode.INVALID_ARGS,
          'unknown session — reconnect with hello to get a new session id',
        ),
      });
      return;
    }

    const tool = typeof raw['tool'] === 'string' ? raw['tool'] : '';
    const args = isRecord(raw['args']) ? raw['args'] : {};
    if (tool === '') {
      this.sendResult(peer, id, peer.sessionId, {
        ok: false,
        error: createToolError(
          TabPilotErrorCode.INVALID_ARGS,
          'missing tool name — pass "tool" with one of the supported tools',
        ),
      });
      return;
    }

    const session = this.sessions.getSession(peer.sessionId);
    const expectedBrowserId =
      typeof raw['expectedBrowserId'] === 'string' && raw['expectedBrowserId'] !== ''
        ? raw['expectedBrowserId']
        : undefined;
    const record: CallRecord = {
      key: `${peer.sessionId}:${id}:${randomBytes(3).toString('hex')}`,
      id,
      sessionId: peer.sessionId,
      agent: session?.agentName ?? 'unknown-agent',
      tool,
      args,
      ...(expectedBrowserId === undefined ? {} : { expectedBrowserId }),
      peer,
      startedAt: Date.now(),
      settled: false,
    };
    this.inFlight.set(record.key, record);

    let payload: ToolResultPayload;
    try {
      payload = await this.runToolCall(record);
    } catch (cause) {
      payload = {
        ok: false,
        error: createToolError(
          TabPilotErrorCode.INTERNAL_ERROR,
          `daemon error — ${errorMessage(cause)}`,
        ),
      };
    }
    this.finishCall(record, payload);
  }

  private async runToolCall(record: CallRecord): Promise<ToolResultPayload> {
    if (!TOOL_NAME_SET.has(record.tool)) {
      return this.invalidArgs(record.tool, `unknown tool "${record.tool}"`);
    }

    const tool = record.tool as (typeof TOOL_NAMES)[number];
    const isLocalTool =
      tool === 'list_browsers' ||
      tool === 'select_browser' ||
      tool === 'switch_browser' ||
      tool === 'fetch_handle';

    if (!isLocalTool && this.killSwitch) {
      return this.killSwitchPayload();
    }

    const schema = TOOL_INPUT_SCHEMAS[tool];
    const parsed = schema.safeParse(record.args);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'args'}: ${issue.message}`)
        .join('; ');
      return this.invalidArgs(tool, detail);
    }
    const args: Record<string, unknown> = isRecord(parsed.data) ? parsed.data : {};

    if (isLocalTool) {
      return this.runLocalTool(tool, record, args);
    }

    const policy = this.policyFor(record.sessionId);
    if ('problem' in policy) {
      return this.policyDenied(policy.problem);
    }
    if (policy.readOnly === true && isWriteCall(tool, args)) {
      return this.policyDenied(`read-only mode is on, so ${tool} is refused`);
    }

    const url = args['url'];
    if (typeof url === 'string' && (tool === 'navigate' || tool === 'tabs_create')) {
      const { deny } = evaluatePolicy(policy, { tool, args, url });
      if (deny !== undefined) {
        return this.policyDenied(deny);
      }
    }
    if (typeof url === 'string') {
      const block = isUrlBlocked(url, this.blockedUrlPatterns);
      if (block.blocked) {
        return {
          ok: false,
          error: createToolError(
            TabPilotErrorCode.BLOCKED_URL,
            `url is blocked — open a different site${
              block.matchedPattern === undefined ? '' : ` (matched ${block.matchedPattern})`
            }`,
          ),
        };
      }
    }

    if (tool === 'eval_js') {
      const expression = args['expression'];
      if (typeof expression === 'string') {
        const candidateUrl = typeof args['url'] === 'string' ? args['url'] : undefined;
        const sensitive =
          candidateUrl !== undefined &&
          isUrlBlocked(candidateUrl, this.blockedUrlPatterns).blocked;
        const safety = checkEvalJsSafety(expression, sensitive);
        if (!safety.allowed) {
          return {
            ok: false,
            error: createToolError(
              TabPilotErrorCode.INVALID_ARGS,
              `${safety.reason ?? 'script is not allowed'} — rewrite the script and retry`,
            ),
          };
        }
      }
    }

    const browserId = this.sessions.getActiveBrowser(record.sessionId);
    if (
      record.expectedBrowserId !== undefined &&
      browserId !== undefined &&
      browserId !== record.expectedBrowserId
    ) {
      return {
        ok: false,
        error: createToolError(
          TabPilotErrorCode.INVALID_ARGS,
          `the session's browser changed from "${record.expectedBrowserId}" to "${browserId}" before this call — re-select the browser and retry`,
          'call list_browsers, then select_browser with the exact browserId or alias',
          { expectedBrowserId: record.expectedBrowserId, actualBrowserId: browserId },
        ),
      };
    }
    if (browserId === undefined || !this.hosts.has(browserId)) {
      return {
        ok: false,
        error: createToolError(
          TabPilotErrorCode.NO_BROWSER_CONNECTED,
          'no browser connected — open Chrome with the TabPilot extension',
        ),
      };
    }

    const extVersion = this.sessions
      .listBrowsers()
      .find((browser) => browser.browserId === browserId)?.extVersion;
    if (
      (policy.rules ?? []).length > 0 &&
      compareVersions(extVersion ?? '0.0.0', MIN_POLICY_EXTENSION) < 0
    ) {
      // An older extension would ignore the rules without saying so.
      return this.policyDenied(
        `your site rules need TabPilot extension ${MIN_POLICY_EXTENSION} or later — reload it at chrome://extensions`,
      );
    }
    const dispatch = (): Promise<ToolResultPayload> =>
      this.dispatchToHost(record, browserId, tool, args, policy);

    const tabId = args['tabId'];
    if (typeof tabId === 'number' && this.handoffTabs.has(tabKey(browserId, tabId))) {
      return {
        ok: false,
        error: createToolError(
          TabPilotErrorCode.HANDOFF_ACTIVE,
          'the user is working in this tab — wait for the handoff to finish',
        ),
      };
    }
    if (typeof tabId === 'number' && tool === 'handoff') {
      const key = tabKey(browserId, tabId);
      this.handoffTabs.add(key);
      try {
        return await this.sessions.withTabLock(tabId, dispatch);
      } finally {
        this.handoffTabs.delete(key);
      }
    }
    if (typeof tabId === 'number') {
      return this.sessions.withTabLock(tabId, dispatch);
    }
    if (tool === 'resize_window') {
      return this.sessions.withFocusLock(dispatch);
    }
    return dispatch();
  }

  private policyFor(sessionId: string): Policy | { problem: string } {
    let rules: Policy;
    try {
      rules = readRules(this.rulesPath);
    } catch (cause) {
      // Guessing around a broken file could allow what the user meant to block.
      return { problem: `${errorMessage(cause)} — fix it, then retry` };
    }
    const readOnly =
      rules.readOnly === true || this.sessions.getSession(sessionId)?.readOnly === true;
    return { ...rules, ...(readOnly ? { readOnly } : {}) };
  }

  private policyDenied(reason: string): ToolResultPayload {
    return {
      ok: false,
      error: createToolError(
        TabPilotErrorCode.POLICY_DENIED,
        reason,
        'Tell the user what was refused; only they should change this setting',
      ),
    };
  }

  private runLocalTool(
    tool: 'list_browsers' | 'select_browser' | 'switch_browser' | 'fetch_handle',
    record: CallRecord,
    args: Record<string, unknown>,
  ): Promise<ToolResultPayload> | ToolResultPayload {
    if (tool === 'list_browsers') {
      const browsers = this.sessions.listBrowsers().map((browser) => {
        const versionWarning = versionMismatchHint(browser.extVersion, this.version);
        return {
        browserId: browser.browserId,
        ...(browser.browserAlias === undefined
          ? {}
          : { browserAlias: browser.browserAlias }),
        browser: browser.browser,
        profile: browser.profile,
        focused: browser.focused,
        extVersion: browser.extVersion,
        ...(versionWarning === undefined ? {} : { versionWarning }),
        };
      });
      return { ok: true, result: { browsers }, _meta: { untrusted: false } };
    }

    if (tool === 'select_browser') {
      const id = args['browserId'];
      const alias = args['browserAlias'];
      const selector =
        typeof id === 'string' && id !== ''
          ? id
          : typeof alias === 'string' && alias !== ''
            ? alias
            : undefined;
      if (selector === undefined) {
        return this.invalidArgs(tool, 'browserId or browserAlias is required');
      }
      const found = this.findBrowser(selector);
      if ('failure' in found) {
        return found.failure;
      }
      const browser = found.browser;
      this.sessions.selectBrowser(record.sessionId, browser.browserId);
      return {
        ok: true,
        result: {
          browserId: browser.browserId,
          ...(browser.browserAlias === undefined
            ? {}
            : { browserAlias: browser.browserAlias }),
        },
        _meta: { untrusted: false },
      };
    }

    if (tool === 'switch_browser') {
      return this.runSwitchBrowser(record, args);
    }

    const handle = args['handle'];
    if (typeof handle !== 'string' || handle === '') {
      return this.invalidArgs(tool, 'handle is required');
    }
    const stored = this.payloadStore.get(handle);
    if (stored === undefined) {
      return this.invalidArgs(tool, 'unknown or expired handle — run the tool again');
    }
    const owner = stored.meta['sessionId'];
    if (typeof owner === 'string' && owner !== record.sessionId) {
      return this.invalidArgs(tool, 'handle belongs to another session');
    }
    return {
      ok: true,
      result: stored.data,
      _meta: { untrusted: stored.meta['untrusted'] === true, handle },
    };
  }

  /**
   * Exact immutable id first, then an exact case-insensitive alias. A missing
   * or duplicated alias fails with the connected ids so the caller can choose.
   */
  private findBrowser(
    selector: string,
  ): { browser: ConnectedBrowser } | { failure: ToolResultPayload } {
    const looked = this.lookupBrowser(selector);
    if (looked.kind === 'found') {
      return { browser: looked.browser };
    }
    if (looked.kind === 'ambiguous') {
      return { failure: looked.failure };
    }
    return { failure: this.missingBrowserPayload(selector) };
  }

  private lookupBrowser(
    selector: string,
  ):
    | { kind: 'found'; browser: ConnectedBrowser }
    | { kind: 'missing' }
    | { kind: 'ambiguous'; failure: ToolResultPayload } {
    const browsers = this.sessions.listBrowsers();
    const exact = browsers.find((browser) => browser.browserId === selector);
    if (exact !== undefined) {
      return { kind: 'found', browser: exact };
    }

    const lowered = selector.toLowerCase();
    const aliasMatches = browsers.filter(
      (browser) => browser.browserAlias?.toLowerCase() === lowered,
    );
    if (aliasMatches.length === 1) {
      const browser = aliasMatches[0];
      if (browser !== undefined) {
        return { kind: 'found', browser };
      }
    }
    if (aliasMatches.length > 1) {
      const candidates = aliasMatches.map((browser) => ({
        browserId: browser.browserId,
        ...(browser.browserAlias === undefined ? {} : { browserAlias: browser.browserAlias }),
      }));
      return {
        kind: 'ambiguous',
        failure: {
          ok: false,
          error: createToolError(
            TabPilotErrorCode.INVALID_ARGS,
            `browser alias "${selector}" matches ${aliasMatches.length} connected profiles — choose one by exact browserId`,
            'call list_browsers, then select_browser with the exact browserId',
            { candidates },
          ),
        },
      };
    }
    return { kind: 'missing' };
  }

  private missingBrowserPayload(selector: string): ToolResultPayload {
    const browsers = this.sessions.listBrowsers();
    return {
      ok: false,
      error: createToolError(
        TabPilotErrorCode.INVALID_ARGS,
        `no connected browser matches "${selector}" — call list_browsers to see connected profiles`,
        'call list_browsers, then select_browser with the exact browserId or alias',
        { available: this.availableBrowsers(browsers) },
      ),
    };
  }

  private availableBrowsers(
    browsers: readonly ConnectedBrowser[],
  ): Array<{ browserId: string; browserAlias?: string }> {
    return browsers.map((browser) => ({
      browserId: browser.browserId,
      ...(browser.browserAlias === undefined ? {} : { browserAlias: browser.browserAlias }),
    }));
  }

  /**
   * Pin now when the profile is already connected. Otherwise wait until a
   * matching profile connects, or until any profile that was not connected
   * at the start of the call connects when no selector was given.
   * The session's tab set is left as it is; later browser tools go to the new pin.
   */
  private runSwitchBrowser(
    record: CallRecord,
    args: Record<string, unknown>,
  ): Promise<ToolResultPayload> | ToolResultPayload {
    const timeoutMs =
      typeof args['timeoutMs'] === 'number'
        ? args['timeoutMs']
        : SWITCH_BROWSER_DEFAULT_TIMEOUT_MS;
    const id = args['browserId'];
    const alias = args['browserAlias'];
    const selector =
      typeof id === 'string' && id !== ''
        ? id
        : typeof alias === 'string' && alias !== ''
          ? alias
          : undefined;

    if (selector !== undefined) {
      const looked = this.lookupBrowser(selector);
      if (looked.kind === 'found') {
        return this.pinBrowserPayload(record.sessionId, looked.browser);
      }
      if (looked.kind === 'ambiguous') {
        return looked.failure;
      }
      const started = Date.now();
      this.announceBrowserWait(record, selector);
      return this.waitForBrowser(
        record,
        timeoutMs,
        () => {
          const again = this.lookupBrowser(selector);
          if (again.kind === 'missing') {
            return undefined;
          }
          if (again.kind === 'ambiguous') {
            return again.failure;
          }
          return this.pinBrowserPayload(record.sessionId, again.browser, Date.now() - started);
        },
        () => this.switchTimeoutPayload(selector),
      );
    }

    const known = new Set(this.sessions.listBrowsers().map((browser) => browser.browserId));
    const started = Date.now();
    this.announceBrowserWait(record, undefined);
    return this.waitForBrowser(
      record,
      timeoutMs,
      () => {
        const fresh = this.sessions
          .listBrowsers()
          .find((browser) => !known.has(browser.browserId));
        if (fresh === undefined) {
          return undefined;
        }
        return this.pinBrowserPayload(record.sessionId, fresh, Date.now() - started);
      },
      () => this.switchTimeoutPayload(undefined),
    );
  }

  private pinBrowserPayload(
    sessionId: string,
    browser: ConnectedBrowser,
    waitedMs?: number,
  ): ToolResultPayload {
    this.sessions.selectBrowser(sessionId, browser.browserId);
    return {
      ok: true,
      result: {
        browserId: browser.browserId,
        ...(browser.browserAlias === undefined ? {} : { browserAlias: browser.browserAlias }),
        ...(waitedMs === undefined ? {} : { waitedMs }),
      },
      _meta: { untrusted: false },
    };
  }

  private switchTimeoutPayload(selector: string | undefined): ToolResultPayload {
    const available = this.availableBrowsers(this.sessions.listBrowsers());
    const listed =
      available.length === 0
        ? 'none'
        : available
            .map((browser) =>
              browser.browserAlias === undefined
                ? browser.browserId
                : `${browser.browserAlias} (${browser.browserId})`,
            )
            .join(', ');
    const waitingFor =
      selector === undefined ? 'a new Chrome profile' : `Chrome profile "${selector}"`;
    return {
      ok: false,
      error: createToolError(
        TabPilotErrorCode.NO_BROWSER_CONNECTED,
        `timed out waiting for ${waitingFor} to connect — connected browsers: ${listed}`,
        'open that Chrome profile with the TabPilot extension enabled, then retry switch_browser',
        { available },
      ),
    };
  }

  private announceBrowserWait(record: CallRecord, selector: string | undefined): void {
    const line = switchBrowserWaitNotice(selector);
    try {
      this.notice(`${line}\n`);
    } catch {
      // A broken stderr sink must not fail the wait.
    }
    this.send(record.peer, {
      v: PROTOCOL_VERSION,
      id: record.id,
      type: 'event',
      event: 'browser_wait',
      payload: { message: line },
    });
  }

  private waitForBrowser(
    record: CallRecord,
    timeoutMs: number,
    check: () => ToolResultPayload | undefined,
    onTimeout: () => ToolResultPayload,
  ): Promise<ToolResultPayload> {
    return new Promise<ToolResultPayload>((resolve) => {
      const waiter: BrowserWaiter = {
        peer: record.peer,
        timer: undefined as unknown as NodeJS.Timeout,
        resolve,
        check,
      };
      waiter.timer = setTimeout(() => {
        if (!this.browserWaiters.includes(waiter)) {
          return;
        }
        this.settleBrowserWaiter(waiter, onTimeout());
      }, timeoutMs);
      waiter.timer.unref();
      this.browserWaiters.push(waiter);
      this.notifyBrowserWaiters();
    });
  }

  private notifyBrowserWaiters(): void {
    for (const waiter of Array.from(this.browserWaiters)) {
      let payload: ToolResultPayload | undefined;
      try {
        payload = waiter.check();
      } catch {
        continue;
      }
      if (payload !== undefined) {
        this.settleBrowserWaiter(waiter, payload);
      }
    }
  }

  private settleBrowserWaiter(waiter: BrowserWaiter, payload: ToolResultPayload): void {
    const index = this.browserWaiters.indexOf(waiter);
    if (index === -1) {
      return;
    }
    this.browserWaiters.splice(index, 1);
    clearTimeout(waiter.timer);
    waiter.resolve(payload);
  }

  private cancelBrowserWaiters(payload: ToolResultPayload, peer?: Peer): void {
    for (const waiter of Array.from(this.browserWaiters)) {
      if (peer !== undefined && waiter.peer !== peer) {
        continue;
      }
      this.settleBrowserWaiter(waiter, payload);
    }
  }

  private dispatchToHost(
    record: CallRecord,
    browserId: string,
    tool: string,
    args: Record<string, unknown>,
    policy: Policy,
  ): Promise<ToolResultPayload> {
    const host = this.hosts.get(browserId);
    if (host === undefined || host.closed) {
      return Promise.resolve({
        ok: false,
        error: createToolError(
          TabPilotErrorCode.NO_BROWSER_CONNECTED,
          'no browser connected — open Chrome with the TabPilot extension',
        ),
      });
    }
    if (this.killSwitch) {
      return Promise.resolve(this.killSwitchPayload());
    }

    return new Promise<ToolResultPayload>((resolve) => {
      const wireId = this.nextWireId(record.id);
      const timer = setTimeout(() => {
        this.pendingHostCalls.delete(wireId);
        resolve({
          ok: false,
          error: createToolError(
            TabPilotErrorCode.INTERNAL_ERROR,
            'browser did not answer — check the TabPilot extension is connected',
          ),
        });
      }, tool === 'handoff' ? handoffTimeout(args) + 5_000 : this.toolTimeoutMs);
      timer.unref();

      this.pendingHostCalls.set(wireId, { wireId, host, record, resolve, timer });
      this.send(host, {
        v: PROTOCOL_VERSION,
        id: wireId,
        type: 'tool_call',
        sessionId: record.sessionId,
        agentName: record.agent,
        browserId,
        tool,
        args,
        ...(Object.keys(policy).length === 0 ? {} : { policy }),
        ...(this.sessions.getSession(record.sessionId)?.replay === true ? { replay: true } : {}),
      });
    });
  }

  private handleToolResult(peer: Peer, raw: Record<string, unknown>): void {
    if (peer.role !== 'host') {
      return;
    }
    const id = raw['id'];
    if (typeof id !== 'string') {
      return;
    }

    const pending = this.pendingHostCalls.get(id);
    if (pending === undefined) {
      return;
    }
    this.pendingHostCalls.delete(id);
    clearTimeout(pending.timer);

    if (raw['ok'] !== true) {
      pending.resolve({ ok: false, error: parseToolError(raw['error']) });
      return;
    }

    const result = raw['result'];
    const { journal, ...meta } = isRecord(raw['_meta']) ? raw['_meta'] : {};
    const parsedJournal = JournalMetaSchema.safeParse(journal);
    if (parsedJournal.success) {
      pending.record.journal = parsedJournal.data;
    }
    const bytes = this.payloadStore.bytesOf(result);

    if (bytes > this.maxInlineBytes) {
      const summary = summariseResult(pending.record.tool, result, bytes);
      const stored = this.payloadStore.put(result, {
        kind: 'tool_result',
        mimeType: 'application/json',
        summary,
        tool: pending.record.tool,
        sessionId: pending.record.sessionId,
        untrusted: meta['untrusted'] === true,
      });
      pending.resolve({
        ok: true,
        result: { handle: stored.handle, byteLength: stored.bytes, summary },
        _meta: { ...meta, handle: stored.handle, truncated: true },
      });
      return;
    }

    pending.resolve({ ok: true, result, _meta: meta });
  }

  private handleEvent(raw: Record<string, unknown>): void {
    if (raw['event'] === 'recorded_action') {
      const parsed = RecordedActionPayloadSchema.safeParse(raw['payload']);
      if (parsed.success) {
        const { recordingId, ...action } = parsed.data;
        this.journal.log({
          ...action,
          sessionId: recordingId,
          agent: 'user',
          ok: true,
          durationMs: 0,
          resultBytes: 0,
        });
      }
      return;
    }
    if (raw['event'] !== 'kill_switch' || !isRecord(raw['payload'])) {
      return;
    }
    const payload = raw['payload'];
    const active = payload['active'] === true;
    const reason = payload['reason'];
    const resolvedReason: KillSwitchReason =
      reason === 'hotkey' || reason === 'panel' || reason === 'resume'
        ? reason
        : active
          ? 'panel'
          : 'resume';
    this.setKillSwitch(active, resolvedReason);
  }

  private handleApprovalResponse(raw: Record<string, unknown>): void {
    const id = raw['id'];
    const decision = raw['decision'];
    if (typeof id !== 'string' || typeof decision !== 'string') {
      return;
    }
    if (
      decision !== 'allow_once' &&
      decision !== 'allow_agent' &&
      decision !== 'always' &&
      decision !== 'block' &&
      decision !== 'deny'
    ) {
      return;
    }
    this.approvalWaiters.get(id)?.(decision);
  }

  private finishCall(record: CallRecord, payload: ToolResultPayload): void {
    if (record.settled) {
      return;
    }
    record.settled = true;
    this.inFlight.delete(record.key);

    if (payload.ok) {
      this.rememberCreatedTab(record, payload.result);
      this.mentionNotes(record, payload);
    }

    const status = this.statusOf(payload);
    this.audit.log({
      sessionId: record.sessionId,
      agent: record.agent,
      tool: record.tool,
      origin: originOfUrl(record.args['url']),
      args: record.args,
      status,
      durationMs: Date.now() - record.startedAt,
      error: payload.ok
        ? undefined
        : `${payload.error?.code ?? 'ERROR'}: ${payload.error?.message ?? 'unknown error'}`,
    });

    this.writeJournal(record, payload);

    this.sendResult(record.peer, record.id, record.sessionId, payload);
  }

  /** Say that notes exist. Their text stays out, because a page may have shaped it. */
  private mentionNotes(record: CallRecord, payload: ToolResultPayload): void {
    if (record.tool !== 'navigate' || !isRecord(payload.result)) return;
    const url = payload.result['url'];
    if (typeof url !== 'string' || !/^https?:/i.test(url)) return;
    const count = countNotes(url);
    if (count > 0)
      payload.result = {
        ...payload.result,
        siteNotes: `${count} saved: tabpilot notes show ${siteKey(url)}`,
      };
  }

  private writeJournal(record: CallRecord, payload: ToolResultPayload): void {
    const sessionName = this.sessions.getSession(record.sessionId)?.sessionName;
    const base = {
      sessionId: record.sessionId,
      ...(sessionName === undefined ? {} : { sessionName }),
      agent: record.agent,
      ...(record.peer.via === undefined ? {} : { via: record.peer.via }),
      ...(isRecord(payload.result) && typeof payload.result['dataBase64'] === 'string'
        ? { image: true as const }
        : {}),
      durationMs: Date.now() - record.startedAt,
      resultBytes: Buffer.byteLength(JSON.stringify(payload.result ?? payload.error ?? null)),
    };
    const steps = record.journal?.steps;
    const calls = record.args['steps'];
    if (record.tool === 'batch' && steps !== undefined && Array.isArray(calls)) {
      // One line per step, so a batch reads like the same calls made singly.
      for (const [index, step] of steps.entries()) {
        const call: unknown = calls[index];
        if (!isRecord(call) || typeof call['tool'] !== 'string') continue;
        this.journal.log({
          ...base,
          ...step,
          tool: call['tool'],
          args: isRecord(call['args']) ? call['args'] : {},
          durationMs: index === 0 ? base.durationMs : 0,
          resultBytes: index === 0 ? base.resultBytes : 0,
        });
      }
      return;
    }
    this.journal.log({
      ...base,
      tool: record.tool,
      args: record.args,
      ok: payload.ok,
      ...(record.journal?.url === undefined ? {} : { url: record.journal.url }),
      ...(record.journal?.target === undefined ? {} : { target: record.journal.target }),
      ...(record.journal?.shot === undefined ? {} : { shot: record.journal.shot }),
      ...(payload.ok ? {} : { error: payload.error?.code ?? 'ERROR' }),
    });
  }

  /** Keep `tabs_create` tab ids on the session so a later `--session` reattach still owns them. */
  private rememberCreatedTab(record: CallRecord, result: unknown): void {
    if (record.tool !== 'tabs_create' || !isRecord(result)) {
      return;
    }
    const tabId = result['tabId'];
    if (typeof tabId !== 'number' || !Number.isInteger(tabId) || tabId < 0) {
      return;
    }
    this.sessions.addTab(record.sessionId, tabId);
  }

  private statusOf(payload: ToolResultPayload): AuditStatus {
    if (payload.ok) {
      return 'ok';
    }
    const code = payload.error?.code;
    if (
      code === TabPilotErrorCode.KILL_SWITCH_ACTIVE ||
      code === TabPilotErrorCode.BLOCKED_URL
    ) {
      return 'blocked';
    }
    return 'error';
  }

  private sendResult(
    peer: Peer,
    id: string,
    sessionId: string,
    payload: ToolResultPayload,
  ): void {
    const message: Record<string, unknown> = {
      v: PROTOCOL_VERSION,
      id,
      type: 'tool_result',
      sessionId,
      ok: payload.ok,
      result: payload.result,
      error: payload.error,
    };
    message['_meta'] = payload['_meta'];
    this.send(peer, message);
  }

  private send(peer: Peer, message: Record<string, unknown>): void {
    if (peer.closed || peer.socket.destroyed) {
      return;
    }
    try {
      peer.socket.write(encodeNdjson(message));
    } catch {
      // The socket is gone; its close handler cleans up.
    }
  }

  private broadcast(message: Record<string, unknown>): void {
    for (const peer of this.peers) {
      this.send(peer, message);
    }
  }

  private broadcastEvent(event: EventName, payload: unknown): void {
    this.broadcast({
      v: PROTOCOL_VERSION,
      id: randomUUID(),
      type: 'event',
      event,
      payload,
    });
  }

  private dropPeer(peer: Peer): void {
    if (peer.closed) {
      return;
    }
    peer.closed = true;
    this.peers.delete(peer);
    try {
      peer.socket.destroy();
    } catch {
      // Already destroyed.
    }

    if (peer.role === 'host' && peer.browserId !== undefined) {
      if (this.hosts.get(peer.browserId) === peer) {
        this.hosts.delete(peer.browserId);
        this.sessions.unregisterBrowser(peer.browserId);
      }
    }

    if (peer.role === 'client' && peer.sessionId !== undefined) {
      this.cancelBrowserWaiters(
        {
          ok: false,
          error: createToolError(
            TabPilotErrorCode.INTERNAL_ERROR,
            'client disconnected — reconnect and retry',
          ),
        },
        peer,
      );
      if (this.clients.get(peer.sessionId) === peer) {
        this.clients.delete(peer.sessionId);
        // `endSession` emits the `session_update` event through its listener.
        this.sessions.endSession(peer.sessionId);
      }
    }

    for (const [wireId, pending] of this.pendingHostCalls) {
      if (pending.host === peer) {
        clearTimeout(pending.timer);
        this.pendingHostCalls.delete(wireId);
        pending.resolve({
          ok: false,
          error: createToolError(
            TabPilotErrorCode.NO_BROWSER_CONNECTED,
            'no browser connected — open Chrome with the TabPilot extension',
          ),
        });
      }
    }

    for (const call of this.inFlight.values()) {
      if (call.peer === peer) {
        this.finishCall(call, {
          ok: false,
          error: createToolError(
            TabPilotErrorCode.INTERNAL_ERROR,
            'client disconnected — reconnect and retry',
          ),
        });
      }
    }
  }

  private invalidArgs(tool: string, detail: string): ToolResultPayload {
    return {
      ok: false,
      error: createToolError(
        TabPilotErrorCode.INVALID_ARGS,
        `invalid arguments for ${tool} — check the tool schema and retry`,
        undefined,
        detail,
      ),
    };
  }

  private killSwitchPayload(): ToolResultPayload {
    return {
      ok: false,
      error: createToolError(
        TabPilotErrorCode.KILL_SWITCH_ACTIVE,
        'kill switch is on — resume from the side panel',
      ),
    };
  }

  private nextWireId(requested: string): string {
    if (!this.pendingHostCalls.has(requested)) {
      return requested;
    }
    for (;;) {
      const candidate = `${requested}:${randomBytes(3).toString('hex')}`;
      if (!this.pendingHostCalls.has(candidate)) {
        return candidate;
      }
    }
  }

  private async clearStaleSocket(socketPath: string): Promise<void> {
    const probe = await probeDaemonSocket(socketPath);
    if (probe.status === 'open') {
      throw new Error(`another tabpilot daemon is already listening on ${socketPath}`);
    }
    if (isDaemonSocketPermissionErrno(probe.errno)) {
      throw daemonSocketError(socketPath, probe.errno, probe.message);
    }
    fs.rmSync(socketPath, { force: true });
  }
}

/** Unix-domain peers have no remote address. Loopback covers a future TCP probe. */
function isLocalPeerSocket(socket: net.Socket): boolean {
  const remote = socket.remoteAddress;
  if (remote === undefined || remote === '') {
    return true;
  }
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

function summariseResult(tool: string, data: unknown, bytes: number): string {
  if (isRecord(data)) {
    const width = data['width'];
    const height = data['height'];
    const tree = data['tree'];
    const text = data['text'];
    if (typeof width === 'number' && typeof height === 'number') {
      return `${tool} ${width}×${height} · ${bytes} bytes`;
    }
    if (typeof tree === 'string') {
      return `${tool} tree · ${bytes} bytes`;
    }
    if (typeof text === 'string') {
      return `${tool} text · ${bytes} bytes`;
    }
  }
  return `${tool} result · ${bytes} bytes`;
}

/** Construct, start and return a daemon. */
export async function startDaemon(options: DaemonOptions = {}): Promise<TabPilotDaemon> {
  const daemon = new TabPilotDaemon(options);
  await daemon.start();
  return daemon;
}
