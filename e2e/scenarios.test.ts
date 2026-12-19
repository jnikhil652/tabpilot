/**
 * Fixture site plus a CLI → daemon → native-host scenario.
 *
 * The extension is a mock on the real host bridge (4-byte native frames in,
 * NDJSON to a real `TabPilotDaemon`). Tool calls go through `runToolCli` and
 * `DaemonClient`, which is the same path the `tabpilot` binary uses.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { TabPilotErrorCode, encodeNativeMessage, NativeMessageDecoder } from '@tabpilot/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runToolCli } from '../packages/cli/src/cli-tools.js';
import { DaemonClient } from '../packages/cli/src/client.js';
import { startDaemon, type TabPilotDaemon } from '../packages/cli/src/daemon.js';
import { createHostBridge, type HostBridge } from '../packages/cli/src/host.js';
import { getAuditDir } from '../packages/cli/src/paths.js';
import { startFixtureServer, type FixtureServer } from './fixtures/server.js';

const SCREENSHOT_MARKER = `jpeg-payload-${'A'.repeat(40_000)}`;
const AUDIT_SECRET = 'hunter2-super-secret';

type Wire = Record<string, unknown>;

interface HostReply {
  result: unknown;
  meta?: Wire;
}

interface AuditRecord {
  tool: string;
  sessionId: string;
  agent: string;
  status: string;
  args: Wire;
  error?: string;
  durationMs: number;
  ts: string;
}

function isWire(value: unknown): value is Wire {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function waitFor(condition: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = (): void => {
      if (condition()) {
        resolve();
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`timed out waiting for ${label}`));
        return;
      }
      setTimeout(check, 10);
    };
    check();
  });
}

function asWire(value: unknown, label: string): Wire {
  if (!isWire(value)) {
    throw new Error(`${label} was not an object`);
  }
  return value;
}

interface Waiter {
  predicate: (message: Wire) => boolean;
  resolve: (message: Wire) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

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

/** Mock extension: native-messaging frames through the real host bridge. */
class MockHost {
  readonly inbox = new Inbox();
  responder?: (message: Wire) => HostReply | undefined;

  private readonly stdin = new PassThrough();
  private readonly stdout = new PassThrough();
  private readonly bridge: HostBridge;

  private constructor(socketPath: string) {
    this.bridge = createHostBridge(this.stdin, this.stdout, socketPath, {
      browser: 'chrome',
      profile: 'Default',
      extVersion: '0.1.0',
      logger: () => undefined,
    });

    const decoder = new NativeMessageDecoder();
    this.stdout.on('data', (chunk: Buffer | string) => {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      const messages = decoder.push(bytes);
      for (const message of messages) {
        if (isWire(message)) {
          this.receive(message);
        }
      }
    });
  }

  static async open(socketPath: string): Promise<MockHost> {
    const host = new MockHost(socketPath);
    await host.inbox.next((message) => message['type'] === 'hello_ack');
    return host;
  }

  private receive(message: Wire): void {
    this.inbox.push(message);
    if (message['type'] !== 'tool_call' || this.responder === undefined) {
      return;
    }
    const reply = this.responder(message);
    if (reply !== undefined) {
      this.respond(message, reply.result, reply.meta ?? {});
    }
  }

  toolCalls(): Wire[] {
    return this.inbox.messages.filter((message) => message['type'] === 'tool_call');
  }

  callsMatching(tool: string, predicate: (args: Wire) => boolean): Wire[] {
    return this.toolCalls().filter((message) => {
      if (message['tool'] !== tool) {
        return false;
      }
      return predicate(isWire(message['args']) ? message['args'] : {});
    });
  }

  respond(call: Wire, result: unknown, meta: Wire = {}): void {
    this.stdin.write(
      encodeNativeMessage({
        v: 1,
        id: call['id'],
        type: 'tool_result',
        sessionId: call['sessionId'],
        ok: true,
        result,
        _meta: meta,
      }),
    );
  }

  close(): void {
    this.bridge.close();
    this.stdin.end();
  }
}

interface CliSuccess {
  sessionId: string;
  result: unknown;
  meta?: Wire;
  raw: string;
}

async function runCli(
  client: DaemonClient,
  tool: string,
  argv: readonly string[],
): Promise<CliSuccess> {
  let raw = '';
  const code = await runToolCli(tool, argv, {
    client,
    stdout: (text) => {
      raw += text;
    },
    stderr: () => undefined,
  });
  const parsed: unknown = JSON.parse(raw);
  const body = asWire(parsed, `${tool} output`);
  if (code !== 0 || body['ok'] !== true) {
    throw new Error(`${tool} failed (${code}): ${raw}`);
  }
  const sessionId = body['sessionId'];
  if (typeof sessionId !== 'string') {
    throw new Error(`${tool} did not return a session id: ${raw}`);
  }
  return {
    sessionId,
    result: body['result'],
    ...(isWire(body['_meta']) ? { meta: body['_meta'] } : {}),
    raw,
  };
}

function readAudit(): AuditRecord[] {
  const directory = getAuditDir();
  const files = fs.readdirSync(directory).filter((file) => file.endsWith('.jsonl'));
  const records: AuditRecord[] = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(directory, file), 'utf8');
    for (const line of text.split('\n')) {
      if (line.trim() === '') {
        continue;
      }
      const parsed: unknown = JSON.parse(line);
      records.push(asWire(parsed, 'audit entry') as unknown as AuditRecord);
    }
  }
  return records;
}

function formFlowResponder(formUrl: string): (message: Wire) => HostReply {
  return (message) => {
    const tool = message['tool'];
    const args = isWire(message['args']) ? message['args'] : {};
    const tabId = typeof args['tabId'] === 'number' ? args['tabId'] : 11;

    switch (tool) {
      case 'tabs_create':
        return {
          result: {
            tabId: 11,
            url: typeof args['url'] === 'string' ? args['url'] : 'about:blank',
            title: 'New Tab',
          },
        };
      case 'navigate':
        return { result: { tabId, url: formUrl, title: 'Order form' } };
      case 'read_page':
        return {
          result: {
            tree: [
              '<untrusted-page-content>',
              'form "Order form"',
              '  textbox "Email" ref_2',
              '  button "Submit" ref_5',
              '  button "Place Order" ref_6',
              '</untrusted-page-content>',
            ].join('\n'),
            truncated: false,
          },
          meta: { untrusted: true },
        };
      case 'form_input':
        return { result: { set: true } };
      case 'screenshot':
        return {
          result: {
            data: SCREENSHOT_MARKER,
            mimeType: 'image/jpeg',
            width: 1280,
            height: 720,
            scale: 2,
          },
          meta: { untrusted: true },
        };
      default:
        return { result: { ok: true } };
    }
  };
}

describe('fixture server', () => {
  it('serves every fixture route on 127.0.0.1', async () => {
    const server = await startFixtureServer();
    try {
      const origin = new URL(server.url);
      expect(origin.hostname).toBe('127.0.0.1');
      expect(origin.port).not.toBe('');

      const pages: Record<string, readonly string[]> = {
        '/': [
          'href="/form"',
          'href="/shadow"',
          'href="/iframe"',
          'href="/dialogs"',
          'href="/upload"',
          'href="/scroll"',
          'href="/console-and-network"',
        ],
        '/form': [
          'type="text"',
          'type="email"',
          'type="password"',
          'value="s3cr3t"',
          'type="checkbox"',
          '<select',
          'type="submit"',
          'Place Order',
        ],
        '/shadow': ['attachShadow', "mode: 'open'", 'shadow-name', 'shadow-action'],
        '/iframe': ['src="/iframe-child"', '<iframe'],
        '/iframe-child': ['id="frame-input"', 'id="frame-action"'],
        '/dialogs': ['alert(', 'confirm(', 'prompt('],
        '/upload': ['id="file-input"', 'file.name'],
        '/scroll': ['Item 1', 'Item 40', 'addEventListener(\'scroll\'', 'IntersectionObserver'],
        '/console-and-network': [
          "console.info('fixture info')",
          "console.warn('fixture warn')",
          "console.error('fixture error')",
          'uncaught fixture error',
          '/api/slow?delay=150',
        ],
      };

      await Promise.all(
        Object.entries(pages).map(async ([pathname, snippets]) => {
          const response = await fetch(`${server.url}${pathname}`);
          expect(response.status, pathname).toBe(200);
          expect(response.headers.get('content-type'), pathname).toContain('text/html');
          const html = await response.text();
          for (const snippet of snippets) {
            expect(html, `${pathname} should contain ${snippet}`).toContain(snippet);
          }
        }),
      );

      const posted = await fetch(`${server.url}/form`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          name: 'Ada',
          email: 'ada@example.com',
          password: 's3cr3t',
          agree: 'yes',
          plan: 'pro',
        }),
      });
      expect(posted.status).toBe(200);
      const submitted = await posted.text();
      expect(submitted).toContain('data-field="name"');
      expect(submitted).toContain('Ada');
      expect(submitted).toContain('ada@example.com');
      expect(submitted).toContain('data-field="password"');
      expect(submitted).toContain('pro');

      const started = Date.now();
      const slow = await fetch(`${server.url}/api/slow?delay=40`);
      const elapsed = Date.now() - started;
      expect(slow.status).toBe(200);
      expect(slow.headers.get('content-type')).toContain('application/json');
      expect(await slow.json()).toEqual({ ok: true, delay: 40 });
      expect(elapsed).toBeGreaterThanOrEqual(30);

      const defaults = await fetch(`${server.url}/api/slow`);
      expect(defaults.status).toBe(200);
      expect(await defaults.json()).toEqual({ ok: true, delay: 100 });
    } finally {
      await server.close();
    }
  });
});

describe('CLI, daemon and native host', () => {
  let previousHome: string | undefined;
  let home = '';
  let fixture: FixtureServer | undefined;
  let daemon: TabPilotDaemon | undefined;
  let host: MockHost | undefined;
  const clients: DaemonClient[] = [];

  function track(client: DaemonClient): DaemonClient {
    clients.push(client);
    return client;
  }

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-e2e-'));
    previousHome = process.env['TABPILOT_HOME'];
    process.env['TABPILOT_HOME'] = home;
    clients.length = 0;
    fixture = await startFixtureServer();
    daemon = await startDaemon();
    host = await MockHost.open(daemon.socketPath);
  });

  afterEach(async () => {
    host?.close();
    for (const client of clients) {
      client.close();
    }
    clients.length = 0;
    await daemon?.stop();
    await fixture?.close();
    if (home !== '') {
      fs.rmSync(home, { recursive: true, force: true });
    }
    if (previousHome === undefined) {
      delete process.env['TABPILOT_HOME'];
    } else {
      process.env['TABPILOT_HOME'] = previousHome;
    }
  });

  it('runs a five-step form flow and fetches the offloaded screenshot', async () => {
    const activeDaemon = daemon;
    const activeHost = host;
    const activeFixture = fixture;
    if (activeDaemon === undefined || activeHost === undefined || activeFixture === undefined) {
      throw new Error('scenario was not started');
    }

    const formUrl = `${activeFixture.url}/form`;
    expect(activeDaemon.socketPath).toBe(path.join(home, 'run.sock'));
    expect(new URL(activeFixture.url).hostname).toBe('127.0.0.1');

    activeHost.responder = formFlowResponder(formUrl);
    const client = track(
      new DaemonClient({
        socketPath: activeDaemon.socketPath,
        agentName: 'claude-code',
        autoStart: false,
        defaultToolTimeoutMs: 5_000,
      }),
    );
    const hello = await client.connect();
    expect(hello.tabGroupColor).toBe('orange');
    expect(hello.tabGroupLabel).toMatch(/^Claude Code · [0-9a-f]{3}$/);

    const created = await runCli(client, 'tabs_create', []);
    expect(asWire(created.result, 'tabs_create')['tabId']).toBe(11);

    const navigated = await runCli(client, 'navigate', [formUrl, '--tab-id', '11']);
    expect(asWire(navigated.result, 'navigate')).toMatchObject({ tabId: 11, url: formUrl });

    const page = await runCli(client, 'read_page', ['--tab-id', '11', '--interactive-only']);
    const tree = asWire(page.result, 'read_page')['tree'];
    expect(tree).toContain('ref_2');
    expect(tree).toContain('<untrusted-page-content>');
    expect(page.meta?.['untrusted']).toBe(true);

    const filled = await runCli(client, 'form_input', [
      '--tab-id',
      '11',
      '--ref',
      'ref_2',
      '--value',
      'ada@example.com',
    ]);
    expect(asWire(filled.result, 'form_input')).toEqual({ set: true });

    const shot = await runCli(client, 'screenshot', ['--tab-id', '11']);
    const offloaded = asWire(shot.result, 'screenshot');
    const handle = offloaded['handle'];
    expect(handle).toMatch(/^tp_[0-9a-f]{8}$/);
    expect(offloaded['summary']).toContain('1280');
    expect(offloaded['summary']).toContain('720');
    expect(shot.meta?.['truncated']).toBe(true);
    expect(shot.meta?.['handle']).toBe(handle);
    expect(shot.raw).not.toContain('jpeg-payload-');

    const fetched = await runCli(client, 'fetch', [String(handle)]);
    const stored = asWire(fetched.result, 'fetch_handle');
    expect(stored['data']).toBe(SCREENSHOT_MARKER);
    expect(stored['scale']).toBe(2);
    expect(fetched.meta?.['untrusted']).toBe(true);

    expect(created.sessionId).toBe(hello.sessionId);
    expect(fetched.sessionId).toBe(hello.sessionId);
    expect(activeHost.toolCalls().map((message) => message['tool'])).toEqual([
      'tabs_create',
      'navigate',
      'read_page',
      'form_input',
      'screenshot',
    ]);
    const navigateCall = activeHost.callsMatching('navigate', (args) => args['url'] === formUrl);
    expect(navigateCall).toHaveLength(1);
  });

  it('isolates concurrent claude-code and codex sessions and locks a tab', async () => {
    const activeDaemon = daemon;
    const activeHost = host;
    if (activeDaemon === undefined || activeHost === undefined) {
      throw new Error('scenario was not started');
    }

    activeHost.responder = (message) => {
      if (message['tool'] !== 'tabs_context') {
        return undefined;
      }
      const sessionId = typeof message['sessionId'] === 'string' ? message['sessionId'] : '';
      return {
        result: {
          tabs: [{ tabId: 1, url: 'https://example.com/', title: sessionId, active: true }],
        },
      };
    };

    const claude = track(
      new DaemonClient({
        socketPath: activeDaemon.socketPath,
        agentName: 'claude-code',
        autoStart: false,
        defaultToolTimeoutMs: 5_000,
      }),
    );
    const codex = track(
      new DaemonClient({
        socketPath: activeDaemon.socketPath,
        agentName: 'codex',
        autoStart: false,
        defaultToolTimeoutMs: 5_000,
      }),
    );

    const claudeHello = await claude.connect();
    const codexHello = await codex.connect();

    expect(claudeHello.sessionId).not.toBe(codexHello.sessionId);
    expect(claudeHello.tabGroupLabel).toMatch(/^Claude Code · [0-9a-f]{3}$/);
    expect(codexHello.tabGroupLabel).toMatch(/^Codex · [0-9a-f]{3}$/);
    expect(claudeHello.tabGroupColor).toBe('orange');
    expect(codexHello.tabGroupColor).toBe('green');

    const claudeTabs = await claude.callTool('tabs_context', {});
    const codexTabs = await codex.callTool('tabs_context', {});
    expect(claudeTabs.ok).toBe(true);
    expect(codexTabs.ok).toBe(true);
    const claudeList = asWire(claudeTabs.result, 'claude tabs')['tabs'];
    const codexList = asWire(codexTabs.result, 'codex tabs')['tabs'];
    expect(Array.isArray(claudeList) && isWire(claudeList[0]) && claudeList[0]['title']).toBe(
      claudeHello.sessionId,
    );
    expect(Array.isArray(codexList) && isWire(codexList[0]) && codexList[0]['title']).toBe(
      codexHello.sessionId,
    );

    const firstClick = claude.callTool('click', { tabId: 7, ref: 'ref_1' });
    await waitFor(
      () => activeHost.callsMatching('click', (args) => args['ref'] === 'ref_1').length === 1,
      'first click on the shared tab',
    );

    const secondClick = codex.callTool('click', { tabId: 7, ref: 'ref_2' });
    await delay(80);
    expect(activeHost.callsMatching('click', (args) => args['ref'] === 'ref_2')).toHaveLength(0);

    const held = activeHost.callsMatching('click', (args) => args['ref'] === 'ref_1')[0];
    if (held === undefined) {
      throw new Error('the first click never reached the host');
    }
    activeHost.respond(held, { clicked: true });
    expect((await firstClick).ok).toBe(true);

    await waitFor(
      () => activeHost.callsMatching('click', (args) => args['ref'] === 'ref_2').length === 1,
      'second click released after the lock',
    );
    const released = activeHost.callsMatching('click', (args) => args['ref'] === 'ref_2')[0];
    if (released === undefined) {
      throw new Error('the second click was not released');
    }
    activeHost.respond(released, { clicked: true });
    expect((await secondClick).ok).toBe(true);

    const parallelA = claude.callTool('scroll', { tabId: 2, direction: 'down' });
    const parallelB = codex.callTool('scroll', { tabId: 3, direction: 'down' });
    await waitFor(
      () =>
        activeHost.callsMatching('scroll', (args) => args['tabId'] === 2).length === 1 &&
        activeHost.callsMatching('scroll', (args) => args['tabId'] === 3).length === 1,
      'different tabs dispatched together',
    );
    const scrollA = activeHost.callsMatching('scroll', (args) => args['tabId'] === 2)[0];
    const scrollB = activeHost.callsMatching('scroll', (args) => args['tabId'] === 3)[0];
    if (scrollA === undefined || scrollB === undefined) {
      throw new Error('parallel scrolls did not both reach the host');
    }
    activeHost.respond(scrollA, { scrolled: true, moved: { x: 0, y: 500 } });
    activeHost.respond(scrollB, { scrolled: true, moved: { x: 0, y: 500 } });
    expect((await parallelA).ok).toBe(true);
    expect((await parallelB).ok).toBe(true);

    expect(activeDaemon.sessions.getSession(claudeHello.sessionId)?.agentName).toBe('claude-code');
    expect(activeDaemon.sessions.getSession(codexHello.sessionId)?.agentName).toBe('codex');
  });

  it('halts in-flight calls with the kill switch and redacts the audit log', async () => {
    const activeDaemon = daemon;
    const activeHost = host;
    const activeFixture = fixture;
    if (activeDaemon === undefined || activeHost === undefined || activeFixture === undefined) {
      throw new Error('scenario was not started');
    }

    const client = track(
      new DaemonClient({
        socketPath: activeDaemon.socketPath,
        agentName: 'claude-code',
        autoStart: false,
        defaultToolTimeoutMs: 5_000,
      }),
    );
    const hello = await client.connect();

    const typed = client.callTool('form_input', {
      tabId: 4,
      ref: 'ref_4',
      value: AUDIT_SECRET,
    });
    const formCall = await activeHost.inbox.next(
      (message) => message['type'] === 'tool_call' && message['tool'] === 'form_input',
    );
    expect(asWire(formCall['args'], 'form args')['value']).toBe(AUDIT_SECRET);
    activeHost.respond(formCall, { set: true });
    expect((await typed).ok).toBe(true);

    const inFlight = client.callTool('click', { tabId: 9, ref: 'ref_1' });
    await waitFor(
      () => activeHost.callsMatching('click', (args) => args['tabId'] === 9).length === 1,
      'in-flight click reaching the host',
    );
    const queued = client.callTool('type', { tabId: 9, text: 'still-typing' });

    activeDaemon.setKillSwitch(true, 'hotkey');

    const inFlightResult = await inFlight;
    const queuedResult = await queued;
    expect(inFlightResult.ok).toBe(false);
    expect(inFlightResult.error?.code).toBe(TabPilotErrorCode.KILL_SWITCH_ACTIVE);
    expect(queuedResult.error?.code).toBe(TabPilotErrorCode.KILL_SWITCH_ACTIVE);

    const subsequent = await client.callTool('navigate', {
      url: `${activeFixture.url}/form`,
    });
    expect(subsequent.ok).toBe(false);
    expect(subsequent.error?.code).toBe(TabPilotErrorCode.KILL_SWITCH_ACTIVE);
    expect(activeHost.callsMatching('navigate', () => true)).toHaveLength(0);
    expect(activeDaemon.killSwitchActive).toBe(true);

    const directory = getAuditDir();
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    const files = fs.readdirSync(directory).filter((file) => file.endsWith('.jsonl'));
    expect(files).toHaveLength(1);
    const auditFile = path.join(directory, files[0] ?? '');
    expect(fs.statSync(auditFile).mode & 0o777).toBe(0o600);

    const records = readAudit();
    const formRecord = records.find((record) => record.tool === 'form_input');
    expect(formRecord).toBeDefined();
    expect(formRecord?.sessionId).toBe(hello.sessionId);
    expect(formRecord?.agent).toBe('claude-code');
    expect(formRecord?.status).toBe('ok');
    expect(formRecord?.args['value']).toBe('[redacted]');
    expect(formRecord?.args['ref']).toBe('ref_4');
    expect(formRecord?.args['tabId']).toBe(4);
    expect(typeof formRecord?.durationMs).toBe('number');
    expect(typeof formRecord?.ts).toBe('string');

    const blocked = records.filter((record) => record.status === 'blocked');
    expect(blocked.length).toBeGreaterThanOrEqual(2);
    expect(blocked.every((record) => record.error?.includes('KILL_SWITCH_ACTIVE'))).toBe(true);
    expect(JSON.stringify(records)).not.toContain(AUDIT_SECRET);

    activeDaemon.setKillSwitch(false, 'resume');
    expect(activeDaemon.killSwitchActive).toBe(false);
    const scrollUrl = `${activeFixture.url}/scroll`;
    const resumed = client.callTool('navigate', { url: scrollUrl });
    const forwarded = await activeHost.inbox.next(
      (message) => message['type'] === 'tool_call' && message['tool'] === 'navigate',
    );
    activeHost.respond(forwarded, { tabId: 4, url: scrollUrl, title: 'Infinite scroll' });
    expect((await resumed).ok).toBe(true);
  });
});
