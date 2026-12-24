/**
 * `tabpilot install | uninstall | doctor`.
 *
 * Default install is Skill + CLI. It does three things, idempotently:
 *
 *  1. puts a launcher and the native-messaging wrapper under `~/.tabpilot/bin`
 *  2. writes `com.tabpilot.host.json` into every Chromium browser it finds
 *  3. copies the shared TabPilot skill, runs `agents-sync` and links it for Claude Code
 *
 * MCP config merges are opt-in (`mcp: true` / `tabpilot install --mcp`). When
 * they run, they never overwrite an unrelated agent setting.
 *
 * Every path, the platform, the exec helper and the output streams are
 * injectable, so the whole installer can be tested inside a temp home directory.
 */

import { execFile as nodeExecFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DaemonClient,
  type DaemonSpawner,
  ensureDaemonRunning,
  isSocketReachable,
  RESTART_DAEMON_HINT,
  resolveCliEntry,
  shutdownDaemon,
  StaleDaemonError,
  waitUntilDaemonDown,
} from './client.js';
import { standaloneBinary } from './binary.js';
import { CLI_VERSION } from './version.js';

export const NATIVE_HOST_NAME = 'com.tabpilot.host';
export const NATIVE_HOST_DESCRIPTION = 'TabPilot local browser bridge';
export const MCP_SERVER_KEY = 'tabpilot';
/** TabPilot's id on the Chrome Web Store. Every install allows it. */
export const STORE_EXTENSION_ID = 'clihpjgdelefjabkhiknedanoimjjoda';
/**
 * Placeholder that installs before 0.9.1 wrote when no id was given. It is only
 * recognised so a reinstall can drop it. An unpacked copy still needs
 * `extensionId` (or `TABPILOT_EXTENSION_ID`), because Chrome derives its id from
 * the folder path.
 */
export const DEFAULT_EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';

export type InstallActionStatus =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'would-create'
  | 'would-update'
  | 'removed'
  | 'would-remove'
  | 'skipped'
  | 'error';

export interface InstallAction {
  kind: string;
  path: string;
  status: InstallActionStatus;
  detail?: string;
}

export interface InstallDiff {
  path: string;
  diff: string;
}

export interface InstallReport {
  dryRun: boolean;
  actions: InstallAction[];
  diffs: InstallDiff[];
  warnings: string[];
  errors: string[];
}

export type ExecFileResult = { stdout: string; stderr: string };

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv },
) => Promise<ExecFileResult>;

export interface InstallerOptions {
  /** Defaults to `os.homedir()`. */
  homeDir?: string;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform | string;
  /** Inject a fake exec helper in tests. */
  execFile?: ExecFileFn;
  dryRun?: boolean;
  yes?: boolean;
  /** Chrome extension id for `allowed_origins`. */
  extensionId?: string;
  /** Path agents should run. Defaults to `<home>/.tabpilot/bin/tabpilot`. */
  binPath?: string;
  /** JS entry the launcher runs. Defaults to the current CLI entry. */
  cliEntry?: string;
  /** Node executable for the launcher. Defaults to `process.execPath`. */
  nodePath?: string;
  /** Copy this existing binary instead of writing a Node launcher. */
  sourceBin?: string;
  /** Explicit skill file, mainly for tests and packaging. */
  skillSourcePath?: string;
  /** Optional repo root to find `skills/tabpilot/SKILL.md`. */
  repoRoot?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  env?: NodeJS.ProcessEnv;
  /** Override the daemon socket doctor probes. */
  socketPath?: string;
  /** For tests: replace the interactive confirmation. */
  confirm?: (question: string) => Promise<boolean>;
  /** Doctor may connect to an already-running daemon. Default false. */
  autoStartDaemon?: boolean;
  /** `tabpilot doctor --restart`: replace the broker, then run the checks. */
  restartDaemon?: boolean;
  /** Test hook for the daemon `doctor --restart` spawns. */
  spawnDaemon?: DaemonSpawner;
  /**
   * Also merge `tabpilot mcp` into detected agent configs.
   * Default false: Skill + CLI, no MCP edits.
   */
  mcp?: boolean;
}

export interface ResolvedInstallerOptions {
  homeDir: string;
  platform: string;
  dryRun: boolean;
  yes: boolean;
  /** Ids given for this run. Empty means keep the ids already installed. */
  extensionIds: string[];
  binPath: string;
  cliEntry: string;
  nodePath: string;
  sourceBin?: string;
  skillSourcePath?: string;
  repoRoot?: string;
  socketPath: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  execFile: ExecFileFn;
  confirm: (question: string) => Promise<boolean>;
  autoStartDaemon: boolean;
  mcp: boolean;
  restartDaemon: boolean;
  spawnDaemon?: DaemonSpawner;
}

interface BrowserSpec {
  browser: string;
  darwin: string;
  linux: string;
  windows: string;
}

const BROWSERS: readonly BrowserSpec[] = [
  { browser: 'chrome', darwin: 'Google/Chrome', linux: 'google-chrome', windows: 'Google/Chrome/User Data' },
  {
    browser: 'chrome-beta',
    darwin: 'Google/Chrome Beta',
    linux: 'google-chrome-beta',
    windows: 'Google/Chrome Beta/User Data',
  },
  {
    browser: 'chrome-canary',
    darwin: 'Google/Chrome Canary',
    linux: 'google-chrome-unstable',
    windows: 'Google/Chrome SxS/User Data',
  },
  { browser: 'chromium', darwin: 'Chromium', linux: 'chromium', windows: 'Chromium/User Data' },
  {
    browser: 'brave',
    darwin: 'BraveSoftware/Brave-Browser',
    linux: 'BraveSoftware/Brave-Browser',
    windows: 'BraveSoftware/Brave-Browser/User Data',
  },
  { browser: 'edge', darwin: 'Microsoft Edge', linux: 'microsoft-edge', windows: 'Microsoft/Edge/User Data' },
  { browser: 'arc', darwin: 'Arc', linux: 'Arc', windows: 'Arc/User Data' },
  { browser: 'vivaldi', darwin: 'Vivaldi', linux: 'vivaldi', windows: 'Vivaldi/User Data' },
  { browser: 'dia', darwin: 'Dia', linux: 'dia', windows: 'Dia/User Data' },
  { browser: 'comet', darwin: 'Comet', linux: 'comet', windows: 'Comet/User Data' },
];

type JsonPath = readonly string[];

interface AgentSpec {
  id: string;
  label: string;
  kind: 'json' | 'toml';
  /** Path to the config file. */
  configPath: (home: string, platform: string) => string;
  /** Directory whose presence means the agent is installed. */
  detectDir: (home: string, platform: string) => string;
  /** Extra file that also counts as detection. */
  detectFile?: (home: string, platform: string) => string;
  /** JSON path; unused for TOML. */
  keys?: JsonPath;
  /** The value to merge (or expect) for this agent. */
  entry: (binPath: string) => unknown;
}

function appSupport(home: string, platform: string, relative: string): string {
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', relative);
  }
  if (platform === 'win32') {
    return path.join(home, 'AppData', 'Roaming', relative);
  }
  return path.join(home, '.config', relative);
}

function browserRoot(home: string, platform: string, spec: BrowserSpec): string {
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', spec.darwin);
  }
  if (platform === 'win32') {
    return path.join(home, 'AppData', 'Local', spec.windows);
  }
  return path.join(home, '.config', spec.linux);
}

function nativeMessagingDir(home: string, platform: string, spec: BrowserSpec): string {
  if (platform === 'win32') {
    return path.join(home, '.tabpilot', 'native-messaging');
  }
  return path.join(browserRoot(home, platform, spec), 'NativeMessagingHosts');
}

const claudeConfigPath = (home: string): string => path.join(home, '.claude.json');

const AGENTS: readonly AgentSpec[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    kind: 'json',
    configPath: claudeConfigPath,
    detectDir: (home) => path.join(home, '.claude'),
    detectFile: claudeConfigPath,
    keys: ['mcpServers', MCP_SERVER_KEY],
    entry: (binPath) => ({ command: binPath, args: ['mcp'] }),
  },
  {
    id: 'codex',
    label: 'Codex',
    kind: 'toml',
    configPath: (home) => path.join(home, '.codex', 'config.toml'),
    detectDir: (home) => path.join(home, '.codex'),
    entry: (binPath) => ({ command: binPath, args: ['mcp'] }),
  },
  {
    id: 'cursor',
    label: 'Cursor',
    kind: 'json',
    configPath: (home) => path.join(home, '.cursor', 'mcp.json'),
    detectDir: (home) => path.join(home, '.cursor'),
    keys: ['mcpServers', MCP_SERVER_KEY],
    entry: (binPath) => ({ command: binPath, args: ['mcp'] }),
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    kind: 'json',
    configPath: (home) => path.join(home, '.config', 'opencode', 'opencode.json'),
    detectDir: (home) => path.join(home, '.config', 'opencode'),
    keys: ['mcp', MCP_SERVER_KEY],
    entry: (binPath) => ({ type: 'local', command: [binPath, 'mcp'], enabled: true }),
  },
  {
    id: 'gemini',
    label: 'Antigravity / Gemini CLI',
    kind: 'json',
    configPath: (home) => path.join(home, '.gemini', 'settings.json'),
    detectDir: (home) => path.join(home, '.gemini'),
    keys: ['mcpServers', MCP_SERVER_KEY],
    entry: (binPath) => ({ command: binPath, args: ['mcp'] }),
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    kind: 'json',
    configPath: (home) => path.join(home, '.codeium', 'windsurf', 'mcp_config.json'),
    detectDir: (home) => path.join(home, '.codeium', 'windsurf'),
    keys: ['mcpServers', MCP_SERVER_KEY],
    entry: (binPath) => ({ command: binPath, args: ['mcp'] }),
  },
  {
    id: 'cline',
    label: 'Cline',
    kind: 'json',
    configPath: (home, platform) =>
      appSupport(
        home,
        platform,
        path.join(
          'Code',
          'User',
          'globalStorage',
          'saoudrizwan.claude-dev',
          'settings',
          'cline_mcp_settings.json',
        ),
      ),
    detectDir: (home, platform) => appSupport(home, platform, path.join('Code', 'User')),
    keys: ['mcpServers', MCP_SERVER_KEY],
    entry: (binPath) => ({ command: binPath, args: ['mcp'] }),
  },
  {
    id: 'vscode',
    label: 'VS Code',
    kind: 'json',
    configPath: (home, platform) => appSupport(home, platform, path.join('Code', 'User', 'mcp.json')),
    detectDir: (home, platform) => appSupport(home, platform, path.join('Code', 'User')),
    keys: ['servers', MCP_SERVER_KEY],
    entry: (binPath) => ({ type: 'stdio', command: binPath, args: ['mcp'] }),
  },
];

function defaultExecFile(
  file: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv },
): Promise<ExecFileResult> {
  return new Promise<ExecFileResult>((resolve, reject) => {
    nodeExecFile(
      file,
      [...args],
      options?.env === undefined ? {} : { env: options.env },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

async function defaultConfirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return true;
  }
  const readline = await import('node:readline/promises');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`${question} [Y/n] `)).trim().toLowerCase();
    return answer === '' || answer === 'y' || answer === 'yes';
  } finally {
    rl.close();
  }
}

/** Fill in every option once so the install steps only deal with real paths. */
export function resolveInstallerOptions(options: InstallerOptions = {}): ResolvedInstallerOptions {
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const tabpilotDir = path.join(homeDir, '.tabpilot');
  const requestedIds = (options.extensionId ?? env['TABPILOT_EXTENSION_ID'] ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '');
  const badId = requestedIds.find((id) => !/^[a-p]{32}$/.test(id));
  if (badId !== undefined) {
    throw new Error(`"${badId}" is not an extension id — copy the 32 letters from chrome://extensions`);
  }
  // A standalone binary installs a copy of itself instead of a Node launcher.
  const sourceBin =
    options.sourceBin ?? (standaloneBinary() === undefined ? undefined : process.execPath);

  return {
    homeDir,
    platform,
    dryRun: options.dryRun ?? false,
    yes: options.yes ?? false,
    extensionIds: requestedIds,
    binPath: path.resolve(options.binPath ?? path.join(tabpilotDir, 'bin', 'tabpilot')),
    cliEntry: path.resolve(options.cliEntry ?? resolveCliEntry()),
    nodePath: options.nodePath ?? process.execPath,
    ...(sourceBin === undefined ? {} : { sourceBin: path.resolve(sourceBin) }),
    ...(options.skillSourcePath === undefined
      ? {}
      : { skillSourcePath: path.resolve(options.skillSourcePath) }),
    ...(options.repoRoot === undefined ? {} : { repoRoot: path.resolve(options.repoRoot) }),
    socketPath: path.resolve(options.socketPath ?? path.join(tabpilotDir, 'run.sock')),
    stdout: options.stdout ?? ((text: string): void => void process.stdout.write(text)),
    stderr: options.stderr ?? ((text: string): void => void process.stderr.write(text)),
    env,
    execFile: options.execFile ?? defaultExecFile,
    confirm: options.confirm ?? defaultConfirm,
    autoStartDaemon: options.autoStartDaemon ?? false,
    mcp: options.mcp ?? false,
    restartDaemon: options.restartDaemon ?? false,
    ...(options.spawnDaemon === undefined ? {} : { spawnDaemon: options.spawnDaemon }),
  };
}

function newReport(dryRun: boolean): InstallReport {
  return { dryRun, actions: [], diffs: [], warnings: [], errors: [] };
}

function action(
  report: InstallReport,
  kind: string,
  filePath: string,
  status: InstallActionStatus,
  detail?: string,
): void {
  report.actions.push(
    detail === undefined ? { kind, path: filePath, status } : { kind, path: filePath, status, detail },
  );
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).toSorted();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function deepEqual(left: unknown, right: unknown): boolean {
  return stableStringify(left) === stableStringify(right);
}

/** Minimal line diff: enough to show what install would add or remove. */
export function lineDiff(before: string, after: string): string {
  const beforeLines = before === '' ? [] : before.split('\n');
  const afterLines = after === '' ? [] : after.split('\n');
  const beforeSet = new Set(beforeLines);
  const afterSet = new Set(afterLines);

  const lines: string[] = [];
  for (const line of beforeLines) {
    if (!afterSet.has(line)) {
      lines.push(`- ${line}`);
    }
  }
  for (const line of afterLines) {
    if (!beforeSet.has(line)) {
      lines.push(`+ ${line}`);
    }
  }
  return lines.join('\n');
}

function readText(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Write `filePath` only when the content changes. Reports what happened, and
 * records a diff for a human to review before a real write.
 */
function writeManagedFile(
  report: InstallReport,
  kind: string,
  filePath: string,
  content: string,
  mode?: number,
): boolean {
  const current = readText(filePath);
  if (current === content) {
    action(report, kind, filePath, 'unchanged');
    return false;
  }

  const diff = lineDiff(current ?? '', content);
  // A new file is listed by name; only changes to an existing file need a diff.
  if (diff !== '' && (current !== undefined || report.dryRun)) {
    report.diffs.push({ path: filePath, diff });
  }

  if (report.dryRun) {
    action(
      report,
      kind,
      filePath,
      current === undefined ? 'would-create' : 'would-update',
    );
    return true;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, {
    encoding: 'utf8',
    ...(mode === undefined ? {} : { mode }),
  });
  if (mode !== undefined) {
    fs.chmodSync(filePath, mode);
  }
  action(report, kind, filePath, current === undefined ? 'created' : 'updated');
  return true;
}

function removeManagedFile(
  report: InstallReport,
  kind: string,
  filePath: string,
): boolean {
  if (!fs.existsSync(filePath)) {
    return false;
  }
  if (report.dryRun) {
    action(report, kind, filePath, 'would-remove');
    return true;
  }
  fs.rmSync(filePath, { force: true });
  action(report, kind, filePath, 'removed');
  return true;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function launcherScript(nodePath: string, cliEntry: string): string {
  return `#!/bin/sh\nexec ${shellQuote(nodePath)} ${shellQuote(cliEntry)} "$@"\n`;
}

function hostWrapperScript(binPath: string): string {
  return `#!/bin/sh\nexec ${shellQuote(binPath)} host\n`;
}

function installBinary(
  ctx: ResolvedInstallerOptions,
  report: InstallReport,
): void {
  const binDir = path.dirname(ctx.binPath);
  const wrapperPath = path.join(binDir, 'tabpilot-host');
  const nodeLauncher = launcherScript(ctx.nodePath, ctx.cliEntry);

  const source = ctx.sourceBin;
  if (source !== undefined && fs.existsSync(source)) {
    const current = fs.existsSync(ctx.binPath) ? fs.readFileSync(ctx.binPath) : undefined;
    const desired = fs.readFileSync(source);
    if (current !== undefined && current.equals(desired)) {
      action(report, 'binary', ctx.binPath, 'unchanged');
    } else if (report.dryRun) {
      action(
        report,
        'binary',
        ctx.binPath,
        current === undefined ? 'would-create' : 'would-update',
      );
    } else {
      fs.mkdirSync(binDir, { recursive: true });
      // Replace rather than overwrite: a running daemon may be executing this file.
      fs.rmSync(ctx.binPath, { force: true });
      fs.copyFileSync(source, ctx.binPath);
      fs.chmodSync(ctx.binPath, 0o755);
      action(report, 'binary', ctx.binPath, current === undefined ? 'created' : 'updated');
    }
  } else if (!fs.existsSync(ctx.binPath)) {
    writeManagedFile(report, 'binary', ctx.binPath, nodeLauncher, 0o755);
  } else {
    action(report, 'binary', ctx.binPath, 'unchanged');
  }

  writeManagedFile(report, 'native-host-wrapper', wrapperPath, hostWrapperScript(ctx.binPath), 0o755);

  const linkPath = path.join(ctx.homeDir, '.local', 'bin', 'tabpilot');
  let linkExists = false;
  try {
    const stat = fs.lstatSync(linkPath);
    if (!stat.isSymbolicLink()) {
      report.warnings.push(`${linkPath} exists and is not a TabPilot symlink; leaving it alone`);
      return;
    }
    if (fs.readlinkSync(linkPath) === ctx.binPath) {
      action(report, 'path-link', linkPath, 'unchanged');
      return;
    }
    linkExists = true;
  } catch {
    // Missing: create it below.
  }

  if (report.dryRun) {
    action(report, 'path-link', linkPath, linkExists ? 'would-update' : 'would-create');
    return;
  }
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  if (linkExists) {
    fs.rmSync(linkPath, { force: true });
  }
  fs.symlinkSync(ctx.binPath, linkPath);
  action(report, 'path-link', linkPath, linkExists ? 'updated' : 'created');
}

function detectedBrowsers(
  ctx: ResolvedInstallerOptions,
): Array<{ spec: BrowserSpec; dir: string }> {
  const found: Array<{ spec: BrowserSpec; dir: string }> = [];
  for (const spec of BROWSERS) {
    const root = browserRoot(ctx.homeDir, ctx.platform, spec);
    if (fs.existsSync(root)) {
      found.push({ spec, dir: root });
    }
  }
  return found;
}

/** Real extension ids an installed native-host manifest already allows. */
function installedExtensionIds(manifestPath: string): string[] {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    const origins = Array.isArray(manifest['allowed_origins']) ? manifest['allowed_origins'] : [];
    return origins
      .map(extensionIdFromOrigin)
      .filter((id): id is string => id !== undefined && id !== DEFAULT_EXTENSION_ID);
  } catch {
    return [];
  }
}

function nativeHostManifest(
  ctx: ResolvedInstallerOptions,
  wrapperPath: string,
  manifestPath: string,
): string {
  // Without an explicit id, keep the ones already allowed, so an unpacked copy
  // stays connected. The store extension is always allowed as well.
  const wanted = ctx.extensionIds.length > 0 ? ctx.extensionIds : installedExtensionIds(manifestPath);
  const ids = [...new Set([...wanted, STORE_EXTENSION_ID])];
  return `${JSON.stringify(
    {
      name: NATIVE_HOST_NAME,
      description: NATIVE_HOST_DESCRIPTION,
      path: wrapperPath,
      type: 'stdio',
      allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
    },
    null,
    2,
  )}\n`;
}

function installNativeHosts(
  ctx: ResolvedInstallerOptions,
  report: InstallReport,
): void {
  const wrapperPath = path.join(path.dirname(ctx.binPath), 'tabpilot-host');
  const browsers = detectedBrowsers(ctx);

  if (browsers.length === 0) {
    report.warnings.push(
      'no Chromium browser profiles found — open Chrome (or another Chromium browser) once, then rerun install',
    );
    return;
  }

  for (const { spec, dir } of browsers) {
    if (ctx.platform === 'win32') {
      continue;
    }
    const manifestPath = path.join(dir, 'NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`);
    const manifest = nativeHostManifest(ctx, wrapperPath, manifestPath);
    writeManagedFile(report, `native-host:${spec.browser}`, manifestPath, manifest);
  }

  if (ctx.platform === 'win32') {
    const manifestPath = path.join(ctx.homeDir, '.tabpilot', 'native-messaging', `${NATIVE_HOST_NAME}.json`);
    const manifest = nativeHostManifest(ctx, wrapperPath, manifestPath);
    writeManagedFile(report, 'native-host', manifestPath, manifest);
    for (const { spec } of browsers) {
      action(
        report,
        `native-host-registry:${spec.browser}`,
        manifestPath,
        'skipped',
        'run install once with Chrome closed to register the Windows native host key',
      );
    }
  }
}

function mergeJsonEntry(
  raw: string | undefined,
  keys: JsonPath,
  expected: unknown,
  remove: boolean,
): { content: string; changed: boolean } {
  const base: unknown = raw === undefined || raw.trim() === '' ? {} : (JSON.parse(raw) as unknown);
  if (typeof base !== 'object' || base === null || Array.isArray(base)) {
    throw new Error('config root is not a JSON object; refusing to modify it');
  }

  const root = base as Record<string, unknown>;
  let cursor: Record<string, unknown> = root;
  for (const key of keys.slice(0, -1)) {
    const next = cursor[key];
    if (next === undefined) {
      if (remove) {
        return { content: raw ?? '{}\n', changed: false };
      }
      const created: Record<string, unknown> = {};
      cursor[key] = created;
      cursor = created;
      continue;
    }
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      throw new Error(`"${key}" is not an object; refusing to modify it`);
    }
    cursor = next as Record<string, unknown>;
  }

  const leaf = keys[keys.length - 1];
  if (leaf === undefined) {
    throw new Error('empty config path');
  }
  const current = cursor[leaf];
  const changed = remove ? current !== undefined : !deepEqual(current, expected);

  if (!changed) {
    return { content: raw ?? '{}\n', changed: false };
  }
  if (remove) {
    delete cursor[leaf];
  } else {
    cursor[leaf] = expected;
  }

  return { content: `${JSON.stringify(root, null, 2)}\n`, changed: true };
}

function tomlHeader(name: string): RegExp {
  return new RegExp(`^\\[mcp_servers\\.(?:"${name}"|${name})\\]\\s*$`);
}

function renderTomlSection(binPath: string): string[] {
  return [
    `[mcp_servers.${MCP_SERVER_KEY}]`,
    `command = ${JSON.stringify(binPath)}`,
    `args = ["mcp"]`,
  ];
}

function findTomlSection(
  lines: readonly string[],
  name: string,
): { start: number; end: number } | undefined {
  const header = tomlHeader(name);
  const start = lines.findIndex((line) => header.test(line.trim()));
  if (start === -1) {
    return undefined;
  }
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]?.trim() ?? '';
    if (line.startsWith('[') && line.endsWith(']')) {
      end = index;
      break;
    }
  }
  return { start, end };
}

function mergeTomlSection(
  raw: string | undefined,
  binPath: string,
  remove: boolean,
): { content: string; changed: boolean } {
  const original = raw ?? '';
  const lines = original === '' ? [] : original.split('\n');
  const bounds = findTomlSection(lines, MCP_SERVER_KEY);
  const desired = renderTomlSection(binPath);

  if (remove) {
    if (bounds === undefined) {
      return { content: original, changed: false };
    }
    const next = [...lines.slice(0, bounds.start), ...lines.slice(bounds.end)];
    // Drop one leftover blank separator.
    while (next.length > 0 && next[next.length - 1] === '') {
      next.pop();
    }
    return { content: next.length === 0 ? '' : `${next.join('\n')}\n`, changed: true };
  }

  if (bounds === undefined) {
    const next = [...lines];
    while (next.length > 0 && next[next.length - 1] === '') {
      next.pop();
    }
    if (next.length > 0) {
      next.push('');
    }
    next.push(...desired);
    return { content: `${next.join('\n')}\n`, changed: true };
  }

  const existingBody = lines.slice(bounds.start, bounds.end);
  if (
    existingBody.length === desired.length &&
    existingBody.every((line, index) => line === desired[index])
  ) {
    return { content: original, changed: false };
  }

  const next = [...lines.slice(0, bounds.start), ...desired, ...lines.slice(bounds.end)];
  return { content: `${next.join('\n')}\n`, changed: true };
}

function detectedAgents(ctx: ResolvedInstallerOptions): AgentSpec[] {
  return AGENTS.filter((spec) => {
    if (fs.existsSync(spec.detectDir(ctx.homeDir, ctx.platform))) {
      return true;
    }
    return spec.detectFile !== undefined && fs.existsSync(spec.detectFile(ctx.homeDir, ctx.platform));
  });
}

function installAgentConfigs(
  ctx: ResolvedInstallerOptions,
  report: InstallReport,
): void {
  for (const spec of detectedAgents(ctx)) {
    const filePath = spec.configPath(ctx.homeDir, ctx.platform);
    const current = readText(filePath);
    try {
      if (spec.kind === 'toml') {
        const merged = mergeTomlSection(current, ctx.binPath, false);
        if (merged.changed) {
          writeManagedFile(report, `mcp:${spec.id}`, filePath, merged.content);
        } else {
          action(report, `mcp:${spec.id}`, filePath, 'unchanged');
        }
        continue;
      }

      const keys = spec.keys;
      if (keys === undefined) {
        continue;
      }
      const merged = mergeJsonEntry(current, keys, spec.entry(ctx.binPath), false);
      if (merged.changed) {
        writeManagedFile(report, `mcp:${spec.id}`, filePath, merged.content);
      } else {
        action(report, `mcp:${spec.id}`, filePath, 'unchanged');
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      report.errors.push(`${filePath}: ${message}`);
      action(report, `mcp:${spec.id}`, filePath, 'error', message);
    }
  }
}

function skillSource(ctx: ResolvedInstallerOptions): string | undefined {
  if (ctx.skillSourcePath !== undefined) {
    return fs.existsSync(ctx.skillSourcePath) ? ctx.skillSourcePath : undefined;
  }
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    ...(ctx.repoRoot === undefined ? [] : [path.join(ctx.repoRoot, 'skills', 'tabpilot', 'SKILL.md')]),
    path.join(process.cwd(), 'skills', 'tabpilot', 'SKILL.md'),
    path.resolve(moduleDir, '..', '..', '..', 'skills', 'tabpilot', 'SKILL.md'),
    path.resolve(moduleDir, '..', 'skills', 'tabpilot', 'SKILL.md'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function agentsSyncPath(ctx: ResolvedInstallerOptions): string {
  return path.join(ctx.homeDir, '.agents', 'bin', 'agents-sync');
}

async function syncSkills(
  ctx: ResolvedInstallerOptions,
  report: InstallReport,
): Promise<void> {
  const sync = agentsSyncPath(ctx);
  if (!fs.existsSync(sync)) {
    return;
  }
  if (ctx.dryRun) {
    action(report, 'agents-sync', sync, 'skipped', 'dry run');
    return;
  }
  try {
    await ctx.execFile(sync, [], {
      env: { ...ctx.env, HOME: ctx.homeDir, TABPILOT_HOME: path.join(ctx.homeDir, '.tabpilot') },
    });
    action(report, 'agents-sync', sync, 'updated');
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    report.warnings.push(`agents-sync failed (${message}); run it by hand after install`);
  }
}

/** Claude Code only reads `~/.claude/skills`, so it needs a link to the shared skill. */
function claudeSkillLink(ctx: ResolvedInstallerOptions): { link: string; target: string } {
  return {
    link: path.join(ctx.homeDir, '.claude', 'skills', 'tabpilot'),
    target: path.join(ctx.homeDir, '.agents', 'skills', 'tabpilot'),
  };
}

function linkClaudeSkill(ctx: ResolvedInstallerOptions, report: InstallReport): void {
  if (!fs.existsSync(path.join(ctx.homeDir, '.claude'))) {
    return;
  }
  const { link, target } = claudeSkillLink(ctx);
  // Keep whatever is there, including the user's own copy or another link.
  if (fs.lstatSync(link, { throwIfNoEntry: false }) !== undefined) {
    action(report, 'claude-skill', link, 'unchanged');
    return;
  }
  if (ctx.dryRun) {
    action(report, 'claude-skill', link, 'would-create');
    return;
  }
  try {
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link, ctx.platform === 'win32' ? 'junction' : 'dir');
    action(report, 'claude-skill', link, 'created');
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    report.warnings.push(`cannot link the skill for Claude Code (${message}); link ${link} to ${target}`);
  }
}

async function installSkill(
  ctx: ResolvedInstallerOptions,
  report: InstallReport,
): Promise<void> {
  const embedded = ctx.skillSourcePath === undefined ? standaloneBinary()?.skill : undefined;
  const source = embedded === undefined ? skillSource(ctx) : undefined;
  const destination = path.join(ctx.homeDir, '.agents', 'skills', 'tabpilot', 'SKILL.md');

  if (embedded === undefined && source === undefined) {
    report.warnings.push(
      'skills/tabpilot/SKILL.md not found — skipping the shared agent skill',
    );
    action(report, 'skill', destination, 'skipped', 'source not found');
    return;
  }

  const content = embedded ?? readText(source!);
  if (content === undefined) {
    report.warnings.push(`cannot read ${source} — skipping the shared agent skill`);
    action(report, 'skill', destination, 'skipped', 'source unreadable');
    return;
  }

  writeManagedFile(report, 'skill', destination, content);
  await syncSkills(ctx, report);
  linkClaudeSkill(ctx, report);
}

function printReport(report: InstallReport, write: (text: string) => void): void {
  for (const entry of report.actions) {
    const label = `${entry.status}`.padEnd(12);
    write(`${label} ${entry.kind}  ${entry.path}${entry.detail === undefined ? '' : `  (${entry.detail})`}\n`);
  }
  for (const diff of report.diffs) {
    write(`\n--- ${diff.path}\n${diff.diff}\n`);
  }
  for (const warning of report.warnings) {
    write(`WARN  ${warning}\n`);
  }
  for (const error of report.errors) {
    write(`FAIL  ${error}\n`);
  }
  if (report.dryRun) {
    write('\nDry run: no files were written.\n');
  }
}

async function confirmOrSkip(
  ctx: ResolvedInstallerOptions,
  question: string,
): Promise<boolean> {
  if (ctx.dryRun || ctx.yes) {
    return true;
  }
  return ctx.confirm(question);
}

const MCP_SKIPPED_NOTE =
  'MCP registration skipped (Skill + CLI mode; pass --mcp to also register MCP servers).';

/** Install the launcher, native host manifests, shared skill, and optionally MCP configs. */
export async function runInstall(options: InstallerOptions = {}): Promise<InstallReport> {
  const ctx = resolveInstallerOptions(options);
  const report = newReport(ctx.dryRun);

  const proceed = await confirmOrSkip(
    ctx,
    ctx.mcp
      ? `Install TabPilot into ${ctx.homeDir} and register MCP servers for detected agents?`
      : `Install TabPilot into ${ctx.homeDir} (Skill + CLI; no MCP config changes)?`,
  );
  if (!proceed) {
    report.warnings.push('install cancelled');
    printReport(report, ctx.stdout);
    return report;
  }

  installBinary(ctx, report);
  installNativeHosts(ctx, report);
  if (ctx.mcp) {
    installAgentConfigs(ctx, report);
  } else {
    action(report, 'mcp-registration', 'agent MCP configs', 'skipped', MCP_SKIPPED_NOTE);
  }
  await installSkill(ctx, report);

  printReport(report, ctx.stdout);
  return report;
}

/** Remove TabPilot's MCP entries, native host manifests, wrapper and skill. */
export async function runUninstall(options: InstallerOptions = {}): Promise<InstallReport> {
  const ctx = resolveInstallerOptions(options);
  const report = newReport(ctx.dryRun);

  const proceed = await confirmOrSkip(
    ctx,
    `Remove TabPilot integration for ${ctx.homeDir}? The binary is kept.`,
  );
  if (!proceed) {
    report.warnings.push('uninstall cancelled');
    printReport(report, ctx.stdout);
    return report;
  }

  for (const spec of AGENTS) {
    const filePath = spec.configPath(ctx.homeDir, ctx.platform);
    const current = readText(filePath);
    if (current === undefined) {
      continue;
    }
    try {
      if (spec.kind === 'toml') {
        const merged = mergeTomlSection(current, ctx.binPath, true);
        if (merged.changed) {
          writeManagedFile(report, `mcp:${spec.id}`, filePath, merged.content);
        }
        continue;
      }
      const keys = spec.keys;
      if (keys === undefined) {
        continue;
      }
      const merged = mergeJsonEntry(current, keys, undefined, true);
      if (merged.changed) {
        writeManagedFile(report, `mcp:${spec.id}`, filePath, merged.content);
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      report.errors.push(`${filePath}: ${message}`);
      action(report, `mcp:${spec.id}`, filePath, 'error', message);
    }
  }

  for (const spec of BROWSERS) {
    const manifestPath = path.join(
      nativeMessagingDir(ctx.homeDir, ctx.platform, spec),
      `${NATIVE_HOST_NAME}.json`,
    );
    removeManagedFile(report, `native-host:${spec.browser}`, manifestPath);
  }

  const wrapperPath = path.join(path.dirname(ctx.binPath), 'tabpilot-host');
  removeManagedFile(report, 'native-host-wrapper', wrapperPath);

  const linkPath = path.join(ctx.homeDir, '.local', 'bin', 'tabpilot');
  try {
    if (fs.lstatSync(linkPath).isSymbolicLink() && fs.readlinkSync(linkPath) === ctx.binPath) {
      removeManagedFile(report, 'path-link', linkPath);
    }
  } catch {
    // No link.
  }

  const claude = claudeSkillLink(ctx);
  try {
    if (fs.readlinkSync(claude.link) === claude.target) {
      removeManagedFile(report, 'claude-skill', claude.link);
    }
  } catch {
    // No link, or the user's own folder.
  }

  const skillDir = path.join(ctx.homeDir, '.agents', 'skills', 'tabpilot');
  if (fs.existsSync(skillDir)) {
    if (ctx.dryRun) {
      action(report, 'skill', skillDir, 'would-remove');
    } else {
      fs.rmSync(skillDir, { recursive: true, force: true });
      action(report, 'skill', skillDir, 'removed');
    }
  }

  await syncSkills(ctx, report);
  printReport(report, ctx.stdout);
  return report;
}

export type DoctorStatus = 'PASS' | 'INFO' | 'WARN' | 'FAIL';

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  exitCode: number;
}

function doctorCheck(
  checks: DoctorCheck[],
  name: string,
  status: DoctorStatus,
  detail: string,
): void {
  checks.push({ name, status, detail });
}

/** Chrome unpacked/store ids are 32 chars from `a`–`p`. */
const CHROME_EXTENSION_ORIGIN = /^chrome-extension:\/\/([a-p]{32})\/$/;

function extensionIdFromOrigin(origin: unknown): string | undefined {
  if (typeof origin !== 'string') {
    return undefined;
  }
  return CHROME_EXTENSION_ORIGIN.exec(origin)?.[1];
}

/**
 * With an explicit `--extension-id`, that exact origin must be listed.
 * Without one, the store extension must be listed, as every install since 0.9.1 does.
 */
function checkNativeHostOrigin(
  origins: readonly unknown[],
  extensionId: string | undefined,
): { ok: boolean; detail: string } {
  if (extensionId !== undefined) {
    const expectedOrigin = `chrome-extension://${extensionId}/`;
    if (origins.includes(expectedOrigin)) {
      return { ok: true, detail: expectedOrigin };
    }
    return {
      ok: false,
      detail: `manifest does not allow ${expectedOrigin} — rerun install with --extension-id`,
    };
  }

  const storeOrigin = `chrome-extension://${STORE_EXTENSION_ID}/`;
  if (origins.includes(storeOrigin)) {
    return { ok: true, detail: storeOrigin };
  }
  return {
    ok: false,
    detail: 'manifest does not allow the Chrome Web Store extension — rerun "tabpilot install"',
  };
}

function isExecutable(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function jsonEntryAt(config: unknown, keys: JsonPath): unknown {
  let cursor: unknown = config;
  for (const key of keys) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[key];
  }
  return cursor;
}

function agentEntryPresent(spec: AgentSpec, ctx: ResolvedInstallerOptions): boolean {
  const filePath = spec.configPath(ctx.homeDir, ctx.platform);
  const content = readText(filePath);
  if (content === undefined) {
    return false;
  }
  if (spec.kind === 'toml') {
    return findTomlSection(content.split('\n'), MCP_SERVER_KEY) !== undefined;
  }
  try {
    const parsed: unknown = JSON.parse(content);
    const keys = spec.keys;
    return keys !== undefined && deepEqual(jsonEntryAt(parsed, keys), spec.entry(ctx.binPath));
  } catch {
    return false;
  }
}

function formatDaemonVersion(daemonVersion: string | undefined, startedAt?: number): string {
  const reported = daemonVersion === undefined || daemonVersion === '' ? 'no version' : daemonVersion;
  const started = startedAt === undefined ? '' : `, startedAt ${startedAt}`;
  return `cli ${CLI_VERSION}, daemon ${reported}${started}`;
}

function daemonPidPath(socketPath: string): string {
  return path.join(path.dirname(socketPath), 'daemon.pid');
}

/** SIGTERM the pid file next to the socket. Never signals this process. */
function terminateDaemonPid(pidPath: string): string | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(pidPath, 'utf8').trim();
  } catch {
    return 'no pid file next to the socket';
  }
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 0) {
    return 'pid file is not a process id';
  }
  if (pid === process.pid) {
    return 'refusing to signal the current process';
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    return message;
  }
  return undefined;
}

/**
 * Replace the broker listening on the doctor socket. A graceful `shutdown` is
 * tried first; a broker that does not speak it is signaled via its pid file.
 */
async function restartDaemonForDoctor(
  ctx: ResolvedInstallerOptions,
  checks: DoctorCheck[],
): Promise<void> {
  const reachable = await isSocketReachable(ctx.socketPath);
  if (reachable) {
    let stopped = false;
    try {
      stopped = await shutdownDaemon(ctx.socketPath, 1500);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      doctorCheck(checks, 'daemon-restart', 'FAIL', `${message}. ${RESTART_DAEMON_HINT}`);
      return;
    }
    if (!stopped) {
      const signaled = terminateDaemonPid(daemonPidPath(ctx.socketPath));
      if (signaled !== undefined) {
        doctorCheck(
          checks,
          'daemon-restart',
          'FAIL',
          `the daemon did not shut down (${signaled}). ${RESTART_DAEMON_HINT}`,
        );
        return;
      }
      stopped = await waitUntilDaemonDown(ctx.socketPath, 1500);
    }
    if (!stopped) {
      doctorCheck(
        checks,
        'daemon-restart',
        'FAIL',
        `the daemon did not exit after shutdown. ${RESTART_DAEMON_HINT}`,
      );
      return;
    }
  }

  const ready = await ensureDaemonRunning({
    socketPath: ctx.socketPath,
    autoStart: true,
    timeoutMs: 3000,
    cliEntry: ctx.cliEntry,
    nodePath: ctx.nodePath,
    logger: (message) => {
      ctx.stderr(`${message}\n`);
    },
    ...(ctx.spawnDaemon === undefined ? {} : { spawnDaemon: ctx.spawnDaemon }),
  });
  if (!ready) {
    doctorCheck(
      checks,
      'daemon-restart',
      'FAIL',
      `the replacement daemon did not start. ${RESTART_DAEMON_HINT}`,
    );
    return;
  }
  doctorCheck(checks, 'daemon-restart', 'PASS', `daemon restarted on ${ctx.socketPath}`);
}

/** Check each install step and ping the extension end-to-end when possible. */
export async function runDoctor(options: InstallerOptions = {}): Promise<DoctorReport> {
  const ctx = resolveInstallerOptions(options);
  const checks: DoctorCheck[] = [];

  if (ctx.restartDaemon) {
    await restartDaemonForDoctor(ctx, checks);
  }

  if (fs.existsSync(ctx.binPath) && isExecutable(ctx.binPath)) {
    // After a package-manager upgrade, Chrome still starts the installed copy.
    const stale =
      ctx.sourceBin !== undefined &&
      fs.existsSync(ctx.sourceBin) &&
      !fs.readFileSync(ctx.sourceBin).equals(fs.readFileSync(ctx.binPath));
    doctorCheck(
      checks,
      'binary',
      stale ? 'WARN' : 'PASS',
      stale ? `${ctx.binPath} differs from the version you ran — run "tabpilot install"` : ctx.binPath,
    );
  } else if (fs.existsSync(ctx.binPath)) {
    doctorCheck(checks, 'binary', 'WARN', `${ctx.binPath} is not executable`);
  } else {
    doctorCheck(checks, 'binary', 'FAIL', `${ctx.binPath} is missing — run "tabpilot install"`);
  }

  const wrapperPath = path.join(path.dirname(ctx.binPath), 'tabpilot-host');
  if (fs.existsSync(wrapperPath)) {
    doctorCheck(checks, 'native-host-wrapper', 'PASS', wrapperPath);
  } else {
    doctorCheck(
      checks,
      'native-host-wrapper',
      'FAIL',
      `${wrapperPath} is missing — run "tabpilot install"`,
    );
  }

  const browsers = detectedBrowsers(ctx);
  if (browsers.length === 0) {
    doctorCheck(
      checks,
      'native-host',
      'WARN',
      'no Chromium browser profile found — open Chrome once and rerun install',
    );
  } else {
    for (const { spec, dir } of browsers) {
      const manifestPath =
        ctx.platform === 'win32'
          ? path.join(ctx.homeDir, '.tabpilot', 'native-messaging', `${NATIVE_HOST_NAME}.json`)
          : path.join(dir, 'NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`);
      const raw = readText(manifestPath);
      if (raw === undefined) {
        doctorCheck(
          checks,
          `native-host:${spec.browser}`,
          'FAIL',
          `${manifestPath} is missing — rerun "tabpilot install"`,
        );
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(raw);
        const record =
          typeof parsed === 'object' && parsed !== null
            ? (parsed as Record<string, unknown>)
            : {};
        const origins = Array.isArray(record['allowed_origins'])
          ? record['allowed_origins']
          : [];
        const explicitExtensionId = options.extensionId?.trim();
        const originCheck = checkNativeHostOrigin(
          origins,
          explicitExtensionId === undefined || explicitExtensionId === ''
            ? undefined
            : explicitExtensionId,
        );
        if (record['name'] !== NATIVE_HOST_NAME) {
          doctorCheck(
            checks,
            `native-host:${spec.browser}`,
            'WARN',
            `manifest is not ${NATIVE_HOST_NAME} — rerun "tabpilot install"`,
          );
        } else if (!originCheck.ok) {
          doctorCheck(
            checks,
            `native-host:${spec.browser}`,
            'WARN',
            originCheck.detail,
          );
        } else {
          doctorCheck(checks, `native-host:${spec.browser}`, 'PASS', manifestPath);
        }
      } catch {
        doctorCheck(checks, `native-host:${spec.browser}`, 'FAIL', `${manifestPath} is not valid JSON`);
      }
    }
  }

  const agents = detectedAgents(ctx);
  const registered = agents.filter((spec) => agentEntryPresent(spec, ctx));
  if (registered.length === 0) {
    doctorCheck(
      checks,
      'mcp-registration',
      'INFO',
      'none configured (Skill + CLI mode; pass --mcp to also register MCP servers)',
    );
  } else {
    for (const spec of agents) {
      const filePath = spec.configPath(ctx.homeDir, ctx.platform);
      if (agentEntryPresent(spec, ctx)) {
        doctorCheck(checks, `mcp:${spec.id}`, 'PASS', filePath);
      } else {
        doctorCheck(
          checks,
          `mcp:${spec.id}`,
          'INFO',
          `${filePath} has no ${MCP_SERVER_KEY} entry (optional; pass --mcp to register)`,
        );
      }
    }
  }

  const skillPath = path.join(ctx.homeDir, '.agents', 'skills', 'tabpilot', 'SKILL.md');
  if (fs.existsSync(skillPath)) {
    doctorCheck(checks, 'skill', 'PASS', skillPath);
  } else {
    doctorCheck(
      checks,
      'skill',
      'FAIL',
      `${skillPath} is missing — rerun "tabpilot install" to copy the shared skill`,
    );
  }

  const reachable = await isSocketReachable(ctx.socketPath);
  if (!reachable) {
    doctorCheck(
      checks,
      'daemon',
      'WARN',
      `no daemon on ${ctx.socketPath} (it starts on demand with the next tool call)`,
    );
    doctorCheck(checks, 'daemon-version', 'WARN', `cli ${CLI_VERSION}, daemon not running`);
    doctorCheck(checks, 'browser-ping', 'WARN', 'skipped because the daemon is not running');
  } else {
    doctorCheck(checks, 'daemon', 'PASS', ctx.socketPath);
    const client = new DaemonClient({
      socketPath: ctx.socketPath,
      agentName: 'tabpilot-doctor',
      autoStart: ctx.autoStartDaemon,
      startTimeoutMs: 1500,
    });
    try {
      const ack = await client.connect();
      const versionDetail = formatDaemonVersion(ack.daemonVersion, ack.startedAt);
      if (ack.daemonVersion === CLI_VERSION) {
        doctorCheck(checks, 'daemon-version', 'PASS', versionDetail);
      } else {
        doctorCheck(checks, 'daemon-version', 'WARN', `${versionDetail}. ${RESTART_DAEMON_HINT}`);
      }
      const result = await client.callTool('list_browsers', {}, 2000);
      const browsersListed =
        result.ok &&
        typeof result.result === 'object' &&
        result.result !== null &&
        Array.isArray((result.result as Record<string, unknown>)['browsers'])
          ? ((result.result as Record<string, unknown>)['browsers'] as unknown[])
          : [];
      if (browsersListed.length > 0) {
        doctorCheck(
          checks,
          'browser-ping',
          'PASS',
          `${browsersListed.length} connected browser profile(s)`,
        );
        for (const entry of browsersListed) {
          const browser = entry as Record<string, unknown>;
          const label = String(browser['browserAlias'] ?? browser['browserId']);
          const warning = browser['versionWarning'];
          doctorCheck(
            checks,
            `extension-version:${label}`,
            typeof warning === 'string' ? 'WARN' : 'PASS',
            typeof warning === 'string' ? warning : `extension ${String(browser['extVersion'])}`,
          );
        }
      } else {
        doctorCheck(
          checks,
          'browser-ping',
          'WARN',
          'the daemon is up but no browser is connected — open Chrome with the extension',
        );
      }
    } catch (cause) {
      if (cause instanceof StaleDaemonError) {
        doctorCheck(
          checks,
          'daemon-version',
          'WARN',
          `${formatDaemonVersion(cause.daemonVersion, cause.startedAt)}. ${RESTART_DAEMON_HINT}`,
        );
        doctorCheck(
          checks,
          'browser-ping',
          'WARN',
          'skipped because the daemon version does not match the cli',
        );
      } else {
        const message = cause instanceof Error ? cause.message : String(cause);
        doctorCheck(checks, 'daemon-version', 'WARN', `cli ${CLI_VERSION}, daemon unknown`);
        doctorCheck(checks, 'browser-ping', 'WARN', `could not ping the daemon: ${message}`);
      }
    } finally {
      client.close();
    }
  }

  for (const check of checks) {
    ctx.stdout(`${check.status.padEnd(4)}  ${check.name}  ${check.detail}\n`);
  }

  return {
    checks,
    exitCode: checks.some((check) => check.status === 'FAIL') ? 1 : 0,
  };
}
