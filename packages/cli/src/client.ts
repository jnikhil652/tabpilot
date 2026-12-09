/**
 * `DaemonClient` — the client half of the Unix-socket protocol.
 *
 * An MCP server or a CLI invocation talks NDJSON to `tabpilotd`: it sends a
 * `hello` with `role: 'client'`, keeps the assigned session id, then correlates
 * every `tool_call` with its `tool_result` by request id.
 *
 * If the socket is missing (or refuses the connection) the client can spawn a
 * detached `tabpilot daemon` and wait up to three seconds for it to accept
 * connections. Tests disable that with `autoStart: false`.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createToolError,
  encodeNdjson,
  NdjsonDecoder,
  PROTOCOL_VERSION,
  type TabPilotError,
  TabPilotErrorCode,
  type ToolName,
  type ToolResultMessage,
} from '@tabpilot/protocol';

import { getSocketPath } from './paths.js';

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
  const child = spawn(options.nodePath, [options.cliEntry, 'daemon'], {
    detached: true,
    stdio: 'ignore',
    env: daemonEnvironment(options.socketPath),
  });
  child.unref();
}

/** Probe whether something accepts connections on `socketPath`. */
export async function isSocketReachable(
  socketPath: string,
  timeoutMs = 500,
): Promise<boolean> {
  if (!fs.existsSync(socketPath)) {
    return false;
  }
  return new Promise<boolean>((resolve) => {
    const socket = net.connect(socketPath);
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.once('connect', () => {
      finish(true);
    });
    socket.once('error', () => {
      finish(false);
    });
    socket.setTimeout(timeoutMs, () => {
      finish(false);
    });
  });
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
}

/**
 * Make sure a daemon is listening. Returns true when a connection succeeds,
 * false when auto-start is disabled or the daemon never came up.
 */
export async function ensureDaemonRunning(options: EnsureDaemonOptions = {}): Promise<boolean> {
  const socketPath = options.socketPath ?? getSocketPath();
  const log = options.logger ?? ((): void => undefined);

  if (await isSocketReachable(socketPath)) {
    return true;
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

  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_START_TIMEOUT_MS);
  const poll = async (): Promise<boolean> => {
    if (await isSocketReachable(socketPath)) {
      return true;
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

export class DaemonClient {
  readonly socketPath: string;
  readonly agentName: string;
  readonly sessionName?: string;

  private readonly autoStart: boolean;
  private readonly startTimeoutMs: number;
  private readonly defaultToolTimeoutMs: number;
  private readonly spawnDaemon?: DaemonSpawner;
  private readonly logger: (message: string) => void;

  private socket?: net.Socket;
  private decoder = new NdjsonDecoder();
  private readonly pending = new Map<string, PendingCall>();
  private helloWaiter?: HelloWaiter;
  private ack?: DaemonHelloAck;
  private connecting?: Promise<DaemonHelloAck>;
  private closed = false;

  constructor(options: DaemonClientOptions = {}) {
    this.socketPath = options.socketPath ?? getSocketPath();
    this.agentName = options.agentName ?? 'tabpilot-cli';
    this.sessionName = options.sessionName;
    this.autoStart = options.autoStart ?? true;
    this.startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
    this.defaultToolTimeoutMs = options.defaultToolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    this.spawnDaemon = options.spawnDaemon;
    this.logger = options.logger ?? ((): void => undefined);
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
    const timeout = timeoutMs ?? this.defaultToolTimeoutMs;

    let ack: DaemonHelloAck;
    try {
      ack = await this.connect();
    } catch (cause) {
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

  private async open(): Promise<DaemonHelloAck> {
    this.closed = false;

    const ready = await ensureDaemonRunning({
      socketPath: this.socketPath,
      autoStart: this.autoStart,
      timeoutMs: this.startTimeoutMs,
      ...(this.spawnDaemon === undefined ? {} : { spawnDaemon: this.spawnDaemon }),
      logger: this.logger,
    });
    if (!ready) {
      throw new Error(
        `no daemon listening on ${this.socketPath} — start it with "tabpilot daemon" and retry`,
      );
    }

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
        reject(cause);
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
    if (type === 'tool_result') {
      const id = message['id'];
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

  private failure(id: string, code: TabPilotErrorCode, message: string): ToolResultMessage {
    return {
      type: 'tool_result',
      id,
      ok: false,
      error: createToolError(code, message),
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
