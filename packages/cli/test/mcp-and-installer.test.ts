/**
 * Task 4 interfaces: the daemon client, MCP result formatting, CLI argument
 * parsing, and the installer / uninstaller / doctor in a temp home directory.
 *
 * The client cases run against a real `TabPilotDaemon` and a mock extension
 * built on the real native-messaging bridge, so NDJSON and 4-byte framing are
 * both exercised.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import {
  encodeNativeMessage,
  NativeMessageDecoder,
  TabPilotErrorCode,
  TOOL_NAMES,
} from '@tabpilot/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseCliToolArgs, runToolCli } from '../src/cli-tools.js';
import { DaemonClient } from '../src/client.js';
import { startDaemon, type TabPilotDaemon } from '../src/daemon.js';
import { createHostBridge, type HostBridge } from '../src/host.js';
import {
  type InstallerOptions,
  runDoctor,
  runInstall,
  runUninstall,
  STORE_EXTENSION_ID,
} from '../src/installer.js';
import { createMcpToolHandler, formatMcpResult, mcpInputSchema } from '../src/mcp.js';

type Wire = Record<string, unknown>;

function isWire(value: unknown): value is Wire {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface Waiter {
  predicate: (message: Wire) => boolean;
  resolve: (message: Wire) => void;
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

/** A mock Chrome extension: native-messaging frames through the real bridge. */
class MockHost {
  readonly inbox = new Inbox();
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  private readonly bridge: HostBridge;

  private constructor(socketPath: string) {
    this.bridge = createHostBridge(this.stdin, this.stdout, socketPath, {
      logger: () => undefined,
      browser: 'chrome',
      profile: 'Default',
      extVersion: '0.1.0',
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

  static async create(socketPath: string): Promise<MockHost> {
    const host = new MockHost(socketPath);
    await host.inbox.next((message) => message.type === 'hello_ack');
    return host;
  }

  nextToolCall(tool: string): Promise<Wire> {
    return this.inbox.next(
      (message) => message.type === 'tool_call' && message['tool'] === tool,
    );
  }

  respond(call: Wire, result: unknown, meta: Wire = {}): void {
    this.send({
      v: 1,
      id: call['id'],
      type: 'tool_result',
      sessionId: call['sessionId'],
      ok: true,
      result,
      _meta: meta,
    });
  }

  respondError(call: Wire, error: Wire): void {
    this.send({
      v: 1,
      id: call['id'],
      type: 'tool_result',
      sessionId: call['sessionId'],
      ok: false,
      error,
    });
  }

  close(): void {
    this.bridge.close();
    this.stdin.end();
  }

  private send(message: Wire): void {
    this.stdin.write(Buffer.from(encodeNativeMessage(message)));
  }
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const block = result.content.find((entry) => entry.type === 'text');
  return block?.text ?? '';
}

let home: string;
let daemon: TabPilotDaemon | undefined;
let client: DaemonClient | undefined;
let host: MockHost | undefined;
let socketPath: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-task4-'));
  process.env['TABPILOT_HOME'] = home;
  socketPath = path.join(home, 'run.sock');
  daemon = undefined;
  client = undefined;
  host = undefined;
});

afterEach(async () => {
  client?.close();
  host?.close();
  await daemon?.stop();
  fs.rmSync(home, { recursive: true, force: true });
  delete process.env['TABPILOT_HOME'];
});

describe('DaemonClient and MCP result formatting', () => {
  it('handshakes, calls tools and formats images, untrusted text and errors', async () => {
    daemon = await startDaemon({ socketPath });
    host = await MockHost.create(socketPath);

    client = new DaemonClient({
      socketPath,
      agentName: 'claude-code',
      sessionName: 'task4',
      autoStart: false,
    });
    const ack = await client.connect();
    expect(ack.sessionId).toMatch(/^s_/);
    expect(ack.tabGroupLabel).toMatch(/^Claude Code · /);
    expect(ack.killSwitchActive).toBe(false);

    // Plain tool call.
    const tabsPromise = client.callTool('tabs_context', {});
    const tabsCall = await host.nextToolCall('tabs_context');
    host.respond(tabsCall, { tabs: [] }, { untrusted: false });
    const tabs = await tabsPromise;
    expect(tabs.ok).toBe(true);
    expect(formatMcpResult('tabs_context', tabs).content).toEqual([
      { type: 'text', text: JSON.stringify({ tabs: [] }, null, 2) },
    ]);

    // Screenshot with base64 data becomes an image block plus geometry text.
    const shotPromise = client.callTool('screenshot', {});
    const shotCall = await host.nextToolCall('screenshot');
    host.respond(
      shotCall,
      {
        dataBase64: 'AAAA',
        mimeType: 'image/jpeg',
        width: 800,
        height: 600,
        scale: 1.25,
        byteLength: 3,
      },
      { untrusted: true },
    );
    const shot = await shotPromise;
    const shotFormatted = formatMcpResult('screenshot', shot);
    expect(shotFormatted.content[0]).toEqual({
      type: 'image',
      data: 'AAAA',
      mimeType: 'image/jpeg',
    });
    expect(JSON.parse(textOf(shotFormatted))).toEqual({
      width: 800,
      height: 600,
      scaleFactor: 1.25,
    });
    expect(shotFormatted['_meta']).toEqual({ untrusted: true });

    // Untrusted page text is wrapped exactly once.
    const handler = createMcpToolHandler(client);
    const readPromise = handler('read_page', {});
    const readCall = await host.nextToolCall('read_page');
    host.respond(readCall, { tree: 'Hello agent', truncated: false }, { untrusted: true });
    const read = await readPromise;
    expect((JSON.parse(textOf(read)) as Wire)['tree']).toBe(
      '<untrusted-page-content>\nHello agent\n</untrusted-page-content>',
    );
    expect(read['_meta']).toEqual({ untrusted: true });

    // A schema failure never reaches the browser and formats as [CODE].
    const invalid = await client.callTool('click', {});
    expect(invalid.ok).toBe(false);
    const invalidFormatted = formatMcpResult('click', invalid);
    expect(invalidFormatted.isError).toBe(true);
    expect(textOf(invalidFormatted)).toMatch(/^\[INVALID_ARGS\]/);

    // A host error with nextStep is rendered as "(next: …)".
    const errorPromise = client.callTool('click', { ref: 'ref_1' });
    const clickCall = await host.nextToolCall('click');
    host.respondError(clickCall, {
      code: 'CDP_ERROR',
      message: 'debugger error',
      nextStep: 'detach and retry',
    });
    const errorResult = await errorPromise;
    expect(formatMcpResult('click', errorResult)).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: '[CDP_ERROR] debugger error' }],
    });

    // `nextStep` is formatted when it is present on the protocol error.
    expect(
      formatMcpResult('click', {
        type: 'tool_result',
        id: 'direct',
        ok: false,
        error: {
          code: TabPilotErrorCode.CDP_ERROR,
          message: 'debugger error',
          nextStep: 'detach and retry',
        },
      }),
    ).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: '[CDP_ERROR] debugger error (next: detach and retry)' }],
    });
  });

  it('runs a tool from the CLI and exits 0 or 1 with JSON', async () => {
    daemon = await startDaemon({ socketPath });
    host = await MockHost.create(socketPath);
    client = new DaemonClient({ socketPath, agentName: 'tabpilot-cli', autoStart: false });
    await client.connect();

    const lines: string[] = [];
    const pending = runToolCli('navigate', ['https://example.com'], {
      client,
      stdout: (text) => lines.push(text),
    });
    const navigateCall = await host.nextToolCall('navigate');
    host.respond(navigateCall, { tabId: 12, url: 'https://example.com/', title: 'Example' });
    const exitCode = await pending;
    expect(exitCode).toBe(0);
    const output = JSON.parse(lines.join('')) as Wire;
    expect(output['ok']).toBe(true);
    expect(output['result']).toMatchObject({ tabId: 12 });

    const errorLines: string[] = [];
    const errorCode = await runToolCli('click', [], {
      client,
      stdout: (text) => errorLines.push(text),
    });
    expect(errorCode).toBe(1);
    const errorOutput = JSON.parse(errorLines.join('')) as Wire;
    expect(errorOutput['ok']).toBe(false);
    expect(isWire(errorOutput['error']) && errorOutput['error']['code']).toBe('INVALID_ARGS');
  });
});

describe('MCP tool schemas', () => {
  it('shows clients the arguments of every tool', () => {
    expect(Object.keys(mcpInputSchema('click')!.shape)).toEqual(
      expect.arrayContaining(['ref', 'x', 'y']),
    );
    expect(mcpInputSchema('wait_for')!.shape).not.toEqual({});
    expect(TOOL_NAMES.filter((tool) => mcpInputSchema(tool) === undefined)).toEqual(['flow_step']);
  });
});

describe('CLI argument parsing', () => {
  it('parses navigate, fetch, click and JSON/session flags', () => {
    expect(parseCliToolArgs('navigate', ['--session', 'foo', 'https://example.com'])).toMatchObject({
      tool: 'navigate',
      session: 'foo',
      args: { url: 'https://example.com' },
    });

    expect(parseCliToolArgs('fetch', ['tp_1234abcd'])).toMatchObject({
      tool: 'fetch_handle',
      args: { handle: 'tp_1234abcd' },
    });

    expect(parseCliToolArgs('click', ['--ref', 'ref_1', '--tab-id', '3'])).toMatchObject({
      tool: 'click',
      args: { ref: 'ref_1', tabId: 3 },
    });

    expect(
      parseCliToolArgs('navigate', [
        '--json',
        '{"tabId":7,"wait":"networkidle"}',
        '--session',
        's1',
      ]),
    ).toMatchObject({
      tool: 'navigate',
      session: 's1',
      args: { tabId: 7, wait: 'networkidle' },
    });

    // A boolean flag before a positional must not swallow the positional.
    expect(parseCliToolArgs('type', ['hello', '--submit'])).toMatchObject({
      tool: 'type',
      args: { text: 'hello', submit: true },
    });

    expect(parseCliToolArgs('file_upload', ['ref_2', 'a.txt', 'b.txt'])).toMatchObject({
      tool: 'file_upload',
      args: { ref: 'ref_2', paths: ['a.txt', 'b.txt'] },
    });
    expect(
      parseCliToolArgs('file_upload', ['--selector', 'input[type=file]', 'ref_2', 'a.txt']),
    ).toMatchObject({
      tool: 'file_upload',
      args: { selector: 'input[type=file]', ref: 'ref_2', paths: ['a.txt'] },
    });

    expect(() => parseCliToolArgs('click', ['--nope'])).toThrow(/unknown option/);
    expect(() => parseCliToolArgs('does_not_exist', [])).toThrow(/unknown tool/);
  });
});

const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';

interface InstallFixture {
  home: string;
  options: InstallerOptions;
}

function makeInstallFixture(): InstallFixture {
  const fixtureHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-install-'));
  const support = path.join(fixtureHome, 'Library', 'Application Support');

  fs.mkdirSync(path.join(support, 'Google', 'Chrome'), { recursive: true });
  fs.mkdirSync(path.join(support, 'BraveSoftware', 'Brave-Browser'), { recursive: true });

  fs.mkdirSync(path.join(fixtureHome, '.cursor'), { recursive: true });
  fs.writeFileSync(
    path.join(fixtureHome, '.cursor', 'mcp.json'),
    `${JSON.stringify({ mcpServers: { other: { command: 'other-mcp' } } }, null, 2)}\n`,
  );

  fs.mkdirSync(path.join(fixtureHome, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(fixtureHome, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(fixtureHome, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(fixtureHome, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(fixtureHome, '.codex', 'config.toml'),
    '[mcp_servers.other]\ncommand = "other-mcp"\n',
  );

  const skillSourcePath = path.join(fixtureHome, 'skills', 'tabpilot', 'SKILL.md');
  fs.mkdirSync(path.dirname(skillSourcePath), { recursive: true });
  fs.writeFileSync(skillSourcePath, '# TabPilot skill\n');

  return {
    home: fixtureHome,
    options: {
      homeDir: fixtureHome,
      platform: 'darwin',
      extensionId: EXTENSION_ID,
      yes: true,
      cliEntry: path.join(fixtureHome, 'cli', 'index.js'),
      nodePath: '/usr/bin/node',
      skillSourcePath,
      execFile: async () => ({ stdout: '', stderr: '' }),
      stdout: () => undefined,
      stderr: () => undefined,
    },
  };
}

function readJson(filePath: string): Wire {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Wire;
}

/** MCP config paths the default install must leave untouched. */
function mcpConfigPaths(homeDir: string): Record<string, string> {
  return {
    cursor: path.join(homeDir, '.cursor', 'mcp.json'),
    codex: path.join(homeDir, '.codex', 'config.toml'),
    opencode: path.join(homeDir, '.config', 'opencode', 'opencode.json'),
    gemini: path.join(homeDir, '.gemini', 'settings.json'),
  };
}

function readOptional(filePath: string): string | undefined {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined;
}

function at(value: unknown, ...keys: string[]): unknown {
  let cursor: unknown = value;
  for (const key of keys) {
    if (!isWire(cursor)) {
      return undefined;
    }
    cursor = cursor[key];
  }
  return cursor;
}

describe('installer, uninstaller and doctor', () => {
  let fixture: InstallFixture;

  beforeEach(() => {
    fixture = makeInstallFixture();
  });

  afterEach(() => {
    fs.rmSync(fixture.home, { recursive: true, force: true });
  });

  it('default install writes native hosts and the skill without touching MCP configs', async () => {
    const configs = mcpConfigPaths(fixture.home);
    const before = {
      cursor: readOptional(configs.cursor),
      codex: readOptional(configs.codex),
      opencode: readOptional(configs.opencode),
      gemini: readOptional(configs.gemini),
    };
    const lines: string[] = [];

    const report = await runInstall({
      ...fixture.options,
      stdout: (text) => lines.push(text),
    });
    expect(report.errors).toEqual([]);
    expect(lines.join('')).toContain(
      'MCP registration skipped (Skill + CLI mode; pass --mcp to also register MCP servers).',
    );
    expect(report.actions.some((entry) => entry.kind.startsWith('mcp:'))).toBe(false);

    const support = path.join(fixture.home, 'Library', 'Application Support');
    const wrapperPath = path.join(fixture.home, '.tabpilot', 'bin', 'tabpilot-host');
    const binPath = path.join(fixture.home, '.tabpilot', 'bin', 'tabpilot');

    const chromeManifestPath = path.join(
      support,
      'Google',
      'Chrome',
      'NativeMessagingHosts',
      'com.tabpilot.host.json',
    );
    const braveManifestPath = path.join(
      support,
      'BraveSoftware',
      'Brave-Browser',
      'NativeMessagingHosts',
      'com.tabpilot.host.json',
    );

    expect(fs.existsSync(chromeManifestPath)).toBe(true);
    expect(fs.existsSync(braveManifestPath)).toBe(true);
    expect(
      fs.existsSync(
        path.join(support, 'Microsoft Edge', 'NativeMessagingHosts', 'com.tabpilot.host.json'),
      ),
    ).toBe(false);

    expect(readJson(chromeManifestPath)).toEqual({
      name: 'com.tabpilot.host',
      description: 'TabPilot local browser bridge',
      path: wrapperPath,
      type: 'stdio',
      allowed_origins: [
        `chrome-extension://${EXTENSION_ID}/`,
        `chrome-extension://${STORE_EXTENSION_ID}/`,
      ],
    });

    expect(fs.existsSync(wrapperPath)).toBe(true);
    expect(fs.readFileSync(wrapperPath, 'utf8')).toContain(' host');
    expect(fs.existsSync(binPath)).toBe(true);
    expect(fs.statSync(binPath).mode & 0o111).not.toBe(0);
    expect(fs.lstatSync(path.join(fixture.home, '.local', 'bin', 'tabpilot')).isSymbolicLink()).toBe(
      true,
    );

    expect(readOptional(configs.cursor)).toBe(before.cursor);
    expect(readOptional(configs.codex)).toBe(before.codex);
    expect(readOptional(configs.opencode)).toBe(before.opencode);
    expect(readOptional(configs.gemini)).toBe(before.gemini);
    expect(readJson(configs.cursor)).toEqual({
      mcpServers: { other: { command: 'other-mcp' } },
    });

    expect(
      fs.readFileSync(
        path.join(fixture.home, '.agents', 'skills', 'tabpilot', 'SKILL.md'),
        'utf8',
      ),
    ).toBe('# TabPilot skill\n');
  });

  it('install with mcp: true merges agent configs idempotently', async () => {
    const report = await runInstall({ ...fixture.options, mcp: true });
    expect(report.errors).toEqual([]);

    const binPath = path.join(fixture.home, '.tabpilot', 'bin', 'tabpilot');

    const cursor = readJson(path.join(fixture.home, '.cursor', 'mcp.json'));
    expect(at(cursor, 'mcpServers', 'other')).toEqual({ command: 'other-mcp' });
    expect(at(cursor, 'mcpServers', 'tabpilot')).toEqual({
      command: binPath,
      args: ['mcp'],
    });

    const opencode = readJson(path.join(fixture.home, '.config', 'opencode', 'opencode.json'));
    expect(at(opencode, 'mcp', 'tabpilot')).toEqual({
      type: 'local',
      command: [binPath, 'mcp'],
      enabled: true,
    });

    const gemini = readJson(path.join(fixture.home, '.gemini', 'settings.json'));
    expect(at(gemini, 'mcpServers', 'tabpilot')).toEqual({
      command: binPath,
      args: ['mcp'],
    });

    const claude = readJson(path.join(fixture.home, '.claude.json'));
    expect(at(claude, 'mcpServers', 'tabpilot')).toEqual({
      command: binPath,
      args: ['mcp'],
    });

    const codex = fs.readFileSync(path.join(fixture.home, '.codex', 'config.toml'), 'utf8');
    expect(codex).toContain('[mcp_servers.other]');
    expect(codex).toContain('[mcp_servers.tabpilot]');
    expect(codex).toContain(`command = ${JSON.stringify(binPath)}`);

    expect(
      fs.readFileSync(
        path.join(fixture.home, '.agents', 'skills', 'tabpilot', 'SKILL.md'),
        'utf8',
      ),
    ).toBe('# TabPilot skill\n');

    // Second run: no diffs and nothing created or updated.
    const second = await runInstall({ ...fixture.options, mcp: true });
    expect(second.diffs).toEqual([]);
    expect(
      second.actions.every(
        (entry) => entry.status === 'unchanged' || entry.status === 'skipped',
      ),
    ).toBe(true);
  });

  it('--dry-run makes zero filesystem writes', async () => {
    const support = path.join(fixture.home, 'Library', 'Application Support');
    const cursorPath = path.join(fixture.home, '.cursor', 'mcp.json');
    const before = fs.readFileSync(cursorPath, 'utf8');

    const report = await runInstall({ ...fixture.options, dryRun: true });
    expect(report.dryRun).toBe(true);
    expect(report.diffs.length).toBeGreaterThan(0);

    expect(fs.existsSync(path.join(fixture.home, '.tabpilot'))).toBe(false);
    expect(fs.existsSync(path.join(fixture.home, '.local'))).toBe(false);
    expect(
      fs.existsSync(
        path.join(support, 'Google', 'Chrome', 'NativeMessagingHosts', 'com.tabpilot.host.json'),
      ),
    ).toBe(false);
    expect(fs.readFileSync(cursorPath, 'utf8')).toBe(before);
    expect(report.diffs.some((entry) => entry.path === cursorPath)).toBe(false);
    expect(
      fs.existsSync(path.join(fixture.home, '.agents', 'skills', 'tabpilot', 'SKILL.md')),
    ).toBe(false);
    expect(fs.existsSync(path.join(fixture.home, '.gemini', 'settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(fixture.home, '.config', 'opencode', 'opencode.json'))).toBe(
      false,
    );
  });

  it('links the skill for Claude Code, and uninstall removes only that link', async () => {
    const link = path.join(fixture.home, '.claude', 'skills', 'tabpilot');
    const dry = await runInstall({ ...fixture.options, dryRun: true });
    expect(dry.actions).toContainEqual(
      expect.objectContaining({ kind: 'claude-skill', status: 'would-create' }),
    );
    expect(fs.existsSync(link)).toBe(false);

    await runInstall(fixture.options);
    expect(fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8')).toBe('# TabPilot skill\n');
    const again = await runInstall(fixture.options);
    expect(again.errors).toEqual([]);
    expect(again.actions).toContainEqual(
      expect.objectContaining({ kind: 'claude-skill', status: 'unchanged' }),
    );
    await runUninstall(fixture.options);
    expect(fs.lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();

    // The user's own copy stays through install and uninstall.
    fs.mkdirSync(link, { recursive: true });
    fs.writeFileSync(path.join(link, 'SKILL.md'), 'mine');
    await runInstall(fixture.options);
    await runUninstall(fixture.options);
    expect(fs.readFileSync(path.join(link, 'SKILL.md'), 'utf8')).toBe('mine');
  });

  it('does not create a Claude Code folder when Claude Code is not set up', async () => {
    fs.rmSync(path.join(fixture.home, '.claude'), { recursive: true });
    await runInstall(fixture.options);
    expect(fs.existsSync(path.join(fixture.home, '.claude'))).toBe(false);
  });

  it('uninstall removes TabPilot entries and keeps other MCP servers', async () => {
    await runInstall({ ...fixture.options, mcp: true });

    const report = await runUninstall(fixture.options);
    expect(report.errors).toEqual([]);

    const cursor = readJson(path.join(fixture.home, '.cursor', 'mcp.json'));
    expect(at(cursor, 'mcpServers', 'other')).toEqual({ command: 'other-mcp' });
    expect(at(cursor, 'mcpServers', 'tabpilot')).toBeUndefined();

    const codex = fs.readFileSync(path.join(fixture.home, '.codex', 'config.toml'), 'utf8');
    expect(codex).toContain('[mcp_servers.other]');
    expect(codex).not.toContain('[mcp_servers.tabpilot]');

    const opencode = readJson(path.join(fixture.home, '.config', 'opencode', 'opencode.json'));
    expect(at(opencode, 'mcp', 'tabpilot')).toBeUndefined();

    const support = path.join(fixture.home, 'Library', 'Application Support');
    expect(
      fs.existsSync(
        path.join(support, 'Google', 'Chrome', 'NativeMessagingHosts', 'com.tabpilot.host.json'),
      ),
    ).toBe(false);
    expect(fs.existsSync(path.join(fixture.home, '.tabpilot', 'bin', 'tabpilot-host'))).toBe(false);
    expect(fs.existsSync(path.join(fixture.home, '.tabpilot', 'bin', 'tabpilot'))).toBe(true);
    expect(fs.existsSync(path.join(fixture.home, '.agents', 'skills', 'tabpilot'))).toBe(false);
  });

  it('doctor passes installed checks and warns about the idle daemon', async () => {
    await runInstall(fixture.options);

    const report = await runDoctor({
      ...fixture.options,
      socketPath: path.join(fixture.home, '.tabpilot', 'run.sock'),
    });
    const status = new Map(report.checks.map((check) => [check.name, check.status]));

    expect(status.get('binary')).toBe('PASS');
    expect(status.get('native-host-wrapper')).toBe('PASS');
    expect(status.get('native-host:chrome')).toBe('PASS');
    expect(status.get('mcp-registration')).toBe('INFO');
    expect(status.get('mcp:cursor')).toBeUndefined();
    for (const [name, value] of status) {
      if (name === 'mcp-registration' || name.startsWith('mcp:')) {
        expect(value).not.toBe('FAIL');
        expect(value).not.toBe('WARN');
      }
    }
    expect(status.get('skill')).toBe('PASS');
    expect(status.get('daemon')).toBe('WARN');
    expect(status.get('browser-ping')).toBe('WARN');
    expect(report.exitCode).toBe(0);
  });

  it('keeps working extension ids when reinstalled without one', async () => {
    const first = 'ffpgkodaedpnfpdpjmfepboplieleage';
    const second = 'abcdefghijklmnopabcdefghijklmnoa';
    const { extensionId: _extensionId, ...withoutExtensionId } = fixture.options;
    await runInstall({ ...fixture.options, extensionId: `${first},${second}` });
    const again = await runInstall(withoutExtensionId);
    expect(again.actions.find((entry) => entry.kind === 'native-host:chrome')?.status).toBe('unchanged');
    const file = again.actions.find((entry) => entry.kind === 'native-host:chrome')?.path ?? '';
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).allowed_origins).toEqual([
      `chrome-extension://${first}/`,
      `chrome-extension://${second}/`,
      `chrome-extension://${STORE_EXTENSION_ID}/`,
    ]);
    await expect(runInstall({ ...fixture.options, extensionId: 'not-an-id' })).rejects.toThrow(
      'is not an extension id',
    );
  });

  it('allows the Web Store extension without --extension-id and replaces the old placeholder', async () => {
    const { extensionId: _extensionId, ...withoutExtensionId } = fixture.options;
    const socketPath = path.join(fixture.home, '.tabpilot', 'run.sock');
    const storeOnly = [`chrome-extension://${STORE_EXTENSION_ID}/`];
    const chromeCheck = async (): Promise<string | undefined> =>
      (await runDoctor({ ...withoutExtensionId, socketPath })).checks.find(
        (check) => check.name === 'native-host:chrome',
      )?.status;

    const first = await runInstall(withoutExtensionId);
    const file = first.actions.find((entry) => entry.kind === 'native-host:chrome')?.path ?? '';
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(manifest['allowed_origins']).toEqual(storeOnly);
    expect(await chromeCheck()).toBe('PASS');

    fs.writeFileSync(
      file,
      JSON.stringify({ ...manifest, allowed_origins: [`chrome-extension://${EXTENSION_ID}/`] }),
    );
    expect(await chromeCheck()).toBe('WARN');
    await runInstall(withoutExtensionId);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).allowed_origins).toEqual(storeOnly);
  });
});
