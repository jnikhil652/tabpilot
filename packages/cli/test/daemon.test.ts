/**
 * End-to-end tests for the daemon, the native-host bridge and the session,
 * payload and audit machinery. Every case uses a temp `TABPILOT_HOME` and a real
 * Unix socket; the "extension" is a mock built on `createHostBridge`, so the
 * 4-byte native framing and the NDJSON daemon framing are both exercised.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  encodeNativeMessage,
  encodeNdjson,
  NativeMessageDecoder,
  NdjsonDecoder,
} from '@tabpilot/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DaemonClient } from '../src/client.js';
import { type DaemonOptions, startDaemon, type TabPilotDaemon } from '../src/daemon.js';
import {
  createHostBridge,
  type HostBridge,
  type HostBridgeOptions,
} from '../src/host.js';
import { getAuditDir, getPidPath, getSocketPath } from '../src/paths.js';

type Wire = Record<string, unknown>;

function isWire(value: unknown): value is Wire {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(
  condition: () => boolean,
  label: string,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const tick = (): Promise<void> => {
    if (condition()) {
      return Promise.resolve();
    }
    if (Date.now() >= deadline) {
      return Promise.reject(new Error(`timed out waiting for ${label}`));
    }
    return delay(10).then(tick);
  };
  return tick();
}

interface Waiter {
  predicate: (message: Wire) => boolean;
  resolve: (message: Wire) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** A tiny message inbox with predicate-based waiting, shared by both mocks. */
class Inbox {
  readonly messages: Wire[] = [];
  private readonly waiters: Waiter[] = [];

  push(message: Wire): void {
    this.messages.push(message);
    for (let index = this.waiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.waiters[index];
      if (waiter !== undefined && waiter.predicate(message)) {
        clearTimeout(waiter.timer);
        this.waiters.splice(index, 1);
        waiter.resolve(message);
      }
    }
  }

  find(predicate: (message: Wire) => boolean): Wire | undefined {
    return this.messages.find(predicate);
  }

  has(predicate: (message: Wire) => boolean): boolean {
    return this.messages.some(predicate);
  }

  next(predicate: (message: Wire) => boolean, timeoutMs = 3000): Promise<Wire> {
    const existing = this.messages.find(predicate);
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }
    return new Promise<Wire>((resolve, reject) => {
      const waiter: Waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index !== -1) {
            this.waiters.splice(index, 1);
          }
          reject(new Error('timed out waiting for a message'));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }
}

/** An MCP/CLI-side client speaking NDJSON to the daemon. */
class TestClient {
  readonly inbox = new Inbox();
  private readonly socket: net.Socket;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    const decoder = new NdjsonDecoder();
    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk)) {
        if (isWire(message)) {
          this.inbox.push(message);
        }
      }
    });
    socket.on('error', () => undefined);
  }

  static async connect(socketPath: string): Promise<TestClient> {
    const socket = net.connect(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => {
        resolve();
      });
      socket.once('error', reject);
    });
    return new TestClient(socket);
  }

  send(message: Wire): void {
    this.socket.write(encodeNdjson(message));
  }

  async hello(agentName: string): Promise<Wire> {
    const id = `hello-${randomUUID()}`;
    this.send({
      v: 1,
      id,
      type: 'hello',
      role: 'client',
      protocolVersion: 1,
      agentName,
    });
    return this.inbox.next((message) => message.type === 'hello_ack' && message.id === id);
  }

  startCall(sessionId: string, tool: string, args: Wire): string {
    const id = `call-${randomUUID()}`;
    this.send({ v: 1, id, type: 'tool_call', sessionId, tool, args });
    return id;
  }

  async result(id: string): Promise<Wire> {
    return this.inbox.next((message) => message.type === 'tool_result' && message.id === id);
  }

  async call(sessionId: string, tool: string, args: Wire): Promise<Wire> {
    return this.result(this.startCall(sessionId, tool, args));
  }

  close(): void {
    this.socket.destroy();
  }
}

/** A mock Chrome extension: native-messaging frames through the real bridge. */
class MockHost {
  readonly inbox = new Inbox();
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  private readonly bridge: HostBridge;

  private constructor(socketPath: string, options: HostBridgeOptions) {
    this.bridge = createHostBridge(this.stdin, this.stdout, socketPath, {
      logger: () => undefined,
      ...options,
    });

    const decoder = new NativeMessageDecoder();
    this.stdout.on('data', (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = decoder.push(chunk);
      } catch {
        return;
      }
      for (const message of messages) {
        if (isWire(message)) {
          this.inbox.push(message);
        }
      }
    });
  }

  static async create(
    socketPath: string,
    options: HostBridgeOptions = {},
  ): Promise<MockHost> {
    const host = new MockHost(socketPath, options);
    await host.inbox.next((message) => message.type === 'hello_ack');
    return host;
  }

  /** Create without waiting for registration (for `awaitExtensionIdentity`). */
  static createDeferred(socketPath: string, options: HostBridgeOptions = {}): MockHost {
    return new MockHost(socketPath, options);
  }

  /** Send the extension's registration hello through the real native framing. */
  sendHello(identity: Wire = {}): string {
    const id = `hello-${randomUUID()}`;
    this.send({
      v: 1,
      id,
      type: 'hello',
      role: 'host',
      protocolVersion: 1,
      browser: 'chrome',
      profile: 'Default',
      extVersion: '0.1.0',
      ...identity,
    });
    return id;
  }

  helloAckCount(): number {
    return this.inbox.messages.filter((message) => message.type === 'hello_ack').length;
  }

  /** Wait for the next hello_ack after `previousCount` (repeated hellos). */
  async awaitNextHelloAck(previousCount: number): Promise<Wire> {
    const deadline = Date.now() + 3000;
    for (;;) {
      const acks = this.inbox.messages.filter((message) => message.type === 'hello_ack');
      if (acks.length > previousCount) {
        return acks[acks.length - 1] as Wire;
      }
      if (Date.now() >= deadline) {
        throw new Error('timed out waiting for a hello_ack');
      }
      await delay(10);
    }
  }

  get connected(): boolean {
    return this.bridge.connected;
  }

  send(message: Wire): void {
    this.stdin.write(Buffer.from(encodeNativeMessage(message)));
  }

  toolCalls(): Wire[] {
    return this.inbox.messages.filter((message) => message.type === 'tool_call');
  }

  hasToolCall(id: string): boolean {
    return this.toolCalls().some((message) => message.id === id);
  }

  respond(call: Wire, result: unknown, meta: Wire = {}): void {
    this.send({
      v: 1,
      id: call.id,
      type: 'tool_result',
      sessionId: call.sessionId,
      ok: true,
      result,
      _meta: meta,
    });
  }

  close(): void {
    this.bridge.close();
    this.stdin.end();
  }
}

let home: string;
let daemons: TabPilotDaemon[];
let clients: TestClient[];
let hosts: MockHost[];

async function startTestDaemon(options: DaemonOptions = {}): Promise<TabPilotDaemon> {
  const daemon = await startDaemon(options);
  daemons.push(daemon);
  return daemon;
}

async function openClient(): Promise<TestClient> {
  const client = await TestClient.connect(getSocketPath());
  clients.push(client);
  return client;
}

async function openHost(options: HostBridgeOptions = {}): Promise<MockHost> {
  const host = await MockHost.create(getSocketPath(), options);
  hosts.push(host);
  return host;
}

/** Open a host that only registers after its extension identity hello arrives. */
function openHostDeferred(options: HostBridgeOptions = {}): MockHost {
  const host = MockHost.createDeferred(getSocketPath(), options);
  hosts.push(host);
  return host;
}

function stableBrowserId(): string {
  return `br_profile_${randomUUID()}`;
}

function browsersOf(message: Wire): Wire[] {
  const browsers = toolResultOf(message)['browsers'];
  return Array.isArray(browsers) ? browsers.filter(isWire) : [];
}

function candidateIdsOf(message: Wire): string[] {
  const error = isWire(message['error']) ? message['error'] : {};
  const details = isWire(error['details']) ? error['details'] : {};
  const candidates = Array.isArray(details['candidates'])
    ? details['candidates'].filter(isWire)
    : Array.isArray(details['available'])
      ? details['available'].filter(isWire)
      : [];
  return candidates
    .map((candidate) => candidate['browserId'])
    .filter((id): id is string => typeof id === 'string');
}

function toolResultOf(message: Wire): Wire {
  return isWire(message['result']) ? message['result'] : {};
}

function errorCodeOf(message: Wire): string | undefined {
  const error = message['error'];
  return isWire(error) && typeof error['code'] === 'string' ? error['code'] : undefined;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-test-'));
  process.env['TABPILOT_HOME'] = home;
  daemons = [];
  clients = [];
  hosts = [];
});

afterEach(async () => {
  for (const host of hosts) {
    host.close();
  }
  for (const client of clients) {
    client.close();
  }
  await Promise.allSettled(daemons.map((daemon) => daemon.stop()));
  fs.rmSync(home, { recursive: true, force: true });
  delete process.env['TABPILOT_HOME'];
});

describe('tabpilotd lifecycle', () => {
  it('listens on a 0600 socket and shuts down cleanly', async () => {
    const daemon = await startTestDaemon();
    const socketPath = getSocketPath();

    expect(daemon.socketPath).toBe(socketPath);
    expect(fs.existsSync(socketPath)).toBe(true);
    expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(getPidPath(), 'utf8').trim()).toBe(String(process.pid));

    await daemon.stop();

    expect(fs.existsSync(socketPath)).toBe(false);
    expect(fs.existsSync(getPidPath())).toBe(false);
  });

  it('replaces a stale socket file from a dead daemon', async () => {
    const socketPath = getSocketPath();
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(socketPath, '');

    const daemon = await startTestDaemon();

    expect(daemon.killSwitchActive).toBe(false);
    const client = await openClient();
    const ack = await client.hello('codex');
    expect(typeof ack['sessionId']).toBe('string');
  });
});

describe('native host bridge', () => {
  it('routes a tool_call from a client to the extension and returns its result', async () => {
    await startTestDaemon();
    const host = await openHost({ browser: 'chrome', profile: 'Default' });
    const client = await openClient();
    const ack = await client.hello('claude-code');
    const sessionId = ack['sessionId'] as string;

    expect(sessionId).toMatch(/^s_[0-9a-f]{8}$/);

    const callId = client.startCall(sessionId, 'navigate', { url: 'https://example.com' });
    const forwarded = await host.inbox.next(
      (message) => message.type === 'tool_call' && message.id === callId,
    );

    expect(forwarded['tool']).toBe('navigate');
    expect(forwarded['sessionId']).toBe(sessionId);
    expect(forwarded['args']).toEqual({ url: 'https://example.com' });

    host.respond(
      forwarded,
      { tabId: 7, url: 'https://example.com/', title: 'Example' },
      { untrusted: false },
    );

    const result = await client.result(callId);
    expect(result['ok']).toBe(true);
    expect(toolResultOf(result)['tabId']).toBe(7);
    expect(result['sessionId']).toBe(sessionId);
  });
});

describe('browser registry', () => {
  it('lists two browsers and routes calls to the selected one', async () => {
    await startTestDaemon();
    const chrome = await openHost({ browser: 'chrome', profile: 'Default' });
    const brave = await openHost({ browser: 'brave', profile: 'Work' });
    const client = await openClient();
    const ack = await client.hello('cursor');
    const sessionId = ack['sessionId'] as string;

    const listed = toolResultOf(await client.call(sessionId, 'list_browsers', {}));
    const browsers = listed['browsers'] as Wire[];
    expect(browsers).toHaveLength(2);
    expect(browsers.map((browser) => browser['browserId'])).toEqual([
      'br_chrome_default',
      'br_brave_work',
    ]);

    const focused = browsers.filter((browser) => browser['focused'] === true);
    expect(focused).toHaveLength(1);
    expect(focused[0]?.['browserId']).toBe('br_brave_work');

    const selected = toolResultOf(
      await client.call(sessionId, 'select_browser', { browserId: 'br_chrome_default' }),
    );
    expect(selected['browserId']).toBe('br_chrome_default');

    const callId = client.startCall(sessionId, 'navigate', { url: 'https://example.com' });
    const forwarded = await chrome.inbox.next(
      (message) => message.type === 'tool_call' && message.id === callId,
    );
    expect(forwarded['browserId']).toBe('br_chrome_default');
    expect(brave.hasToolCall(callId)).toBe(false);

    chrome.respond(forwarded, { tabId: 1, url: 'https://example.com/', title: 'Example' });
    expect((await client.result(callId))['ok']).toBe(true);

    const unknown = await client.call(sessionId, 'select_browser', { browserId: 'br_nope' });
    expect(errorCodeOf(unknown)).toBe('INVALID_ARGS');
  });

  it('rejects browser tools with NO_BROWSER_CONNECTED when no host is up', async () => {
    await startTestDaemon();
    const client = await openClient();
    const ack = await client.hello('codex');
    const sessionId = ack['sessionId'] as string;

    const result = await client.call(sessionId, 'navigate', { url: 'https://example.com' });
    expect(result['ok']).toBe(false);
    expect(errorCodeOf(result)).toBe('NO_BROWSER_CONNECTED');
  });
});

describe('browser aliases and stable profile ids', () => {
  it('waits for extension identity and keeps identically-labelled profiles separate', async () => {
    await startTestDaemon();
    const client = await openClient();
    const sessionId = (await client.hello('cursor'))['sessionId'] as string;

    const firstId = stableBrowserId();
    const secondId = stableBrowserId();
    const first = openHostDeferred({
      awaitExtensionIdentity: true,
      browser: 'chrome',
      profile: 'Default',
      extVersion: '0.1.0',
    });
    const second = openHostDeferred({
      awaitExtensionIdentity: true,
      browser: 'chrome',
      profile: 'Default',
      extVersion: '0.1.0',
    });

    // No placeholder chrome/Default registration before extension identity.
    await delay(80);
    expect(browsersOf(await client.call(sessionId, 'list_browsers', {}))).toHaveLength(0);

    const firstAcks = first.helloAckCount();
    const secondAcks = second.helloAckCount();
    first.sendHello({ browserId: firstId, browserAlias: 'Work' });
    second.sendHello({ browserId: secondId, browserAlias: 'Personal' });
    await Promise.all([
      first.awaitNextHelloAck(firstAcks),
      second.awaitNextHelloAck(secondAcks),
    ]);

    const browsers = browsersOf(await client.call(sessionId, 'list_browsers', {}));
    expect(browsers.map((browser) => browser['browserId'])).toEqual([firstId, secondId]);
    expect(browsers.map((browser) => browser['browserAlias'])).toEqual([
      'Work',
      'Personal',
    ]);
    expect(
      browsers.every(
        (browser) => browser['browser'] === 'chrome' && browser['profile'] === 'Default',
      ),
    ).toBe(true);
  });

  it('selects by exact id or case-insensitive alias', async () => {
    await startTestDaemon();
    const firstId = stableBrowserId();
    const secondId = stableBrowserId();
    const first = await openHost({
      browser: 'chrome',
      profile: 'Default',
      browserId: firstId,
      browserAlias: 'Work',
    });
    const second = await openHost({
      browser: 'chrome',
      profile: 'Default',
      browserId: secondId,
      browserAlias: 'Personal',
    });
    const client = await openClient();
    const sessionId = (await client.hello('cursor'))['sessionId'] as string;

    const byAlias = toolResultOf(
      await client.call(sessionId, 'select_browser', { browserId: 'wOrK' }),
    );
    expect(byAlias['browserId']).toBe(firstId);
    expect(byAlias['browserAlias']).toBe('Work');

    const firstCall = client.startCall(sessionId, 'navigate', { url: 'https://example.com' });
    const firstForwarded = await first.inbox.next(
      (message) => message.type === 'tool_call' && message.id === firstCall,
    );
    expect(second.hasToolCall(firstCall)).toBe(false);
    first.respond(firstForwarded, {
      tabId: 1,
      url: 'https://example.com/',
      title: 'Example',
    });
    expect((await client.result(firstCall))['ok']).toBe(true);

    const byId = toolResultOf(
      await client.call(sessionId, 'select_browser', { browserId: secondId }),
    );
    expect(byId['browserId']).toBe(secondId);
    expect(byId['browserAlias']).toBe('Personal');

    const secondCall = client.startCall(sessionId, 'navigate', {
      url: 'https://example.org',
    });
    const secondForwarded = await second.inbox.next(
      (message) => message.type === 'tool_call' && message.id === secondCall,
    );
    expect(first.hasToolCall(secondCall)).toBe(false);
    second.respond(secondForwarded, {
      tabId: 2,
      url: 'https://example.org/',
      title: 'Example',
    });
    expect((await client.result(secondCall))['ok']).toBe(true);
  });

  it('rejects a missing or duplicate alias with actionable candidates', async () => {
    await startTestDaemon();
    const firstId = stableBrowserId();
    const secondId = stableBrowserId();
    await openHost({
      browser: 'chrome',
      profile: 'Default',
      browserId: firstId,
      browserAlias: 'Work',
    });
    await openHost({
      browser: 'chrome',
      profile: 'Default',
      browserId: secondId,
      browserAlias: 'work',
    });
    const client = await openClient();
    const sessionId = (await client.hello('cursor'))['sessionId'] as string;

    const duplicate = await client.call(sessionId, 'select_browser', {
      browserId: 'WORK',
    });
    expect(errorCodeOf(duplicate)).toBe('INVALID_ARGS');
    expect(String((duplicate['error'] as Wire)['nextStep'])).toContain('list_browsers');
    expect(candidateIdsOf(duplicate).sort()).toEqual([firstId, secondId].sort());

    // An exact immutable id still wins even when aliases collide.
    const exact = toolResultOf(
      await client.call(sessionId, 'select_browser', { browserId: firstId }),
    );
    expect(exact['browserId']).toBe(firstId);

    const missing = await client.call(sessionId, 'select_browser', {
      browserAlias: 'Ghost',
    });
    expect(errorCodeOf(missing)).toBe('INVALID_ARGS');
    expect(String((missing['error'] as Wire)['nextStep'])).toContain('list_browsers');
    expect(candidateIdsOf(missing).sort()).toEqual([firstId, secondId].sort());
  });

  it('renames and clears an alias without changing focus or leaving stale entries', async () => {
    await startTestDaemon();
    const firstId = stableBrowserId();
    const secondId = stableBrowserId();
    const first = await openHost({
      browser: 'chrome',
      profile: 'Default',
      browserId: firstId,
      browserAlias: 'Work',
    });
    await openHost({
      browser: 'chrome',
      profile: 'Default',
      browserId: secondId,
      browserAlias: 'Personal',
    });
    const client = await openClient();
    const sessionId = (await client.hello('cursor'))['sessionId'] as string;

    const beforeRename = first.helloAckCount();
    first.sendHello({ browserId: firstId, browserAlias: 'Renamed' });
    await first.awaitNextHelloAck(beforeRename);
    let browsers = browsersOf(await client.call(sessionId, 'list_browsers', {}));
    expect(browsers.find((browser) => browser['browserId'] === firstId)?.['browserAlias']).toBe(
      'Renamed',
    );
    expect(
      browsers.find((browser) => browser['focused'] === true)?.['browserId'],
    ).toBe(secondId);

    // Omitting the alias on a later hello clears it.
    const beforeClear = first.helloAckCount();
    first.sendHello({ browserId: firstId });
    await first.awaitNextHelloAck(beforeClear);
    browsers = browsersOf(await client.call(sessionId, 'list_browsers', {}));
    expect(browsers.find((browser) => browser['browserId'] === firstId)).not.toHaveProperty(
      'browserAlias',
    );
    expect(
      browsers.find((browser) => browser['focused'] === true)?.['browserId'],
    ).toBe(secondId);

    // A changed identity on the same connection must not leave the old entry.
    const changedId = stableBrowserId();
    const beforeChange = first.helloAckCount();
    first.sendHello({ browserId: changedId, browserAlias: 'New' });
    await first.awaitNextHelloAck(beforeChange);
    browsers = browsersOf(await client.call(sessionId, 'list_browsers', {}));
    expect(browsers).toHaveLength(2);
    const ids = browsers.map((browser) => browser['browserId']);
    expect(ids).toContain(changedId);
    expect(ids).toContain(secondId);
    expect(ids).not.toContain(firstId);
  });

  it('fails a disconnected pinned profile instead of falling back, then recovers by id', async () => {
    const daemon = await startTestDaemon();
    const firstId = stableBrowserId();
    const secondId = stableBrowserId();
    const first = await openHost({
      browser: 'chrome',
      profile: 'Default',
      browserId: firstId,
      browserAlias: 'Work',
    });
    const second = await openHost({
      browser: 'chrome',
      profile: 'Default',
      browserId: secondId,
      browserAlias: 'Personal',
    });
    const client = await openClient();
    const sessionId = (await client.hello('cursor'))['sessionId'] as string;

    await client.call(sessionId, 'select_browser', { browserId: 'Work' });
    first.close();
    await waitFor(
      () => daemon.sessions.listBrowsers().length === 1,
      'the disconnected profile to leave the registry',
    );

    const orphaned = await client.call(sessionId, 'navigate', {
      url: 'https://example.com',
    });
    expect(errorCodeOf(orphaned)).toBe('NO_BROWSER_CONNECTED');
    expect(second.toolCalls()).toHaveLength(0);

    // Explicit reselection may move the session to another profile.
    await client.call(sessionId, 'select_browser', { browserId: 'Personal' });
    const reselected = client.startCall(sessionId, 'navigate', {
      url: 'https://example.com',
    });
    const secondForwarded = await second.inbox.next(
      (message) => message.type === 'tool_call' && message.id === reselected,
    );
    second.respond(secondForwarded, {
      tabId: 1,
      url: 'https://example.com/',
      title: 'Example',
    });
    expect((await client.result(reselected))['ok']).toBe(true);

    // The same immutable id reconnecting recovers the original pin.
    const reconnected = openHostDeferred({
      awaitExtensionIdentity: true,
      browser: 'chrome',
      profile: 'Default',
    });
    const beforeReconnect = reconnected.helloAckCount();
    reconnected.sendHello({ browserId: firstId, browserAlias: 'Work' });
    await reconnected.awaitNextHelloAck(beforeReconnect);
    const recovered = await client.call(sessionId, 'select_browser', {
      browserId: 'Work',
    });
    expect(toolResultOf(recovered)['browserId']).toBe(firstId);

    const recoveredCall = client.startCall(sessionId, 'navigate', {
      url: 'https://example.com',
    });
    const recoveredForwarded = await reconnected.inbox.next(
      (message) => message.type === 'tool_call' && message.id === recoveredCall,
    );
    expect(second.hasToolCall(recoveredCall)).toBe(false);
    reconnected.respond(recoveredForwarded, {
      tabId: 1,
      url: 'https://example.com/',
      title: 'Example',
    });
    expect((await client.result(recoveredCall))['ok']).toBe(true);
  });

  it('re-registers the known identity after the daemon restarts', async () => {
    const firstDaemon = await startTestDaemon();
    const browserId = stableBrowserId();
    const host = openHostDeferred({
      awaitExtensionIdentity: true,
      browser: 'chrome',
      profile: 'Default',
    });
    const beforeHello = host.helloAckCount();
    host.sendHello({ browserId, browserAlias: 'Work' });
    await host.awaitNextHelloAck(beforeHello);

    const beforeRestart = host.helloAckCount();
    await firstDaemon.stop();
    await startTestDaemon();
    await host.awaitNextHelloAck(beforeRestart);

    const client = await openClient();
    const sessionId = (await client.hello('cursor'))['sessionId'] as string;
    const browsers = browsersOf(await client.call(sessionId, 'list_browsers', {}));
    expect(browsers).toHaveLength(1);
    expect(browsers[0]?.['browserId']).toBe(browserId);
    expect(browsers[0]?.['browserAlias']).toBe('Work');
  });

  it('guards an explicit selection against a concurrent repin of the same session', async () => {
    await startTestDaemon();
    const firstId = stableBrowserId();
    const secondId = stableBrowserId();
    const first = await openHost({
      browser: 'chrome',
      profile: 'Default',
      browserId: firstId,
      browserAlias: 'Work',
    });
    await openHost({
      browser: 'chrome',
      profile: 'Default',
      browserId: secondId,
      browserAlias: 'Personal',
    });

    const owner = new DaemonClient({
      socketPath: getSocketPath(),
      agentName: 'cursor',
      sessionName: 'shared',
      autoStart: false,
    });
    const concurrent = new DaemonClient({
      socketPath: getSocketPath(),
      agentName: 'cursor',
      sessionName: 'shared',
      autoStart: false,
    });
    try {
      await owner.connect();
      await concurrent.connect();
      await owner.callTool('select_browser', { browserId: firstId });
      await concurrent.callTool('select_browser', { browserId: secondId });

      const guarded = await owner.callTool(
        'tabs_context',
        {},
        undefined,
        { expectedBrowserId: firstId },
      );
      expect(guarded.ok).toBe(false);
      expect(guarded.error?.code).toBe('INVALID_ARGS');
      expect(first.toolCalls().filter((call) => call['tool'] === 'tabs_context')).toHaveLength(
        0,
      );
    } finally {
      owner.close();
      concurrent.close();
    }
  });
});

describe('named session reuse', () => {
  it('reattaches a later CLI connection to the same --session name', async () => {
    const daemon = await startTestDaemon();
    const chrome = await openHost({ browser: 'chrome', profile: 'Default' });
    await openHost({ browser: 'brave', profile: 'Work' });

    const first = new DaemonClient({
      socketPath: getSocketPath(),
      agentName: 'agy',
      sessionName: 'trends',
      autoStart: false,
    });
    const firstAck = await first.connect();
    const sessionId = firstAck.sessionId;

    const selected = await first.callTool('select_browser', { browserId: 'br_chrome_default' });
    expect(selected.ok).toBe(true);

    const createPromise = first.callTool('tabs_create', { url: 'https://example.com' });
    const createCall = await chrome.inbox.next(
      (message) => message.type === 'tool_call' && message.tool === 'tabs_create',
    );
    expect(createCall['sessionId']).toBe(sessionId);
    chrome.respond(createCall, {
      tabId: 42,
      url: 'https://example.com/',
      title: 'Example',
    });
    expect((await createPromise).ok).toBe(true);
    expect(daemon.sessions.getSessionTabs(sessionId)).toEqual([42]);

    first.close();
    await waitFor(
      () => daemon.sessions.getSession(sessionId)?.state === 'collapsed',
      'named session kept after the first CLI exits',
    );
    expect(daemon.sessions.getSession(sessionId)?.browserId).toBe('br_chrome_default');

    const second = new DaemonClient({
      socketPath: getSocketPath(),
      agentName: 'agy',
      sessionName: ' trends ',
      autoStart: false,
    });
    const secondAck = await second.connect();

    expect(secondAck.sessionId).toBe(sessionId);
    expect(secondAck.tabGroupLabel).toBe(firstAck.tabGroupLabel);
    expect(secondAck.tabGroupColor).toBe(firstAck.tabGroupColor);
    expect(secondAck.browserId).toBe('br_chrome_default');

    const resumed = daemon.sessions.getSession(sessionId);
    expect(resumed?.state).toBe('active');
    expect(resumed?.browserId).toBe('br_chrome_default');
    expect(daemon.sessions.getSessionTabs(sessionId)).toEqual([42]);

    const contextPromise = second.callTool('tabs_context', {});
    const contextCall = await chrome.inbox.next(
      (message) => message.type === 'tool_call' && message.tool === 'tabs_context',
    );
    expect(contextCall['sessionId']).toBe(sessionId);
    chrome.respond(contextCall, { tabs: [] });
    expect((await contextPromise).ok).toBe(true);

    second.close();
  });
});

describe('multi-agent sessions and locks', () => {
  it('gives each agent its own session and colour-coded tab group', async () => {
    await startTestDaemon();
    await openHost();
    const first = await openClient();
    const second = await openClient();

    const claudeAck = await first.hello('claude-code');
    const codexAck = await second.hello('codex');

    expect(claudeAck['sessionId']).not.toBe(codexAck['sessionId']);
    expect(claudeAck['tabGroupLabel']).toMatch(/^Claude Code · [0-9a-f]{3}$/);
    expect(codexAck['tabGroupLabel']).toMatch(/^Codex · [0-9a-f]{3}$/);
    expect(claudeAck['tabGroupColor']).toBe('orange');
    expect(codexAck['tabGroupColor']).toBe('green');
  });

  it('serializes calls on one tab and runs different tabs in parallel', async () => {
    await startTestDaemon();
    const host = await openHost();
    const client = await openClient();
    const ack = await client.hello('opencode');
    const sessionId = ack['sessionId'] as string;

    const first = client.startCall(sessionId, 'type', { tabId: 1, text: 'a' });
    const second = client.startCall(sessionId, 'key', { tabId: 1, key: 'Enter' });

    await waitFor(() => host.hasToolCall(first), 'first call on tab 1');
    await delay(80);
    expect(host.hasToolCall(second)).toBe(false);

    const firstCall = host.toolCalls().find((message) => message.id === first);
    expect(firstCall).toBeDefined();
    if (firstCall !== undefined) {
      host.respond(firstCall, { typed: true });
    }
    await client.result(first);

    await waitFor(() => host.hasToolCall(second), 'second call released after the first');
    const secondCall = host.toolCalls().find((message) => message.id === second);
    if (secondCall !== undefined) {
      host.respond(secondCall, { pressed: true });
    }
    await client.result(second);

    const parallelA = client.startCall(sessionId, 'scroll', { tabId: 2, direction: 'down' });
    const parallelB = client.startCall(sessionId, 'scroll', { tabId: 3, direction: 'down' });

    await waitFor(
      () => host.hasToolCall(parallelA) && host.hasToolCall(parallelB),
      'both parallel tabs dispatched',
    );
  });
});

describe('payload offloading', () => {
  it('stores a large result and returns it from fetch_handle', async () => {
    await startTestDaemon();
    const host = await openHost();
    const client = await openClient();
    const ack = await client.hello('claude-code');
    const sessionId = ack['sessionId'] as string;

    const tree = 'x'.repeat(40_000);
    const callId = client.startCall(sessionId, 'read_page', {});
    const forwarded = await host.inbox.next(
      (message) => message.type === 'tool_call' && message.id === callId,
    );
    host.respond(forwarded, { tree, truncated: false }, { untrusted: true });

    const result = await client.result(callId);
    expect(result['ok']).toBe(true);

    const offloaded = toolResultOf(result);
    const handle = offloaded['handle'] as string;
    expect(handle).toMatch(/^tp_[0-9a-f]{8}$/);
    expect(typeof offloaded['summary']).toBe('string');
    expect((result['_meta'] as Wire)['handle']).toBe(handle);
    expect((result['_meta'] as Wire)['untrusted']).toBe(true);

    const fetched = await client.call(sessionId, 'fetch_handle', { handle });
    expect(fetched['ok']).toBe(true);
    expect(toolResultOf(fetched)['tree']).toBe(tree);
    expect((fetched['_meta'] as Wire)['untrusted']).toBe(true);

    const missing = await client.call(sessionId, 'fetch_handle', { handle: 'tp_00000000' });
    expect(errorCodeOf(missing)).toBe('INVALID_ARGS');
  });
});

describe('safety', () => {
  it('rejects a navigate to a blocked bank URL without contacting the browser', async () => {
    await startTestDaemon();
    const host = await openHost();
    const client = await openClient();
    const ack = await client.hello('claude-code');
    const sessionId = ack['sessionId'] as string;

    const result = await client.call(sessionId, 'navigate', {
      url: 'https://www.chase.com/login',
    });

    expect(result['ok']).toBe(false);
    expect(errorCodeOf(result)).toBe('BLOCKED_URL');
    expect(host.toolCalls()).toHaveLength(0);
  });

  it('refuses eval_js that reads cookies', async () => {
    await startTestDaemon();
    const host = await openHost();
    const client = await openClient();
    const ack = await client.hello('codex');
    const sessionId = ack['sessionId'] as string;

    const result = await client.call(sessionId, 'eval_js', {
      expression: 'document.cookie',
    });

    expect(errorCodeOf(result)).toBe('INVALID_ARGS');
    expect(host.toolCalls()).toHaveLength(0);
  });

  it('validates tool args before forwarding', async () => {
    await startTestDaemon();
    const host = await openHost();
    const client = await openClient();
    const ack = await client.hello('codex');
    const sessionId = ack['sessionId'] as string;

    const result = await client.call(sessionId, 'click', {});
    expect(errorCodeOf(result)).toBe('INVALID_ARGS');
    expect(host.toolCalls()).toHaveLength(0);
  });
});

describe('kill switch', () => {
  it('fails in-flight and queued calls until resumed', async () => {
    const daemon = await startTestDaemon();
    const host = await openHost();
    const client = await openClient();
    const ack = await client.hello('claude-code');
    const sessionId = ack['sessionId'] as string;

    const inFlight = client.startCall(sessionId, 'type', { tabId: 9, text: 'hello' });
    await waitFor(() => host.hasToolCall(inFlight), 'in-flight call reaching the host');

    const queued = client.startCall(sessionId, 'key', { tabId: 9, key: 'Enter' });

    daemon.setKillSwitch(true, 'panel');

    const inFlightResult = await client.result(inFlight);
    const queuedResult = await client.result(queued);
    expect(errorCodeOf(inFlightResult)).toBe('KILL_SWITCH_ACTIVE');
    expect(errorCodeOf(queuedResult)).toBe('KILL_SWITCH_ACTIVE');

    const rejected = await client.call(sessionId, 'navigate', { url: 'https://example.com' });
    expect(errorCodeOf(rejected)).toBe('KILL_SWITCH_ACTIVE');

    const event = client.inbox.find(
      (message) => message.type === 'event' && message.event === 'kill_switch',
    );
    expect(event).toBeDefined();
    expect((event?.['payload'] as Wire)?.['active']).toBe(true);

    daemon.setKillSwitch(false, 'resume');
    expect(daemon.killSwitchActive).toBe(false);

    const callId = client.startCall(sessionId, 'navigate', { url: 'https://example.com' });
    const forwarded = await host.inbox.next(
      (message) => message.type === 'tool_call' && message.id === callId,
    );
    host.respond(forwarded, { tabId: 3, url: 'https://example.com/', title: 'Example' });
    expect((await client.result(callId))['ok']).toBe(true);
  });

  it('latches when the extension sends a hotkey kill_switch event', async () => {
    const daemon = await startTestDaemon();
    const host = await openHost();
    const client = await openClient();
    const ack = await client.hello('cursor');
    const sessionId = ack['sessionId'] as string;

    host.send({
      v: 1,
      id: `event-${randomUUID()}`,
      type: 'event',
      event: 'kill_switch',
      payload: { active: true, reason: 'hotkey' },
    });

    await waitFor(() => daemon.killSwitchActive, 'kill switch latched by the host');

    const rejected = await client.call(sessionId, 'navigate', { url: 'https://example.com' });
    expect(errorCodeOf(rejected)).toBe('KILL_SWITCH_ACTIVE');

    daemon.setKillSwitch(false);
    expect(daemon.killSwitchActive).toBe(false);
  });
});

describe('audit log', () => {
  it('writes redacted JSONL entries for every tool attempt', async () => {
    await startTestDaemon();
    const host = await openHost();
    const client = await openClient();
    const ack = await client.hello('claude-code');
    const sessionId = ack['sessionId'] as string;

    const callId = client.startCall(sessionId, 'type', {
      tabId: 4,
      text: 'hunter2-super-secret',
    });
    const forwarded = await host.inbox.next(
      (message) => message.type === 'tool_call' && message.id === callId,
    );
    host.respond(forwarded, { typed: true });
    expect((await client.result(callId))['ok']).toBe(true);

    const auditDir = getAuditDir();
    expect(fs.statSync(auditDir).mode & 0o777).toBe(0o700);

    const files = fs.readdirSync(auditDir).filter((file) => file.endsWith('.jsonl'));
    expect(files).toHaveLength(1);
    const file = path.join(auditDir, files[0] as string);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    const lines = fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line !== '');
    const entry = JSON.parse(lines[lines.length - 1] as string) as Wire;

    expect(entry['tool']).toBe('type');
    expect(entry['sessionId']).toBe(sessionId);
    expect(entry['agent']).toBe('claude-code');
    expect(entry['status']).toBe('ok');
    expect(typeof entry['durationMs']).toBe('number');
    expect(typeof entry['ts']).toBe('string');
    expect((entry['args'] as Wire)['text']).toBe('[redacted]');
    expect((entry['args'] as Wire)['tabId']).toBe(4);
    expect(JSON.stringify(entry)).not.toContain('hunter2');
  });
});
