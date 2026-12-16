/**
 * A broker left running across a CLI upgrade omits or mismatches `daemonVersion`.
 * The client restarts a broker it spawned, once, and doctor prints both versions.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { encodeNdjson, NdjsonDecoder } from '@tabpilot/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DaemonClient,
  DaemonConnectionError,
  isSocketReachable,
  RESTART_DAEMON_HINT,
  resetDaemonRestartAttemptForTests,
  StaleDaemonError,
} from '../src/client.js';
import { type DaemonOptions, startDaemon, type TabPilotDaemon } from '../src/daemon.js';
import { runDoctor } from '../src/installer.js';
import { main } from '../src/index.js';
import { CLI_VERSION } from '../src/version.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

let home: string;
let daemons: TabPilotDaemon[];
let inflight: Promise<unknown>[];
let fake: net.Server | undefined;
let child: ChildProcess | undefined;

function layout(root: string): DaemonOptions {
  return {
    socketPath: path.join(root, 'run.sock'),
    pidPath: path.join(root, 'daemon.pid'),
    auditDir: path.join(root, 'audit'),
    payloadsDir: path.join(root, 'payloads'),
  };
}

function startOwned(extra: DaemonOptions = {}): Promise<TabPilotDaemon> {
  const job = startDaemon({ ...layout(home), ...extra }).then((daemon) => {
    daemons.push(daemon);
    return daemon;
  });
  inflight.push(job);
  return job;
}

async function waitUntilOpen(socketPath: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await isSocketReachable(socketPath)) {
      return;
    }
    await delay(30);
  }
  throw new Error(`socket did not open: ${socketPath}`);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-ver-'));
  process.env['TABPILOT_HOME'] = home;
  daemons = [];
  inflight = [];
  fake = undefined;
  child = undefined;
  resetDaemonRestartAttemptForTests();
});

afterEach(async () => {
  if (child !== undefined && child.exitCode === null && !child.killed) {
    child.kill('SIGKILL');
  }
  if (fake !== undefined) {
    await new Promise<void>((resolve) => {
      fake?.close(() => {
        resolve();
      });
    });
    fake = undefined;
  }
  await Promise.allSettled(inflight);
  await Promise.allSettled(daemons.map((daemon) => daemon.stop()));
  fs.rmSync(home, { recursive: true, force: true });
  delete process.env['TABPILOT_HOME'];
  resetDaemonRestartAttemptForTests();
});

describe('stale daemon version', () => {
  it('does not restart when the daemon version matches', async () => {
    const { socketPath } = layout(home);
    await startOwned({ startedAt: 1_700_000_000_000 });
    let spawns = 0;
    const client = new DaemonClient({
      socketPath,
      autoStart: true,
      spawnDaemon: () => {
        spawns += 1;
      },
    });

    const ack = await client.connect();
    expect(ack.daemonVersion).toBe(CLI_VERSION);
    expect(ack.startedAt).toBe(1_700_000_000_000);
    expect(spawns).toBe(0);
    client.close();
  });

  it('restarts once when a spawned daemon reports a different version', async () => {
    const { socketPath } = layout(home);
    let spawns = 0;
    const client = new DaemonClient({
      socketPath,
      autoStart: true,
      startTimeoutMs: 3000,
      spawnDaemon: () => {
        spawns += 1;
        void startOwned(spawns === 1 ? { version: '0.1.0' } : {});
      },
    });

    const ack = await client.connect();
    await Promise.all(inflight);
    expect(spawns).toBe(2);
    expect(ack.daemonVersion).toBe(CLI_VERSION);
    expect(daemons).toHaveLength(2);
    client.close();
  });

  it('restarts once when a spawned daemon reports no version', async () => {
    const { socketPath } = layout(home);
    let spawns = 0;
    const client = new DaemonClient({
      socketPath,
      autoStart: true,
      startTimeoutMs: 3000,
      spawnDaemon: () => {
        spawns += 1;
        void startOwned(spawns === 1 ? { omitDaemonVersion: true } : {});
      },
    });

    const ack = await client.connect();
    await Promise.all(inflight);
    expect(spawns).toBe(2);
    expect(ack.daemonVersion).toBe(CLI_VERSION);
    client.close();
  });

  it('does not shut down a stale daemon this process did not spawn', async () => {
    const { socketPath } = layout(home);
    await startOwned({ version: '0.1.0' });
    let spawns = 0;
    const client = new DaemonClient({
      socketPath,
      autoStart: true,
      spawnDaemon: () => {
        spawns += 1;
      },
    });

    const error = await client.connect().then(
      () => {
        throw new Error('expected a stale daemon error');
      },
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(StaleDaemonError);
    expect(error).toBeInstanceOf(DaemonConnectionError);
    expect((error as StaleDaemonError).message).toContain('daemon 0.1.0');
    expect((error as StaleDaemonError).message).toContain(`cli ${CLI_VERSION}`);
    expect((error as StaleDaemonError).message).toContain(RESTART_DAEMON_HINT);
    expect(spawns).toBe(0);
    expect(await isSocketReachable(socketPath)).toBe(true);
  });

  it('reports a clear error when the spawned daemon ignores shutdown', async () => {
    const { socketPath } = layout(home);
    let spawns = 0;
    const client = new DaemonClient({
      socketPath,
      autoStart: true,
      startTimeoutMs: 400,
      spawnDaemon: () => {
        spawns += 1;
        const server = net.createServer((connection) => {
          const decoder = new NdjsonDecoder();
          connection.on('data', (chunk: Buffer) => {
            let messages: unknown[];
            try {
              messages = decoder.push(chunk);
            } catch {
              connection.destroy();
              return;
            }
            for (const message of messages) {
              if (!isRecord(message) || message['type'] !== 'hello') {
                continue;
              }
              connection.write(
                encodeNdjson({
                  v: 1,
                  id: message['id'],
                  type: 'hello_ack',
                  protocolVersion: 1,
                  sessionId: 'sess_fake',
                  killSwitchActive: false,
                }),
              );
            }
          });
        });
        fake = server;
        server.listen(socketPath);
      },
    });

    const error = await client.connect().then(
      () => {
        throw new Error('expected restart to fail');
      },
      (cause: unknown) => cause,
    );
    expect(error).toBeInstanceOf(StaleDaemonError);
    const message = (error as StaleDaemonError).message;
    expect(message).toContain('could not restart');
    expect(message).toContain('no version');
    expect(message).toContain('did not shut down');
    expect(message).toContain(RESTART_DAEMON_HINT);
    expect(spawns).toBe(1);
    expect(await isSocketReachable(socketPath)).toBe(true);
  });

  it('does not restart a second stale daemon in the same process', async () => {
    const { socketPath } = layout(home);
    let firstSpawns = 0;
    const first = new DaemonClient({
      socketPath,
      autoStart: true,
      startTimeoutMs: 3000,
      spawnDaemon: () => {
        firstSpawns += 1;
        void startOwned(firstSpawns === 1 ? { version: '0.1.0' } : {});
      },
    });
    expect((await first.connect()).daemonVersion).toBe(CLI_VERSION);
    first.close();
    await Promise.all(inflight);
    await Promise.all(daemons.map((daemon) => daemon.stop()));
    daemons.length = 0;

    let secondSpawns = 0;
    const second = new DaemonClient({
      socketPath,
      autoStart: true,
      startTimeoutMs: 3000,
      spawnDaemon: () => {
        secondSpawns += 1;
        void startOwned({ version: '0.1.0' });
      },
    });
    const error = await second.connect().then(
      () => {
        throw new Error('expected the restart guard to refuse a second replacement');
      },
      (cause: unknown) => cause,
    );
    await Promise.allSettled(inflight);
    expect(error).toBeInstanceOf(StaleDaemonError);
    expect(firstSpawns).toBe(2);
    expect(secondSpawns).toBe(1);
    expect(await isSocketReachable(socketPath)).toBe(true);
  });

  it('refuses shutdown from a host connection', async () => {
    const { socketPath } = layout(home);
    await startOwned();
    const messages: Record<string, unknown>[] = [];
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(socketPath);
      const decoder = new NdjsonDecoder();
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('timed out waiting for the shutdown refusal'));
      }, 2000);
      socket.on('data', (chunk: Buffer) => {
        for (const message of decoder.push(chunk)) {
          if (!isRecord(message)) {
            continue;
          }
          messages.push(message);
          if (message['type'] === 'hello_ack') {
            socket.write(encodeNdjson({ v: 1, id: 'sd1', type: 'shutdown' }));
          }
          if (message['type'] === 'tool_result') {
            clearTimeout(timer);
            socket.end();
            resolve();
          }
        }
      });
      socket.on('error', (cause) => {
        clearTimeout(timer);
        reject(cause);
      });
      socket.on('connect', () => {
        socket.write(
          encodeNdjson({
            v: 1,
            id: 'h1',
            type: 'hello',
            role: 'host',
            protocolVersion: 1,
            browser: 'chrome',
            profile: 'Default',
          }),
        );
      });
    });

    expect(messages.some((message) => message['type'] === 'shutdown_ack')).toBe(false);
    const refusal = messages.find((message) => message['type'] === 'tool_result');
    expect(refusal?.['ok']).toBe(false);
    expect(JSON.stringify(refusal)).toContain('local client');
    expect(await isSocketReachable(socketPath)).toBe(true);
  });
});

describe('doctor daemon version', () => {
  function doctorOutput(extra: Parameters<typeof runDoctor>[0] = {}): Promise<{
    text: string;
    report: Awaited<ReturnType<typeof runDoctor>>;
  }> {
    const lines: string[] = [];
    return runDoctor({
      homeDir: home,
      socketPath: layout(home).socketPath,
      platform: 'darwin',
      yes: true,
      stdout: (text) => {
        lines.push(text);
      },
      stderr: () => undefined,
      ...extra,
    }).then((report) => ({ text: lines.join(''), report }));
  }

  it('prints the cli version and the daemon version, and flags a mismatch', async () => {
    await startOwned({ version: '0.1.0', startedAt: 1_700_000_000_000 });
    const { text, report } = await doctorOutput();
    const check = report.checks.find((entry) => entry.name === 'daemon-version');
    expect(check?.status).toBe('WARN');
    expect(check?.detail).toContain(`cli ${CLI_VERSION}`);
    expect(check?.detail).toContain('daemon 0.1.0');
    expect(check?.detail).toContain('startedAt 1700000000000');
    expect(text).toContain(`cli ${CLI_VERSION}`);
    expect(text).toContain('daemon 0.1.0');
    expect(text).toContain(RESTART_DAEMON_HINT);
  });

  it('prints a match when both versions are the current build', async () => {
    await startOwned({ startedAt: 1_700_000_000_000 });
    const { text, report } = await doctorOutput();
    const check = report.checks.find((entry) => entry.name === 'daemon-version');
    expect(check?.status).toBe('PASS');
    expect(check?.detail).toContain(`cli ${CLI_VERSION}, daemon ${CLI_VERSION}`);
    expect(text).toContain(`daemon ${CLI_VERSION}`);
  });

  it('doctor --restart replaces a stale broker with the current build', async () => {
    await startOwned({ version: '0.1.0' });
    let spawns = 0;
    const { text, report } = await doctorOutput({
      restartDaemon: true,
      spawnDaemon: () => {
        spawns += 1;
        void startOwned({});
      },
    });
    await Promise.all(inflight);
    const version = report.checks.find((entry) => entry.name === 'daemon-version');
    const restart = report.checks.find((entry) => entry.name === 'daemon-restart');
    expect(restart?.status).toBe('PASS');
    expect(version?.status).toBe('PASS');
    expect(version?.detail).toContain(`cli ${CLI_VERSION}, daemon ${CLI_VERSION}`);
    expect(text).toContain(`cli ${CLI_VERSION}`);
    expect(text).toContain(`daemon ${CLI_VERSION}`);
    expect(spawns).toBe(1);
  });

  it('doctor --restart signals a broker that does not understand shutdown', async () => {
    const { socketPath, pidPath } = layout(home);
    const childSource = `
      const net = require('net');
      const sock = process.env.TABPILOT_TEST_SOCK;
      if (!sock) process.exit(2);
      const nl = String.fromCharCode(10);
      const server = net.createServer((socket) => {
        let buf = '';
        socket.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let cut = buf.indexOf(nl);
          while (cut !== -1) {
            const line = buf.slice(0, cut);
            buf = buf.slice(cut + 1);
            cut = buf.indexOf(nl);
            if (line.trim() === '') continue;
            let msg;
            try { msg = JSON.parse(line); } catch (err) { continue; }
            if (msg && msg.type === 'hello') {
              socket.write(JSON.stringify({
                v: 1,
                id: msg.id,
                type: 'hello_ack',
                protocolVersion: 1,
                sessionId: 'sess_old',
                killSwitchActive: false
              }) + nl);
            }
          }
        });
      });
      server.listen(sock);
    `;
    child = spawn(process.execPath, ['-e', childSource], {
      env: { ...process.env, TABPILOT_TEST_SOCK: socketPath },
      stdio: 'ignore',
    });
    fs.writeFileSync(pidPath, `${child.pid}\n`);
    await waitUntilOpen(socketPath);

    let spawns = 0;
    const { report } = await doctorOutput({
      restartDaemon: true,
      spawnDaemon: () => {
        spawns += 1;
        void startOwned({});
      },
    });
    await Promise.all(inflight);

    const restart = report.checks.find((entry) => entry.name === 'daemon-restart');
    const version = report.checks.find((entry) => entry.name === 'daemon-version');
    expect(restart?.status).toBe('PASS');
    expect(version?.status).toBe('PASS');
    expect(version?.detail).toContain(`cli ${CLI_VERSION}, daemon ${CLI_VERSION}`);
    expect(spawns).toBe(1);
    await new Promise<void>((resolve, reject) => {
      if (child === undefined) {
        reject(new Error('missing child'));
        return;
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error('stale broker process is still running'));
      }, 2000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });

  it('doctor --help mentions --restart', async () => {
    let text = '';
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      text += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await main(['doctor', '--help'])).toBe(0);
    } finally {
      process.stdout.write = write;
    }
    expect(text).toContain('--restart');
  });
});

describe('stored payloads', () => {
  it('are deleted once expired, including those of an earlier daemon', async () => {
    const dir = path.join(home, 'payloads');
    fs.mkdirSync(dir, { recursive: true });
    const write = (name: string, expiresAt: number): string => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, JSON.stringify({ expiresAt, data: 'x', meta: {} }));
      return file;
    };
    const old = write('tp_00000001.json', Date.now() - 1000);
    const fresh = write('tp_00000002.json', Date.now() + 60_000);
    await startOwned({ payloadSweepMs: 20 });
    await delay(200);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });
});
