/**
 * `DaemonClient` — the client half of the Unix-socket protocol.
 *
 * An MCP server or a CLI invocation talks NDJSON to `tabpilotd`: it sends a
 * `hello` with `role: 'client'`, keeps the assigned session id, then correlates
 * every `tool_call` with its `tool_result` by request id.
 *
 * If the socket is missing or refuses the connection, the client can spawn a
 * detached `tabpilot daemon` and wait up to three seconds for it to accept
 * connections. EACCES/EPERM is reported as `PERMISSION_DENIED` and does not
 * spawn another daemon or look like "no daemon listening". Tests disable
 * auto-start with `autoStart: false`.
 *
 * After `hello_ack`, the client compares `daemonVersion` with this build. A
 * missing or different version is a stale broker. If this process spawned that
 * broker, it asks the broker to shut down and starts the current build once.
 * Otherwise it fails with a hint to restart the daemon. A process never
 * restarts more than once.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createToolError,
  encodeNdjson,
  NdjsonDecoder,
  PROTOCOL_VERSION,
  SWITCH_BROWSER_DEFAULT_TIMEOUT_MS,
  SWITCH_BROWSER_MAX_TIMEOUT_MS,
  type TabPilotError,
  HANDOFF_DEFAULT_TIMEOUT_MS,
  TabPilotErrorCode,
  type ToolName,
  type ToolResultMessage,
} from '@tabpilot/protocol';

import { standaloneBinary } from './binary.js';
import { getSocketPath } from './paths.js';
import { CLI_VERSION } from './version.js';

/** How the daemon may be launched when the socket is not there yet. */
export interface DaemonSpawnOptions {
  socketPath: string;
  /** JavaScript entry point of the CLI (`dist/index.js`). */
  cliEntry: string;
  /** Node executable. Defaults to `process.execPath`. */
  nodePath: string;
}

export type DaemonSpawner = (options: DaemonSpawnOptions) => void;

export interface DaemonClientOptions {
  /** Defaults to `getSocketPath()`. */
  socketPath?: string;
  /** Agent name sent in `hello`. Defaults to `tabpilot-cli`. */
  agentName?: string;
  /** Optional `TABPILOT_SESSION`-style session name. */
  /** Refuse changes in this session. Defaults to `TABPILOT_READ_ONLY=1`. */
  readOnly?: boolean;
  /** Save screenshots for `tabpilot replay`. Defaults to `TABPILOT_REPLAY=1`. */
  replay?: boolean;
  /** Names the command that reads the results itself, for `tabpilot usage`. */
  via?: string;
  sessionName?: string;
  /** Spawn the daemon when the socket is absent. Default true. */
  autoStart?: boolean;
  /** How long to wait for a spawned daemon. Default 3000 ms. */
  startTimeoutMs?: number;
  /** Default per-call timeout. Default 120000 ms. */
  defaultToolTimeoutMs?: number;
  /** Injection point for tests and embedders. */
  spawnDaemon?: DaemonSpawner;
  /** Diagnostics sink. Defaults to nothing. */
  logger?: (message: string) => void;
  /**
   * Where `switch_browser` wait notices are written. Defaults to stderr.
   * The daemon also prints the line on its own stderr.
   */
  stderr?: (text: string) => void;
}

export interface CallToolOptions {
  /**
   * Fail rather than reroute if the session's selected browser id changed
   * between an explicit selection and this action (for example when a
   * concurrent client repinned the same named session).
   */
  expectedBrowserId?: string;
}

export interface DaemonHelloAck {
  sessionId: string;
  tabGroupLabel?: string;
  tabGroupColor?: string;
  killSwitchActive: boolean;
  browserId?: string;
  protocolVersion: number;
  /** Absent when the broker predates version reporting. */
  daemonVersion?: string;
  /** Unix ms when the broker process started, when it reports one. */
  startedAt?: number;
}

interface PendingCall {
  resolve: (message: ToolResultMessage) => void;
  timer: NodeJS.Timeout;
}

interface HelloWaiter {
  id: string;
  resolve: (ack: DaemonHelloAck) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_START_TIMEOUT_MS = 3000;
const DEFAULT_TOOL_TIMEOUT_MS = 120_000;
const SOCKET_POLL_INTERVAL_MS = 50;

/** Printed when a stale broker cannot be replaced automatically. */
export const RESTART_DAEMON_HINT =
  "restart the daemon: pkill -f 'tabpilot daemon' or tabpilot doctor --restart";

/**
 * One restart per process. A second stale broker in the same process is reported
 * instead of shut down again, so a broker that comes back stale cannot loop.
 */
let daemonRestartAttempted = false;

/** Test hook. Production clients leave the guard set for the life of the process. */
export function resetDaemonRestartAttemptForTests(): void {
  daemonRestartAttempted = false;
}

function daemonVersionLabel(version: string | undefined): string {
  return version === undefined || version === '' ? 'no version' : version;
}

/** The broker's package version is this build. Missing counts as stale. */
export function isCurrentDaemonVersion(daemonVersion: string | undefined): boolean {
  return daemonVersion === CLI_VERSION;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Connect failure whose errno the CLI should print instead of `INTERNAL_ERROR`. */
export class DaemonConnectionError extends Error {
  readonly code: TabPilotErrorCode;
  readonly nextStep?: string;

  constructor(code: TabPilotErrorCode, message: string, nextStep?: string) {
    super(message);
    this.name = 'DaemonConnectionError';
    this.code = code;
    this.nextStep = nextStep;
  }
}

/** The connected broker is not this build, and it was not replaced. */
export class StaleDaemonError extends DaemonConnectionError {
  readonly cliVersion: string;
  readonly daemonVersion?: string;
  readonly startedAt?: number;

  constructor(
    message: string,
    cliVersion: string,
    daemonVersion: string | undefined,
    startedAt?: number,
  ) {
    super(TabPilotErrorCode.DAEMON_UNREACHABLE, message, RESTART_DAEMON_HINT);
    this.name = 'StaleDaemonError';
    this.cliVersion = cliVersion;
    this.daemonVersion = daemonVersion;
    if (startedAt !== undefined) {
      this.startedAt = startedAt;
    }
  }

  static mismatch(daemonVersion: string | undefined, startedAt?: number): StaleDaemonError {
    return new StaleDaemonError(
      `stale TabPilot daemon (daemon ${daemonVersionLabel(daemonVersion)}, cli ${CLI_VERSION}). ${RESTART_DAEMON_HINT}`,
      CLI_VERSION,
      daemonVersion,
      startedAt,
    );
  }

  static restartFailed(
    daemonVersion: string | undefined,
    reason: string,
    startedAt?: number,
  ): StaleDaemonError {
    return new StaleDaemonError(
      `could not restart the stale TabPilot daemon (daemon ${daemonVersionLabel(daemonVersion)}, cli ${CLI_VERSION}): ${reason}. ${RESTART_DAEMON_HINT}`,
      CLI_VERSION,
      daemonVersion,
      startedAt,
    );
  }
}

export type DaemonSocketProbe =
  | { status: 'open' }
  | { status: 'closed'; errno: string; message: string };

/** Node's string `error.code` (`EPERM`), not the numeric `error.errno`. */
function errnoOf(cause: unknown): string {
  if (typeof cause === 'object' && cause !== null) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') {
      return code;
    }
    const errno = (cause as { errno?: unknown }).errno;
    if (typeof errno === 'string' && errno !== '') {
      return errno;
    }
    if (typeof errno === 'number') {
      return String(errno);
    }
  }
  return 'UNKNOWN';
}

export function isDaemonSocketPermissionErrno(errno: string): boolean {
  return errno === 'EACCES' || errno === 'EPERM';
}

/** Missing socket, nothing listening, or a connect that hung. Safe to auto-start. */
function isDaemonSocketAbsentErrno(errno: string): boolean {
  return errno === 'ENOENT' || errno === 'ECONNREFUSED' || errno === 'ETIMEDOUT';
}

const PERMISSION_NEXT_STEP = 'rerun with sandbox escalation / network access';
const START_DAEMON_NEXT_STEP = 'start it with "tabpilot daemon"';

/** Map a connect errno to the error the CLI and MCP server should surface. */
export function daemonSocketError(
  socketPath: string,
  errno: string,
  systemMessage: string,
): DaemonConnectionError {
  if (isDaemonSocketPermissionErrno(errno)) {
    return new DaemonConnectionError(
      TabPilotErrorCode.PERMISSION_DENIED,
      `permission denied connecting to the TabPilot daemon socket ${socketPath} — the agent sandbox may block Unix sockets; rerun with sandbox escalation / network access`,
      PERMISSION_NEXT_STEP,
    );
  }
  if (isDaemonSocketAbsentErrno(errno)) {
    return new DaemonConnectionError(
      TabPilotErrorCode.DAEMON_UNREACHABLE,
      `no daemon listening on ${socketPath} — start it with "tabpilot daemon" and retry`,
      START_DAEMON_NEXT_STEP,
    );
  }
  return new DaemonConnectionError(
    TabPilotErrorCode.DAEMON_UNREACHABLE,
    `cannot connect to the TabPilot daemon socket ${socketPath} (${errno}): ${systemMessage}`,
  );
}

/** Best guess at the compiled CLI entry, used only when auto-starting. */
export function resolveCliEntry(): string {
  const argvEntry = process.argv[1];
  if (argvEntry !== undefined && /\.(?:c|m)?js$/.test(argvEntry)) {
    return path.resolve(argvEntry);
  }
  return fileURLToPath(new URL('./index.js', import.meta.url));
}

/** Environment that points a spawned daemon at the client's socket. */
function daemonEnvironment(socketPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (path.resolve(socketPath) !== path.resolve(getSocketPath())) {
    env['TABPILOT_HOME'] = path.dirname(socketPath);
  }
  return env;
}

function defaultSpawnDaemon(options: DaemonSpawnOptions): void {
  // A standalone binary is its own entry; there is no script path to pass.
  const args = standaloneBinary() === undefined ? [options.cliEntry, 'daemon'] : ['daemon'];
  const child = spawn(options.nodePath, args, {
    detached: true,
    stdio: 'ignore',
    env: daemonEnvironment(options.socketPath),
  });
  child.unref();
}

/**
 * Connect to `socketPath` and keep the errno. Always attempts the connect so a
 * sandbox `EPERM`/`EACCES` is not mistaken for a missing socket.
 */
export async function probeDaemonSocket(
  socketPath: string,
  timeoutMs = 500,
): Promise<DaemonSocketProbe> {
  return new Promise<DaemonSocketProbe>((resolve) => {
    const socket = net.connect(socketPath);
    let settled = false;
    const finish = (result: DaemonSocketProbe): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => {
      finish({ status: 'open' });
    });
    socket.once('error', (cause: Error) => {
      finish({ status: 'closed', errno: errnoOf(cause), message: messageOf(cause) });
    });
    socket.setTimeout(timeoutMs, () => {
      finish({
        status: 'closed',
        errno: 'ETIMEDOUT',
        message: `timed out connecting to ${socketPath}`,
      });
    });
  });
}

/** Probe whether something accepts connections on `socketPath`. */
export async function isSocketReachable(
  socketPath: string,
  timeoutMs = 500,
): Promise<boolean> {
  const probe = await probeDaemonSocket(socketPath, timeoutMs);
  return probe.status === 'open';
}

export interface EnsureDaemonOptions {
  socketPath?: string;
  /** When false, only probes and never spawns. Default true. */
  autoStart?: boolean;
  timeoutMs?: number;
  cliEntry?: string;
  nodePath?: string;
  spawnDaemon?: DaemonSpawner;
  logger?: (message: string) => void;
  /** Called only when this attempt actually spawns a daemon. */
  onSpawn?: () => void;
}

/**
 * Make sure a daemon is listening. Returns true when a connection succeeds,
 * false when auto-start is disabled or the daemon never came up.
 *
 * Throws `DaemonConnectionError` on EACCES/EPERM (without spawning) and on any
 * other connect failure that is not "nothing listening".
 */
export async function ensureDaemonRunning(options: EnsureDaemonOptions = {}): Promise<boolean> {
  const socketPath = options.socketPath ?? getSocketPath();
  const log = options.logger ?? ((): void => undefined);

  const blockedFrom = (probe: DaemonSocketProbe): DaemonConnectionError | undefined => {
    if (probe.status === 'open') {
      return undefined;
    }
    if (isDaemonSocketAbsentErrno(probe.errno)) {
      return undefined;
    }
    return daemonSocketError(socketPath, probe.errno, probe.message);
  };

  const initial = await probeDaemonSocket(socketPath);
  if (initial.status === 'open') {
    return true;
  }
  const initialBlock = blockedFrom(initial);
  if (initialBlock !== undefined) {
    throw initialBlock;
  }
  if (options.autoStart === false) {
    return false;
  }

  const spawner = options.spawnDaemon ?? defaultSpawnDaemon;
  try {
    spawner({
      socketPath,
      cliEntry: options.cliEntry ?? resolveCliEntry(),
      nodePath: options.nodePath ?? process.execPath,
    });
  } catch (cause) {
    log(`tabpilot: could not start the daemon: ${messageOf(cause)}`);
    return false;
  }
  options.onSpawn?.();

  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS);
  const poll = async (): Promise<boolean> => {
    const probe = await probeDaemonSocket(socketPath);
    if (probe.status === 'open') {
      return true;
    }
    const block = blockedFrom(probe);
    if (block !== undefined) {
      throw block;
    }
    if (Date.now() >= deadline) {
      log('tabpilot: timed out waiting for the daemon socket');
      return false;
    }
    await delay(SOCKET_POLL_INTERVAL_MS);
    return poll();
  };
  return poll();
}

type ShutdownOutcome = 'ack' | 'refused' | 'timeout';

interface ShutdownWaiter {
  id: string;
  settle: (outcome: ShutdownOutcome) => void;
}

/** True once nothing is accepting connections on `socketPath`. */
export async function waitUntilDaemonDown(socketPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const probe = await probeDaemonSocket(socketPath, Math.min(200, timeoutMs));
    if (probe.status === 'closed' && isDaemonSocketAbsentErrno(probe.errno)) {
      await delay(SOCKET_POLL_INTERVAL_MS);
      const again = await probeDaemonSocket(socketPath, Math.min(200, timeoutMs));
      if (again.status === 'closed' && isDaemonSocketAbsentErrno(again.errno)) {
        return true;
      }
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await delay(SOCKET_POLL_INTERVAL_MS);
  }
  return false;
}

/**
 * Ask the broker on `socketPath` to exit. Returns true only when the socket
 * stops accepting connections. A broker that ignores `shutdown` stays up and
 * this returns false.
 */
export async function shutdownDaemon(socketPath: string, timeoutMs = 3000): Promise<boolean> {
  const initial = await probeDaemonSocket(socketPath, Math.min(500, timeoutMs));
  if (initial.status === 'closed') {
    if (isDaemonSocketPermissionErrno(initial.errno)) {
      throw daemonSocketError(socketPath, initial.errno, initial.message);
    }
    return isDaemonSocketAbsentErrno(initial.errno);
  }

  const outcome = await requestShutdown(socketPath, timeoutMs);
  if (outcome === 'refused') {
    return false;
  }
  const waitMs = outcome === 'ack' ? timeoutMs : Math.min(300, timeoutMs);
  return waitUntilDaemonDown(socketPath, waitMs);
}

/** Hello, then `shutdown`, on a fresh connection. Does not check the broker version. */
function requestShutdown(socketPath: string, timeoutMs: number): Promise<ShutdownOutcome> {
  const helloId = `hello_${randomUUID()}`;
  const shutdownId = `shutdown_${randomUUID()}`;

  return new Promise<ShutdownOutcome>((resolve) => {
    const socket = net.connect(socketPath);
    const decoder = new NdjsonDecoder();
    let settled = false;
    let stage: 'hello' | 'shutdown' = 'hello';

    const finish = (outcome: ShutdownOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      finish('timeout');
    }, timeoutMs);

    const sendShutdown = (): void => {
      stage = 'shutdown';
      socket.write(
        encodeNdjson({
          v: PROTOCOL_VERSION,
          id: shutdownId,
          type: 'shutdown',
        }),
      );
    };

    socket.once('connect', () => {
      socket.write(
        encodeNdjson({
          v: PROTOCOL_VERSION,
          id: helloId,
          type: 'hello',
          role: 'client',
          protocolVersion: PROTOCOL_VERSION,
          agentName: 'tabpilot-restart',
          pid: process.pid,
        }),
      );
    });
    socket.on('data', (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = decoder.push(chunk);
      } catch {
        finish('timeout');
        return;
      }
      for (const message of messages) {
        if (!isRecord(message)) {
          continue;
        }
        if (stage === 'hello' && message['type'] === 'hello_ack') {
          try {
            sendShutdown();
          } catch {
            finish('timeout');
          }
          continue;
        }
        if (message['type'] === 'shutdown_ack') {
          finish('ack');
          return;
        }
        if (stage === 'shutdown' && message['type'] === 'tool_result' && message['id'] === shutdownId) {
          finish('refused');
          return;
        }
      }
    });
    socket.once('error', () => {
      finish('timeout');
    });
    socket.once('close', () => {
      finish('timeout');
    });
  });
}

export class DaemonClient {
  readonly socketPath: string;
  readonly agentName: string;
  readonly sessionName?: string;
  readonly readOnly: boolean;
  readonly replay: boolean;
  private readonly via?: string;

  private readonly autoStart: boolean;
  private readonly startTimeoutMs: number;
  private readonly defaultToolTimeoutMs: number;
  private readonly spawnDaemon?: DaemonSpawner;
  private readonly logger: (message: string) => void;
  private readonly stderr: (text: string) => void;

  private socket?: net.Socket;
  private decoder = new NdjsonDecoder();
  private readonly pending = new Map<string, PendingCall>();
  private helloWaiter?: HelloWaiter;
  private shutdownWaiter?: ShutdownWaiter;
  private ack?: DaemonHelloAck;
  private connecting?: Promise<DaemonHelloAck>;
  private closed = false;

  constructor(options: DaemonClientOptions = {}) {
    this.socketPath = options.socketPath ?? getSocketPath();
    this.agentName = options.agentName ?? 'tabpilot-cli';
    this.sessionName = options.sessionName;
    if (options.via !== undefined) this.via = options.via;
    this.replay =
      options.replay === true || /^(1|true)$/i.test(process.env['TABPILOT_REPLAY'] ?? '');
    this.readOnly =
      options.readOnly === true || /^(1|true)$/i.test(process.env['TABPILOT_READ_ONLY'] ?? '');
    this.autoStart = options.autoStart ?? true;
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    this.defaultToolTimeoutMs = options.defaultToolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    this.spawnDaemon = options.spawnDaemon;
    this.logger = options.logger ?? ((): void => undefined);
    this.stderr =
      options.stderr ?? ((text: string): void => void process.stderr.write(text));
  }

  get sessionId(): string | undefined {
    return this.ack?.sessionId;
  }

  get helloAck(): DaemonHelloAck | undefined {
    return this.ack;
  }

  get connected(): boolean {
    return this.socket !== undefined && !this.socket.destroyed && this.ack !== undefined;
  }

  /** Connect, handshake and cache the session. Idempotent and shareable. */
  async connect(): Promise<DaemonHelloAck> {
    if (this.ack !== undefined && this.socket !== undefined && !this.socket.destroyed) {
      return this.ack;
    }
    if (this.connecting !== undefined) {
      return this.connecting;
    }

    this.connecting = this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  /**
   * `switch_browser` may wait up to five minutes. The socket timeout has to
   * outlive that budget; other tools keep the default.
   */
  private timeoutFor(tool: ToolName, args: Record<string, unknown>): number {
    if (tool === 'handoff') {
      const wait = args['timeoutMs'];
      return (typeof wait === 'number' ? wait : HANDOFF_DEFAULT_TIMEOUT_MS) + 10_000;
    }
    if (tool !== 'switch_browser') {
      return this.defaultToolTimeoutMs;
    }
    const requested = args['timeoutMs'];
    const wait =
      typeof requested === 'number' && Number.isFinite(requested)
        ? Math.min(SWITCH_BROWSER_MAX_TIMEOUT_MS, Math.max(1, Math.trunc(requested)))
        : SWITCH_BROWSER_DEFAULT_TIMEOUT_MS;
    return wait + 5_000;
  }

  /**
   * Invoke one tool. Transport-level failures (timeout, socket closed) come
   * back as a structured `tool_result` with `ok: false`, never as a rejection.
   */
  async callTool(
    tool: ToolName,
    args: Record<string, unknown>,
    timeoutMs?: number,
    options: CallToolOptions = {},
  ): Promise<ToolResultMessage> {
    const id = `call_${randomUUID()}`;
    const timeout = timeoutMs ?? this.timeoutFor(tool, args);

    let ack: DaemonHelloAck;
    try {
      ack = await this.connect();
    } catch (cause) {
      if (cause instanceof DaemonConnectionError) {
        return this.failure(id, cause.code, cause.message, cause.nextStep);
      }
      return this.failure(id, TabPilotErrorCode.INTERNAL_ERROR, messageOf(cause));
    }

    const socket = this.socket;
    if (socket === undefined || socket.destroyed) {
      return this.failure(
        id,
        TabPilotErrorCode.INTERNAL_ERROR,
        'daemon connection is closed — reconnect and retry',
      );
    }

    return new Promise<ToolResultMessage>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(
          this.failure(
            id,
            TabPilotErrorCode.INTERNAL_ERROR,
            'daemon did not answer — check that tabpilotd is running and retry',
          ),
        );
      }, timeout);
      timer.unref();

      this.pending.set(id, { resolve, timer });

      const message: Record<string, unknown> = {
        v: PROTOCOL_VERSION,
        id,
        type: 'tool_call',
        sessionId: ack.sessionId,
        tool,
        args,
        timeoutMs: timeout,
      };
      if (options.expectedBrowserId !== undefined) {
        message['expectedBrowserId'] = options.expectedBrowserId;
      }

      try {
        socket.write(encodeNdjson(message));
      } catch (cause) {
        this.settle(id, {
          type: 'tool_result',
          id,
          ok: false,
          error: createToolError(
            TabPilotErrorCode.INTERNAL_ERROR,
            `cannot send tool call — ${messageOf(cause)}`,
          ),
        });
      }
    });
  }

  /** Close the socket, fail in-flight calls and forget the session. */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.shutdownWaiter?.settle('timeout');
    this.rejectHello(new Error('client closed before the daemon answered'));
    const pendingIds = Array.from(this.pending.keys());
    for (const id of pendingIds) {
      this.settle(id, {
        type: 'tool_result',
        id,
        ok: false,
        error: createToolError(
          TabPilotErrorCode.INTERNAL_ERROR,
          'client closed before the tool answered',
        ),
      });
    }
    const socket = this.socket;
    this.socket = undefined;
    this.ack = undefined;
    if (socket !== undefined) {
      socket.removeAllListeners();
      socket.destroy();
    }
    this.decoder = new NdjsonDecoder();
  }

  private daemonOptions(): EnsureDaemonOptions {
    return {
      socketPath: this.socketPath,
      autoStart: this.autoStart,
      timeoutMs: this.startTimeoutMs,
      ...(this.spawnDaemon === undefined ? {} : { spawnDaemon: this.spawnDaemon }),
      logger: this.logger,
    };
  }

  private async open(): Promise<DaemonHelloAck> {
    let spawned = false;
    const ready = await ensureDaemonRunning({
      ...this.daemonOptions(),
      onSpawn: () => {
        spawned = true;
      },
    });
    if (!ready) {
      throw daemonSocketError(this.socketPath, 'ENOENT', `connect ENOENT ${this.socketPath}`);
    }

    const ack = await this.connectAndHandshake();
    if (isCurrentDaemonVersion(ack.daemonVersion)) {
      return ack;
    }

    const canRestart = spawned && this.autoStart && !daemonRestartAttempted;
    if (!canRestart) {
      this.close();
      throw StaleDaemonError.mismatch(ack.daemonVersion, ack.startedAt);
    }

    daemonRestartAttempted = true;
    this.logger(
      `tabpilot: daemon version ${daemonVersionLabel(ack.daemonVersion)} does not match cli ${CLI_VERSION}; restarting once`,
    );
    try {
      const stopped = await this.shutdownCurrentDaemon();
      this.close();
      if (!stopped) {
        throw new Error('the daemon did not shut down');
      }
      const replaced = await ensureDaemonRunning(this.daemonOptions());
      if (!replaced) {
        throw new Error('the replacement daemon did not start');
      }
      const next = await this.connectAndHandshake();
      if (!isCurrentDaemonVersion(next.daemonVersion)) {
        this.close();
        throw StaleDaemonError.restartFailed(
          next.daemonVersion,
          'the new daemon is still a different version',
          next.startedAt,
        );
      }
      return next;
    } catch (cause) {
      this.close();
      if (cause instanceof StaleDaemonError) {
        throw cause;
      }
      throw StaleDaemonError.restartFailed(ack.daemonVersion, messageOf(cause), ack.startedAt);
    }
  }

  private async connectAndHandshake(): Promise<DaemonHelloAck> {
    this.closed = false;

    const socket = net.connect(this.socketPath);
    this.socket = socket;
    this.decoder = new NdjsonDecoder();

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        socket.destroy();
        reject(new Error(`timed out connecting to ${this.socketPath}`));
      }, this.startTimeoutMs);

      const cleanup = (): void => {
        clearTimeout(timer);
        socket.off('connect', onConnect);
        socket.off('error', onError);
      };
      const onConnect = (): void => {
        cleanup();
        resolve();
      };
      const onError = (cause: Error): void => {
        cleanup();
        reject(daemonSocketError(this.socketPath, errnoOf(cause), messageOf(cause)));
      };

      socket.once('connect', onConnect);
      socket.once('error', onError);
    });

    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => {
      this.handleChunk(chunk);
    });
    socket.on('error', (cause: Error) => {
      this.logger(`tabpilot client: socket error: ${cause.message}`);
    });
    socket.on('close', () => {
      if (this.socket === socket) {
        this.socket = undefined;
      }
      this.shutdownWaiter?.settle('timeout');
      this.rejectHello(new Error('daemon closed the connection during the handshake'));
      const closedIds = Array.from(this.pending.keys());
      for (const id of closedIds) {
        this.settle(id, {
          type: 'tool_result',
          id,
          ok: false,
          error: createToolError(
            TabPilotErrorCode.INTERNAL_ERROR,
            'daemon disconnected — restart tabpilotd and retry',
          ),
        });
      }
    });

    return this.handshake(socket);
  }

  /** Ask the connected broker to exit, then wait until its socket is free. */
  private async shutdownCurrentDaemon(): Promise<boolean> {
    const socket = this.socket;
    if (socket === undefined || socket.destroyed) {
      return waitUntilDaemonDown(this.socketPath, Math.min(300, this.startTimeoutMs));
    }

    const id = `shutdown_${randomUUID()}`;
    const outcome = await new Promise<ShutdownOutcome>((resolve) => {
      const timer = setTimeout(() => {
        if (this.shutdownWaiter?.id === id) {
          this.shutdownWaiter = undefined;
        }
        resolve('timeout');
      }, this.startTimeoutMs);

      this.shutdownWaiter = {
        id,
        settle: (value) => {
          if (this.shutdownWaiter?.id !== id) {
            return;
          }
          this.shutdownWaiter = undefined;
          clearTimeout(timer);
          resolve(value);
        },
      };

      try {
        socket.write(
          encodeNdjson({
            v: PROTOCOL_VERSION,
            id,
            type: 'shutdown',
          }),
        );
      } catch {
        if (this.shutdownWaiter?.id === id) {
          this.shutdownWaiter = undefined;
        }
        clearTimeout(timer);
        resolve('timeout');
      }
    });

    if (outcome === 'refused') {
      return false;
    }
    const waitMs = outcome === 'ack' ? this.startTimeoutMs : Math.min(300, this.startTimeoutMs);
    return waitUntilDaemonDown(this.socketPath, waitMs);
  }

  private handshake(socket: net.Socket): Promise<DaemonHelloAck> {
    const id = `hello_${randomUUID()}`;
    const hello: Record<string, unknown> = {
      v: PROTOCOL_VERSION,
      id,
      type: 'hello',
      role: 'client',
      protocolVersion: PROTOCOL_VERSION,
      agentName: this.agentName,
      pid: process.pid,
    };
    if (this.sessionName !== undefined && this.sessionName !== '') {
      hello['sessionName'] = this.sessionName;
    }
    if (this.readOnly) {
      hello['readOnly'] = true;
    }
    if (this.replay) {
      hello['replay'] = true;
    }
    if (this.via !== undefined) {
      hello['via'] = this.via;
    }

    return new Promise<DaemonHelloAck>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.helloWaiter = undefined;
        reject(new Error('daemon did not answer hello — check tabpilotd and retry'));
      }, this.startTimeoutMs);
      timer.unref();

      this.helloWaiter = { id, resolve, reject, timer };
      try {
        socket.write(encodeNdjson(hello));
      } catch (cause) {
        clearTimeout(timer);
        this.helloWaiter = undefined;
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });
  }

  private handleChunk(chunk: Buffer): void {
    let messages: unknown[];
    try {
      messages = this.decoder.push(chunk);
    } catch (cause) {
      this.logger(`tabpilot client: bad NDJSON from the daemon: ${messageOf(cause)}`);
      this.socket?.destroy();
      return;
    }

    for (const message of messages) {
      this.handleMessage(message);
    }
  }

  private handleMessage(message: unknown): void {
    if (!isRecord(message)) {
      return;
    }

    const type = message['type'];
    if (type === 'hello_ack') {
      this.handleHelloAck(message);
      return;
    }
    if (type === 'shutdown_ack') {
      this.shutdownWaiter?.settle('ack');
      return;
    }
    if (type === 'event' && message['event'] === 'browser_wait') {
      const payload = message['payload'];
      const text =
        isRecord(payload) && typeof payload['message'] === 'string' ? payload['message'] : undefined;
      if (text !== undefined && text !== '') {
        this.stderr(text.endsWith('\n') ? text : `${text}\n`);
      }
      return;
    }
    if (type === 'tool_result') {
      const id = message['id'];
      if (typeof id === 'string' && this.shutdownWaiter?.id === id) {
        this.shutdownWaiter.settle('refused');
        return;
      }
      if (typeof id === 'string') {
        this.settle(id, this.toToolResult(id, message));
      }
      return;
    }
    if (type === 'ping') {
      const id = message['id'];
      if (typeof id === 'string' && this.socket !== undefined) {
        this.socket.write(
          encodeNdjson({
            v: PROTOCOL_VERSION,
            id,
            type: 'pong',
            ts: Date.now(),
          }),
        );
      }
    }
  }

  private handleHelloAck(message: Record<string, unknown>): void {
    const sessionId = message['sessionId'];
    if (typeof sessionId !== 'string' || sessionId === '') {
      this.rejectHello(new Error('daemon hello_ack did not include a session id'));
      return;
    }

    const ack: DaemonHelloAck = {
      sessionId,
      killSwitchActive: message['killSwitchActive'] === true,
      protocolVersion:
        typeof message['protocolVersion'] === 'number'
          ? message['protocolVersion']
          : PROTOCOL_VERSION,
    };
    if (typeof message['tabGroupLabel'] === 'string') {
      ack.tabGroupLabel = message['tabGroupLabel'];
    }
    if (typeof message['tabGroupColor'] === 'string') {
      ack.tabGroupColor = message['tabGroupColor'];
    }
    if (typeof message['browserId'] === 'string') {
      ack.browserId = message['browserId'];
    }
    if (typeof message['daemonVersion'] === 'string' && message['daemonVersion'] !== '') {
      ack.daemonVersion = message['daemonVersion'];
    }
    if (typeof message['startedAt'] === 'number' && Number.isFinite(message['startedAt'])) {
      ack.startedAt = message['startedAt'];
    }

    this.ack = ack;
    const waiter = this.helloWaiter;
    if (waiter !== undefined && waiter.id === message['id']) {
      this.helloWaiter = undefined;
      clearTimeout(waiter.timer);
      waiter.resolve(ack);
    }
  }

  private toToolResult(id: string, message: Record<string, unknown>): ToolResultMessage {
    const result: ToolResultMessage = {
      type: 'tool_result',
      id,
      ok: message['ok'] === true,
    };
    if (message['result'] !== undefined) {
      result.result = message['result'];
    }
    if (message['ok'] !== true) {
      result.error = this.toError(message['error']);
    }
    if (isRecord(message['_meta'])) {
      result['_meta'] = message['_meta'];
    }
    return result;
  }

  private toError(value: unknown): TabPilotError {
    if (!isRecord(value)) {
      return createToolError(
        TabPilotErrorCode.INTERNAL_ERROR,
        'the daemon returned an error without details — retry the call',
      );
    }

    const rawCode = value['code'];
    const code =
      typeof rawCode === 'string' &&
      (Object.values(TabPilotErrorCode) as string[]).includes(rawCode)
        ? (rawCode as TabPilotErrorCode)
        : TabPilotErrorCode.INTERNAL_ERROR;
    const message =
      typeof value['message'] === 'string' && value['message'] !== ''
        ? value['message']
        : 'the daemon reported a failure — retry the call';

    const error = createToolError(
      code,
      code === TabPilotErrorCode.INTERNAL_ERROR && typeof rawCode === 'string'
        ? `${rawCode}: ${message}`
        : message,
    );
    if (typeof value['nextStep'] === 'string') {
      error.nextStep = value['nextStep'];
    }
    if (value['details'] !== undefined) {
      error.details = value['details'];
    }
    return error;
  }

  private settle(id: string, message: ToolResultMessage): void {
    const pending = this.pending.get(id);
    if (pending === undefined) {
      return;
    }
    this.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(message);
  }

  private failure(
    id: string,
    code: TabPilotErrorCode,
    message: string,
    nextStep?: string,
  ): ToolResultMessage {
    return {
      type: 'tool_result',
      id,
      ok: false,
      error: createToolError(code, message, nextStep),
    };
  }

  private rejectHello(error: Error): void {
    const waiter = this.helloWaiter;
    if (waiter === undefined) {
      return;
    }
    this.helloWaiter = undefined;
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }
}
