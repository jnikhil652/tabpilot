/**
 * Extension side of Chrome native messaging (`com.tabpilot.host`).
 *
 * MV3 can stop an idle service worker at any time, which closes the native
 * port. The client therefore:
 *
 * - reconnects with exponential backoff `1s → 2s → 5s → 10s` (capped),
 * - queues messages while disconnected,
 * - keeps a `chrome.alarms` alarm every 0.4 minutes plus `ping` frames, so the
 *   worker wakes and the port stays warm while an agent session is active,
 * - answers `ping` with `pong` and routes `tool_call` / `event` frames to the
 *   handlers registered by the entrypoint.
 *
 * See `docs/PROTOCOL.md` §2.1 and §4.8.
 */

import {
  PROTOCOL_VERSION,
  versionMismatchHint,
  type EventMessage,
  type ToolCallMessage,
  type ToolResultMessage,
} from '@tabpilot/protocol';

export const NATIVE_HOST_NAME = 'com.tabpilot.host';
export const KEEPALIVE_ALARM = 'tabpilot-native-keepalive';
export const KEEPALIVE_INTERVAL_MINUTES = 0.4;
export const DEFAULT_RECONNECT_DELAYS_MS: readonly number[] = [1000, 2000, 5000, 10_000];
export const MAX_QUEUED_MESSAGES = 100;

export interface NativePortStatus {
  connected: boolean;
  reconnectAttempt: number;
  queued: number;
  lastError?: string;
  /** Set when this extension and the local daemon are different versions. */
  versionWarning?: string;
}

export interface NativeRegistrationIdentity {
  /** Immutable, persisted `br_profile_<uuid>` for this extension profile. */
  browserId: string;
  /** Optional display alias; omit to clear it. */
  browserAlias?: string;
}

export interface NativePortOptions {
  hostName?: string;
  browser?: string;
  profile?: string;
  extVersion?: string;
  browserVersion?: string;
  /** Stable profile identity, when the caller already loaded it. */
  browserId?: string;
  /** Optional display alias, when the caller already loaded it. */
  browserAlias?: string;
  /** Injected `chrome` namespace. Resolved from the global when omitted. */
  chromeApi?: unknown;
  /** Backoff schedule. Default `[1000, 2000, 5000, 10000]`. */
  reconnectDelaysMs?: readonly number[];
  /** Default `Date.now`. */
  now?: () => number;
  /** Diagnostics sink. */
  logger?: (message: string) => void;
}

export type ToolCallHandler = (call: ToolCallMessage) => void | Promise<void>;
export type EventHandler = (event: EventMessage) => void | Promise<void>;

// ---------------------------------------------------------------------------
// Minimal Chrome surface
// ---------------------------------------------------------------------------

interface PortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: (port: PortLike) => void): void };
}

interface AlarmsApi {
  create(name: string, info: { periodInMinutes?: number; when?: number }): void;
  clear(name: string): Promise<boolean> | void;
  onAlarm: { addListener(listener: (alarm: { name: string }) => void): void };
}

interface RuntimeLike {
  connectNative?(name: string): PortLike;
  lastError?: { message?: string };
  getManifest?(): { version?: string };
}

interface ChromeLike {
  runtime?: RuntimeLike;
  alarms?: AlarmsApi;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

let fallbackId = 0;

function newMessageId(): string {
  const cryptoApi = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (cryptoApi?.randomUUID !== undefined) {
    return cryptoApi.randomUUID();
  }
  fallbackId += 1;
  return `msg_${Date.now().toString(36)}_${fallbackId}`;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class NativePortClient {
  readonly #chrome: ChromeLike;
  readonly #hostName: string;
  readonly #registration: {
    browser: string;
    profile: string;
    extVersion: string;
    browserVersion?: string;
    browserId?: string;
    browserAlias?: string;
  };
  readonly #reconnectDelays: readonly number[];
  readonly #now: () => number;
  readonly #logger: (message: string) => void;
  readonly #queue: unknown[] = [];

  #port?: PortLike;
  #reconnectAttempt = 0;
  #reconnectTimer?: ReturnType<typeof setTimeout>;
  #lastError?: string;
  #daemonVersion?: string;
  #toolCallHandler?: ToolCallHandler;
  #eventHandler?: EventHandler;
  #keepaliveStarted = false;

  constructor(options: NativePortOptions = {}) {
    this.#chrome =
      (options.chromeApi as ChromeLike | undefined) ??
      (globalThis as { chrome?: ChromeLike }).chrome ??
      {};
    this.#hostName = options.hostName ?? NATIVE_HOST_NAME;
    const manifestVersion = this.#chrome.runtime?.getManifest?.().version;
    this.#registration = {
      browser: options.browser ?? 'chrome',
      profile: options.profile ?? 'Default',
      extVersion: options.extVersion ?? manifestVersion ?? '0.2.1',
      ...(options.browserVersion === undefined ? {} : { browserVersion: options.browserVersion }),
      ...(options.browserId === undefined ? {} : { browserId: options.browserId }),
      ...(options.browserAlias === undefined ? {} : { browserAlias: options.browserAlias }),
    };
    const delays =
      options.reconnectDelaysMs === undefined || options.reconnectDelaysMs.length === 0
        ? DEFAULT_RECONNECT_DELAYS_MS
        : options.reconnectDelaysMs;
    this.#reconnectDelays = delays;
    this.#now = options.now ?? Date.now;
    this.#logger =
      options.logger ?? ((message: string): void => void console.warn(`[tabpilot] ${message}`));
  }

  get connected(): boolean {
    return this.#port !== undefined;
  }

  get status(): NativePortStatus {
    const versionWarning =
      this.connected && this.#daemonVersion !== undefined
        ? versionMismatchHint(this.#registration.extVersion, this.#daemonVersion)
        : undefined;
    return {
      ...(versionWarning === undefined ? {} : { versionWarning }),
      connected: this.connected,
      reconnectAttempt: this.#reconnectAttempt,
      queued: this.#queue.length,
      ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
    };
  }

  /** The identity sent in `hello`, once the caller has loaded it. */
  get identity(): NativeRegistrationIdentity | undefined {
    if (this.#registration.browserId === undefined) {
      return undefined;
    }
    return {
      browserId: this.#registration.browserId,
      ...(this.#registration.browserAlias === undefined
        ? {}
        : { browserAlias: this.#registration.browserAlias }),
    };
  }

  /**
   * Update the registration identity and re-send `hello` on the current
   * connection. A later `hello` without `browserAlias` means "clear it" (see
   * the host bridge), so renaming and clearing never need a reconnect.
   */
  updateIdentity(identity: NativeRegistrationIdentity): void {
    const aliasChanged = this.#registration.browserAlias !== identity.browserAlias;
    const idChanged = this.#registration.browserId !== identity.browserId;
    this.#registration.browserId = identity.browserId;
    if (identity.browserAlias === undefined) {
      delete this.#registration.browserAlias;
    } else {
      this.#registration.browserAlias = identity.browserAlias;
    }
    if ((aliasChanged || idChanged) && this.#port !== undefined) {
      this.#sendHello();
    }
  }

  onToolCall(handler: ToolCallHandler): void {
    this.#toolCallHandler = handler;
  }

  onEvent(handler: EventHandler): void {
    this.#eventHandler = handler;
  }

  /** Open the port (or no-op when already open) and send `hello`. */
  connect(): void {
    if (this.#port !== undefined) {
      return;
    }
    this.#cancelReconnect();

    let port: PortLike;
    try {
      const connectNative = this.#chrome.runtime?.connectNative;
      if (connectNative === undefined) {
        throw new Error('chrome.runtime.connectNative is unavailable');
      }
      port = connectNative.call(this.#chrome.runtime, this.#hostName);
    } catch (cause) {
      this.#lastError = messageOf(cause);
      this.#logger(`cannot open ${this.#hostName}: ${this.#lastError}`);
      this.#scheduleReconnect();
      return;
    }

    this.#port = port;
    this.#reconnectAttempt = 0;

    port.onMessage.addListener((message) => {
      this.#handleMessage(message);
    });
    port.onDisconnect.addListener(() => {
      const runtime = this.#chrome.runtime;
      const lastError = runtime?.lastError?.message;
      if (lastError !== undefined) {
        this.#lastError = lastError;
      }
      this.#port = undefined;
      this.#logger(`native port closed${this.#lastError === undefined ? '' : `: ${this.#lastError}`}`);
      this.#scheduleReconnect();
    });

    this.#sendHello();
    this.#flushQueue();
    this.sendPing();
  }

  /** Close the port and stop reconnecting. */
  disconnect(): void {
    this.#cancelReconnect();
    this.disconnectPort();
    this.stopKeepalive();
  }

  /** Close the current port without touching the reconnect schedule. */
  disconnectPort(): void {
    const port = this.#port;
    this.#port = undefined;
    if (port !== undefined) {
      try {
        port.disconnect();
      } catch {
        // Already gone.
      }
    }
  }

  /**
   * Register the keepalive alarm. Chrome fires it every 0.4 minutes, which
   * wakes the service worker; the ping keeps the native port from going idle.
   */
  startKeepalive(): void {
    if (this.#keepaliveStarted) {
      return;
    }
    const alarms = this.#chrome.alarms;
    if (alarms === undefined) {
      return;
    }
    this.#keepaliveStarted = true;

    try {
      alarms.create(KEEPALIVE_ALARM, {
        periodInMinutes: KEEPALIVE_INTERVAL_MINUTES,
      });
    } catch (cause) {
      this.#logger(`cannot create keepalive alarm: ${messageOf(cause)}`);
    }

    alarms.onAlarm.addListener((alarm) => {
      if (alarm.name !== KEEPALIVE_ALARM) {
        return;
      }
      if (!this.connected) {
        this.connect();
        return;
      }
      this.sendPing();
    });
  }

  stopKeepalive(): void {
    this.#keepaliveStarted = false;
    const alarms = this.#chrome.alarms;
    if (alarms === undefined) {
      return;
    }
    try {
      const cleared = alarms.clear(KEEPALIVE_ALARM);
      if (cleared instanceof Promise) {
        cleared.catch(() => {
          // Nothing to clear.
        });
      }
    } catch {
      // Alarm API unavailable; nothing to do.
    }
  }

  /** Send a `ping` frame so the host answers with `pong`. */
  sendPing(): void {
    this.send({
      v: PROTOCOL_VERSION,
      id: newMessageId(),
      type: 'ping',
      ts: this.#now(),
    });
  }

  sendToolResult(result: ToolResultMessage): void {
    this.send({ v: PROTOCOL_VERSION, ...result });
  }

  sendEvent(event: EventMessage): void {
    this.send({ v: PROTOCOL_VERSION, ...event });
  }

  /** Send any protocol frame, queueing it while the port is reconnecting. */
  send(message: unknown): boolean {
    const port = this.#port;
    if (port === undefined) {
      this.#enqueue(message);
      return false;
    }
    try {
      port.postMessage(message);
      return true;
    } catch (cause) {
      this.#lastError = messageOf(cause);
      this.#logger(`native postMessage failed: ${this.#lastError}`);
      this.#port = undefined;
      this.#enqueue(message);
      this.#scheduleReconnect();
      return false;
    }
  }

  // -- internals ------------------------------------------------------------

  #sendHello(): void {
    const hello: Record<string, unknown> = {
      v: PROTOCOL_VERSION,
      id: newMessageId(),
      type: 'hello',
      role: 'host',
      protocolVersion: PROTOCOL_VERSION,
      browser: this.#registration.browser,
      profile: this.#registration.profile,
      extVersion: this.#registration.extVersion,
    };
    if (this.#registration.browserVersion !== undefined) {
      hello['browserVersion'] = this.#registration.browserVersion;
    }
    if (this.#registration.browserId !== undefined) {
      hello['browserId'] = this.#registration.browserId;
    }
    if (this.#registration.browserAlias !== undefined) {
      hello['browserAlias'] = this.#registration.browserAlias;
    }
    this.send(hello);
  }

  #handleMessage(raw: unknown): void {
    if (!isRecord(raw)) {
      this.#logger('ignoring a non-object native message');
      return;
    }
    const type = raw['type'];
    switch (type) {
      case 'ping': {
        const id = typeof raw['id'] === 'string' ? raw['id'] : newMessageId();
        const ts = typeof raw['ts'] === 'number' ? raw['ts'] : this.#now();
        this.send({ v: PROTOCOL_VERSION, id, type: 'pong', ts });
        return;
      }
      case 'pong':
        return;
      case 'hello_ack': {
        this.#daemonVersion =
          typeof raw['daemonVersion'] === 'string' ? raw['daemonVersion'] : undefined;
        return;
      }
      case 'tool_call': {
        this.#dispatchToolCall(raw);
        return;
      }
      case 'event': {
        this.#dispatchEvent(raw);
        return;
      }
      default:
        this.#logger(`ignoring unknown native message type: ${String(type)}`);
    }
  }

  #dispatchToolCall(raw: Record<string, unknown>): void {
    const handler = this.#toolCallHandler;
    if (handler === undefined) {
      this.#logger('received a tool_call with no handler registered');
      return;
    }
    // The dispatcher validates args and answers INVALID_ARGS, so a loosely
    // shaped call still gets a response instead of vanishing.
    const call = raw as unknown as ToolCallMessage;
    try {
      const result = handler(call);
      if (result instanceof Promise) {
        result.catch((cause: unknown) => {
          this.#logger(`tool_call handler failed: ${messageOf(cause)}`);
        });
      }
    } catch (cause) {
      this.#logger(`tool_call handler failed: ${messageOf(cause)}`);
    }
  }

  #dispatchEvent(raw: Record<string, unknown>): void {
    const handler = this.#eventHandler;
    if (handler === undefined) {
      return;
    }
    const event = raw as unknown as EventMessage;
    try {
      const result = handler(event);
      if (result instanceof Promise) {
        result.catch((cause: unknown) => {
          this.#logger(`event handler failed: ${messageOf(cause)}`);
        });
      }
    } catch (cause) {
      this.#logger(`event handler failed: ${messageOf(cause)}`);
    }
  }

  #enqueue(message: unknown): void {
    if (this.#queue.length >= MAX_QUEUED_MESSAGES) {
      this.#queue.shift();
    }
    this.#queue.push(message);
  }

  #flushQueue(): void {
    while (this.#queue.length > 0) {
      const message = this.#queue.shift();
      if (message === undefined) {
        return;
      }
      if (!this.send(message)) {
        return;
      }
    }
  }

  #scheduleReconnect(): void {
    if (this.#reconnectTimer !== undefined) {
      return;
    }
    const delay =
      this.#reconnectDelays[
        Math.min(this.#reconnectAttempt, this.#reconnectDelays.length - 1)
      ] ?? 10_000;
    this.#reconnectAttempt += 1;

    const timer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      this.connect();
    }, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
    this.#reconnectTimer = timer;
  }

  #cancelReconnect(): void {
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
  }
}
