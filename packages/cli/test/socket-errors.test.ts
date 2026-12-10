/**
 * Connect failures must keep their errno. A sandbox EPERM/EACCES is not
 * "no daemon listening", and it must not spawn a second daemon or unlink the
 * socket the running daemon still owns.
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { TabPilotErrorCode } from '@tabpilot/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runToolCli } from '../src/cli-tools.js';
import { DaemonClient, DaemonConnectionError } from '../src/client.js';
import { TabPilotDaemon } from '../src/daemon.js';

const { connectMock, spawnMock } = vi.hoisted(() => ({
  connectMock: vi.fn(),
  spawnMock: vi.fn(() => ({ unref: (): void => undefined })),
}));

vi.mock('node:net', async () => {
  const actual = await vi.importActual<typeof import('node:net')>('node:net');
  const mocked = { ...actual, connect: connectMock };
  return { ...mocked, default: mocked };
});

vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return { ...actual, spawn: spawnMock, default: { ...actual, spawn: spawnMock } };
});

const SOCKET_PATH = '/tmp/tabpilot-socket-error-test.sock';

function permissionMessage(socketPath: string): string {
  return `permission denied connecting to the TabPilot daemon socket ${socketPath} — the agent sandbox may block Unix sockets; rerun with sandbox escalation / network access`;
}

function absentMessage(socketPath: string): string {
  return `no daemon listening on ${socketPath} — start it with "tabpilot daemon" and retry`;
}

function failingSocket(errno: string, message?: string): net.Socket {
  const socket = new EventEmitter() as net.Socket;
  const fail = Object.assign(new Error(message ?? `connect ${errno} ${SOCKET_PATH}`), {
    code: errno,
  });
  socket.destroy = (): net.Socket => socket;
  socket.setTimeout = (): net.Socket => socket;
  socket.setNoDelay = (): net.Socket => socket;
  process.nextTick(() => {
    socket.emit('error', fail);
  });
  return socket;
}

describe('daemon socket probe errors', () => {
  afterEach(() => {
    connectMock.mockReset();
    spawnMock.mockClear();
    delete process.env['TABPILOT_HOME'];
  });

  it.each([
    ['EPERM', TabPilotErrorCode.PERMISSION_DENIED, false],
    ['EACCES', TabPilotErrorCode.PERMISSION_DENIED, false],
    ['ENOENT', TabPilotErrorCode.DAEMON_UNREACHABLE, true],
    ['ECONNREFUSED', TabPilotErrorCode.DAEMON_UNREACHABLE, true],
  ] as const)(
    'callTool maps %s and spawns only when the daemon is absent',
    async (errno, code, shouldSpawn) => {
      connectMock.mockImplementation(() => failingSocket(errno));
      const client = new DaemonClient({
        socketPath: SOCKET_PATH,
        autoStart: true,
        startTimeoutMs: 0,
      });

      const result = await client.callTool('tabs_context', {});
      client.close();

      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe(code);
      if (code === TabPilotErrorCode.PERMISSION_DENIED) {
        expect(result.error?.message).toBe(permissionMessage(SOCKET_PATH));
        expect(result.error?.nextStep).toBe('rerun with sandbox escalation / network access');
      } else {
        expect(result.error?.message).toBe(absentMessage(SOCKET_PATH));
        expect(result.error?.nextStep).toBe('start it with "tabpilot daemon"');
      }
      expect(spawn).toHaveBeenCalledTimes(shouldSpawn ? 1 : 0);
      expect(spawnMock).toHaveBeenCalledTimes(shouldSpawn ? 1 : 0);
    },
  );

  it('includes the errno for connect failures other than absence or permission', async () => {
    connectMock.mockImplementation(() => failingSocket('ENOTSOCK', 'connect ENOTSOCK /tmp/x'));
    const client = new DaemonClient({
      socketPath: SOCKET_PATH,
      autoStart: true,
      startTimeoutMs: 0,
    });

    const result = await client.callTool('tabs_context', {});
    client.close();

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(TabPilotErrorCode.DAEMON_UNREACHABLE);
    expect(result.error?.message).toBe(
      `cannot connect to the TabPilot daemon socket ${SOCKET_PATH} (ENOTSOCK): connect ENOTSOCK /tmp/x`,
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('CLI prints PERMISSION_DENIED instead of INTERNAL_ERROR and does not spawn', async () => {
    connectMock.mockImplementation(() => failingSocket('EPERM'));
    const lines: string[] = [];

    const exit = await runToolCli('tabs_context', [], {
      socketPath: SOCKET_PATH,
      autoStart: true,
      startTimeoutMs: 0,
      stdout: (text) => {
        lines.push(text);
      },
    });

    expect(exit).toBe(1);
    expect(JSON.parse(lines.join(''))).toEqual({
      ok: false,
      error: {
        code: TabPilotErrorCode.PERMISSION_DENIED,
        message: permissionMessage(SOCKET_PATH),
        nextStep: 'rerun with sandbox escalation / network access',
      },
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('CLI prints DAEMON_UNREACHABLE when nothing is listening', async () => {
    connectMock.mockImplementation(() => failingSocket('ECONNREFUSED'));
    const lines: string[] = [];

    const exit = await runToolCli('tabs_context', [], {
      socketPath: SOCKET_PATH,
      autoStart: true,
      startTimeoutMs: 0,
      stdout: (text) => {
        lines.push(text);
      },
    });

    expect(exit).toBe(1);
    expect(JSON.parse(lines.join(''))).toEqual({
      ok: false,
      error: {
        code: TabPilotErrorCode.DAEMON_UNREACHABLE,
        message: absentMessage(SOCKET_PATH),
        nextStep: 'start it with "tabpilot daemon"',
      },
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('does not delete a socket file when connect is EPERM', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-socket-eperm-'));
    process.env['TABPILOT_HOME'] = home;
    const socketPath = path.join(home, 'run.sock');
    fs.writeFileSync(socketPath, '');
    connectMock.mockImplementation(() => failingSocket('EPERM', `connect EPERM ${socketPath}`));

    const daemon = new TabPilotDaemon({ socketPath });
    const started = daemon.start();
    await expect(started).rejects.toBeInstanceOf(DaemonConnectionError);
    await expect(started).rejects.toMatchObject({
      code: TabPilotErrorCode.PERMISSION_DENIED,
      message: permissionMessage(socketPath),
    });
    expect(fs.existsSync(socketPath)).toBe(true);

    await daemon.stop();
    expect(fs.existsSync(socketPath)).toBe(true);
    expect(spawnMock).not.toHaveBeenCalled();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('still replaces a stale socket when connect is refused', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-socket-stale-'));
    process.env['TABPILOT_HOME'] = home;
    const socketPath = path.join(home, 'run.sock');
    fs.writeFileSync(socketPath, 'stale');
    connectMock.mockImplementationOnce(() => failingSocket('ECONNREFUSED'));

    const daemon = new TabPilotDaemon({ socketPath });
    try {
      await daemon.start();
      expect(fs.statSync(socketPath).isSocket()).toBe(true);
    } finally {
      await daemon.stop();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
