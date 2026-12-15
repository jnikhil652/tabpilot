/**
 * Filesystem locations for the TabPilot daemon, native host and CLI.
 *
 * Everything lives under `~/.tabpilot` unless `TABPILOT_HOME` points somewhere
 * else (tests use a temp directory). The functions read the environment on every
 * call so a test can change `TABPILOT_HOME` between cases without reloading the
 * module.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Environment variable that overrides the base directory. */
export const TABPILOT_HOME_ENV = 'TABPILOT_HOME';

/** Private directory holding the socket, pid file, audit log and payloads. */
export function getTabPilotHome(): string {
  const override = process.env[TABPILOT_HOME_ENV];
  if (typeof override === 'string' && override.trim() !== '') {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.tabpilot');
}

/** Unix domain socket the daemon listens on. */
export function getSocketPath(): string {
  return path.join(getTabPilotHome(), 'run.sock');
}

/** Pid file written while the daemon runs. */
export function getPidPath(): string {
  return path.join(getTabPilotHome(), 'daemon.pid');
}

/** Directory with one `YYYY-MM-DD.jsonl` audit file per day. */
export function getAuditDir(): string {
  return path.join(getTabPilotHome(), 'audit');
}

/** Directory with one `<handle>.json` file per stored large payload. */
export function getPayloadsDir(): string {
  return path.join(getTabPilotHome(), 'payloads');
}

/** Directory with one `<sessionId>.jsonl` action journal per session. */
export function getRunsDir(): string {
  return path.join(getTabPilotHome(), 'runs');
}

/** User configuration file (blocklists, approval grants, preferences). */
export function getConfigPath(): string {
  return path.join(getTabPilotHome(), 'config.json');
}

/**
 * Create `dir` if needed and make it owner-only (`0o700`). `mkdirSync`'s mode is
 * masked by the umask, so the explicit `chmodSync` is what actually guarantees
 * the permissions.
 */
export function ensurePrivateDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}
