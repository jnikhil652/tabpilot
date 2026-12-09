/**
 * `tabpilot host` — the bridge Chrome spawns through native messaging.
 *
 * Chrome talks 4-byte-length-prefixed JSON on stdio; the daemon talks NDJSON on a
 * Unix socket. This relay decodes one framing and re-encodes the other, both
 * ways. It registers as `role: 'host'` on connect (using the browser details the
 * extension reported when it has them), reconnects with backoff if the daemon
 * restarts, and exits cleanly when stdin closes because Chrome went away.
 */

import net from 'node:net';
import { randomUUID } from 'node:crypto';

import {
  encodeNativeMessage,
  encodeNdjson,
  NativeMessageDecoder,
  NdjsonDecoder,
  PROTOCOL_VERSION,
} from '@tabpilot/protocol';

import { getSocketPath } from './paths.js';

export interface HostRegistration {
  browser: string;
  profile: string;
  extVersion: string;
  browserVersion?: string;
  browserId?: string;
  browserAlias?: string;
}

export interface HostBridgeOptions {
  /** Defaults to `TABPILOT_BROWSER`, then `chrome`. */
  browser?: string;
  /** Defaults to `Default`. */
  profile?: string;
  /** Defaults to `0.0.0`. */
  extVersion?: string;
  browserVersion?: string;
  /** Stable extension identity, when a caller already knows it. */
  browserId?: string;
  /** Optional profile alias, when a caller already knows it. */
  browserAlias?: string;
  hostVersion?: string;
  /**
   * Production native hosts wait for the extension's own `hello` before the
   * first daemon registration, so a placeholder identity can never evict a
   * real profile during startup. Injected test fixtures keep the immediate
   * registration behaviour by default.
   */
  awaitExtensionIdentity?: boolean;
  /** First reconnect delay. Default 100 ms. */
  reconnectDelayMs?: number;
  /** Reconnect delay cap. Default 2 s. */
  maxReconnectDelayMs?: number;
  /** Diagnostics sink. Defaults to stderr, which Chrome shows in its log. */
  logger?: (message: string) => void;
}

export interface HostBridge {
  /** True while the daemon socket is open. */
  readonly connected: boolean;
  /** Stop relaying, close the socket and stop listening to stdin. */
  close(): void;
}

const MAX_QUEUED_MESSAGES = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asBytes(chunk: unknown): Uint8Array | undefined {
  if (typeof chunk === 'string') {
    return new TextEncoder().encode(chunk);
  }
  if (chunk instanceof Uint8Array) {
    return chunk;
  }
  return undefined;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * Wire an extension-native stream pair to the daemon socket. Exposed separately
 * from `runNativeHost` so tests can drive the real framing without spawning a
 * subprocess.
 */
export function createHostBridge(
  stdin: NodeJS.ReadableStream,
  stdout: NodeJS.WritableStream,
  socketPath: string,
  options: HostBridgeOptions = {},
): HostBridge {
  const log =
    options.logger ?? ((message: string): void => void process.stderr.write(`${message}\n`));

  let registration: HostRegistration = {
    browser: options.browser ?? process.env.TABPILOT_BROWSER ?? 'chrome',
    profile: options.profile ?? 'Default',
    extVersion: options.extVersion ?? '0.0.0',
    browserVersion: options.browserVersion,
    ...(options.browserId === undefined ? {} : { browserId: options.browserId }),
    ...(options.browserAlias === undefined ? {} : { browserAlias: options.browserAlias }),
  };

  let socket: net.Socket | undefined;
  let socketDecoder = new NdjsonDecoder();
  let nativeDecoder = new NativeMessageDecoder();
  let connected = false;
  let closed = false;
  let registered = false;
  let extensionIdentityKnown = false;
  let reconnectAttempt = 0;
  let reconnectTimer: NodeJS.Timeout | undefined;
  const queued: unknown[] = [];

  const sendHello = (target: net.Socket): void => {
    const hello: Record<string, unknown> = {
      v: PROTOCOL_VERSION,
      id: `hello_${randomUUID()}`,
      type: 'hello',
      role: 'host',
      protocolVersion: PROTOCOL_VERSION,
      browser: registration.browser,
      profile: registration.profile,
      extVersion: registration.extVersion,
      hostVersion: options.hostVersion ?? '0.1.0',
      pid: process.pid,
    };
    if (registration.browserVersion !== undefined) {
      hello['browserVersion'] = registration.browserVersion;
    }
    if (registration.browserId !== undefined) {
      hello['browserId'] = registration.browserId;
    }
    if (registration.browserAlias !== undefined) {
      hello['browserAlias'] = registration.browserAlias;
    }
    try {
      target.write(encodeNdjson(hello));
    } catch (cause) {
      log(`tabpilot host: cannot send hello: ${messageOf(cause)}`);
    }
  };

  const writeNative = (message: unknown): void => {
    if (closed) {
      return;
    }
    try {
      stdout.write(encodeNativeMessage(message));
    } catch (cause) {
      log(`tabpilot host: cannot forward message to the extension: ${messageOf(cause)}`);
    }
  };

  const flushQueue = (target: net.Socket): void => {
    while (queued.length > 0) {
      const queuedMessage = queued.shift();
      try {
        target.write(encodeNdjson(queuedMessage));
      } catch (cause) {
        log(`tabpilot host: cannot flush queued message: ${messageOf(cause)}`);
        break;
      }
    }
  };

  const forwardToDaemon = (message: unknown): void => {
    if (socket !== undefined && connected && registered) {
      try {
        socket.write(encodeNdjson(message));
        return;
      } catch (cause) {
        log(`tabpilot host: cannot forward message to the daemon: ${messageOf(cause)}`);
      }
    }
    if (queued.length < MAX_QUEUED_MESSAGES) {
      queued.push(message);
    }
  };

  const registerWithDaemon = (target: net.Socket): void => {
    sendHello(target);
    registered = true;
    flushQueue(target);
  };

  const handleExtensionMessage = (message: unknown): void => {
    if (isRecord(message) && message['type'] === 'hello') {
      // The protocol does not relay the extension's hello verbatim; the host
      // opens its own handshake with the details the extension reported.
      registration = {
        browser:
          typeof message['browser'] === 'string' ? message['browser'] : registration.browser,
        profile:
          typeof message['profile'] === 'string' ? message['profile'] : registration.profile,
        extVersion:
          typeof message['extVersion'] === 'string'
            ? message['extVersion']
            : registration.extVersion,
        browserVersion:
          typeof message['browserVersion'] === 'string'
            ? message['browserVersion']
            : registration.browserVersion,
        browserId:
          typeof message['browserId'] === 'string' ? message['browserId'] : registration.browserId,
        // A later hello without an alias means "clear it", not "keep the old".
        ...(typeof message['browserAlias'] === 'string'
          ? { browserAlias: message['browserAlias'] }
          : {}),
      };
      extensionIdentityKnown = true;
      if (socket !== undefined && connected) {
        registerWithDaemon(socket);
      }
      return;
    }
    forwardToDaemon(message);
  };

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer !== undefined) {
      return;
    }
    reconnectAttempt += 1;
    const base = options.reconnectDelayMs ?? 100;
    const cap = options.maxReconnectDelayMs ?? 2000;
    const delay = Math.min(cap, base * 2 ** (reconnectAttempt - 1));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
    reconnectTimer.unref();
  };

  function connect(): void {
    if (closed || socket !== undefined) {
      return;
    }

    const target = net.connect(socketPath);
    socket = target;
    socketDecoder = new NdjsonDecoder();

    target.on('connect', () => {
      if (closed) {
        target.destroy();
        return;
      }
      connected = true;
      reconnectAttempt = 0;
      registered = false;
      // In production, never announce a placeholder browser. Wait for the
      // extension's identity hello; on reconnect the known identity is enough.
      if (!options.awaitExtensionIdentity || extensionIdentityKnown) {
        registerWithDaemon(target);
      }
    });

    target.on('data', (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = socketDecoder.push(chunk);
      } catch (cause) {
        log(`tabpilot host: bad NDJSON from the daemon: ${messageOf(cause)}`);
        target.destroy();
        return;
      }
      for (const message of messages) {
        writeNative(message);
      }
    });

    target.on('error', (cause: Error) => {
      log(`tabpilot host: daemon socket error: ${cause.message}`);
    });

    target.on('close', () => {
      connected = false;
      registered = false;
      if (socket === target) {
        socket = undefined;
      }
      if (!closed) {
        scheduleReconnect();
      }
    });
  }

  const onStdinData = (chunk: unknown): void => {
    const bytes = asBytes(chunk);
    if (bytes === undefined) {
      return;
    }
    let messages: unknown[];
    try {
      messages = nativeDecoder.push(bytes);
    } catch (cause) {
      // Chrome's framing is broken; dropping is safer than writing garbage.
      log(`tabpilot host: bad native message: ${messageOf(cause)}`);
      return;
    }
    for (const message of messages) {
      handleExtensionMessage(message);
    }
  };

  const close = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    stdin.removeListener('data', onStdinData);
    stdin.removeListener('end', onStdinEnd);
    stdin.removeListener('close', onStdinEnd);
    const target = socket;
    socket = undefined;
    connected = false;
    registered = false;
    if (target !== undefined) {
      target.destroy();
    }
    nativeDecoder = new NativeMessageDecoder();
    queued.length = 0;
  };

  function onStdinEnd(): void {
    close();
  }

  stdin.on('data', onStdinData);
  stdin.on('end', onStdinEnd);
  stdin.on('close', onStdinEnd);

  connect();

  return {
    get connected(): boolean {
      return connected;
    },
    close,
  };
}

export interface RunNativeHostOptions extends HostBridgeOptions {
  /** Defaults to `getSocketPath()`. */
  socketPath?: string;
  /** Defaults to `process.stdin`. */
  stdin?: NodeJS.ReadableStream;
  /** Defaults to `process.stdout`. */
  stdout?: NodeJS.WritableStream;
}

/**
 * Run the native host until Chrome closes stdin, then shut down and return so the
 * process exits with code 0.
 */
export async function runNativeHost(options: RunNativeHostOptions = {}): Promise<void> {
  const stdin: NodeJS.ReadableStream = options.stdin ?? process.stdin;
  const stdout: NodeJS.WritableStream = options.stdout ?? process.stdout;
  const socketPath = options.socketPath ?? getSocketPath();

  const bridge = createHostBridge(stdin, stdout, socketPath, {
    ...options,
    awaitExtensionIdentity: true,
  });
  await new Promise<void>((resolve) => {
    const done = (): void => {
      stdin.removeListener('end', done);
      stdin.removeListener('close', done);
      resolve();
    };
    stdin.once('end', done);
    stdin.once('close', done);
  });

  bridge.close();
}
