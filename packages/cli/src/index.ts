/**
 * `tabpilot` — one binary, three roles plus the CLI:
 *
 *   tabpilot host       relay for Chrome native messaging (one per browser profile)
 *   tabpilot daemon     the long-lived broker: sessions, locks, approvals, audit
 *   tabpilot mcp        stdio MCP server, one process per agent session
 *   tabpilot <tool>     the same tools with JSON output
 *   tabpilot install    binary, native hosts and the shared skill (MCP is --mcp)
 *   tabpilot doctor     check the Skill + CLI install and ping the extension
 *
 * The daemon, host bridge, payload store, sessions, audit log, client, MCP
 * server and installer live in this package and are exported so embedders can
 * reuse one implementation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { TOOL_DESCRIPTIONS, TOOL_NAMES } from '@tabpilot/protocol';

import { runToolCli, resolveCliToolName, toolUsage } from './cli-tools.js';
import { startDaemon } from './daemon.js';
import { runNativeHost } from './host.js';
import {
  type InstallerOptions,
  runDoctor,
  runInstall,
  runUninstall,
} from './installer.js';
import { buildDraft, finishDraft, isDraft } from './flow-draft.js';
import { readSessionRun } from './journal.js';
import { runMcpServer } from './mcp.js';
import { getRunsDir } from './paths.js';
import { notesCommand, reportCommand, usageCommand } from './extra-commands.js';
import { packCommand } from './packs.js';
import { exportPlaywright } from './playwright-export.js';
import { deleteRun, renderReplay } from './replay.js';
import { getRulesPath, readRules } from './rules.js';
import { bindFlow, fixFlow, flowListOutput, getFlowsDir, removeFlow, runFlow, saveFlow, loadFlow } from './flows.js';
import { CLI_VERSION } from './version.js';

export * from './paths.js';
export * from './audit.js';
export * from './payload-store.js';
export * from './sessions.js';
export * from './daemon.js';
export * from './host.js';
export * from './client.js';
export * from './mcp.js';
export * from './cli-tools.js';
export * from './installer.js';

export const VERSION = CLI_VERSION;

const HELP = `tabpilot ${VERSION} — browser control for every coding agent

Primary connection: the shared skill (~/.agents/skills/tabpilot/SKILL.md) plus
this CLI. Agents run \`tabpilot <tool>\` directly. No MCP config is required.

Usage:
  tabpilot <tool> [args]        drive the browser (primary)
  tabpilot install [options]    install the binary, native hosts and the skill
  tabpilot doctor [--restart]  check Skill + CLI, compare daemon version, ping the browser
  tabpilot uninstall [options]  remove the integration (keeps the binary)
  tabpilot fetch <handle>       fetch a large result stored by the daemon
  tabpilot flow list            list installed saved flows
  tabpilot report --session <name>   save a bug report: steps, errors, failed requests, screenshot
  tabpilot usage [session]      estimate the tokens TabPilot sent to agents
  tabpilot notes list|show|add|remove <site>   short notes about a site
  tabpilot replay <session>     make a local page of what a session did; --delete removes it
  tabpilot rules                check and show your site rules (~/.tabpilot/rules.json)
  tabpilot flow draft <name> --session <name>   draft a flow from what a session did
  tabpilot flow save <file>     validate and install one flow or finished draft
  tabpilot flow run <name> --input <json> [--tab-id <id>]
  tabpilot flow check <name>    look for the targets on the start page; clicks nothing
  tabpilot flow fix <name> --step <n> --role <role> --name <name>   change one target
  tabpilot flow bind <name> --browser <alias|id> | --clear
  tabpilot flow remove <name>   remove a flow and refresh the index
  tabpilot daemon               run the local broker in the foreground
  tabpilot host                 Chrome native-messaging relay (Chrome spawns this)
  tabpilot mcp                  optional stdio MCP server (install --mcp)

Tools (CLI subcommands; same names if MCP is enabled):
${TOOL_NAMES.map((name) => `  tabpilot ${name}`).join('\n')}

Tool options:
  --session <name>   reuse a named session (its own tab group)
  --agent <name>     agent name shown to the daemon
  --browser <name>   pin the session to a browser profile by alias or browserId
  --json <object>    extra tool arguments as a JSON object
  --help             show this help, or help for one tool

list_browsers prints each connected profile's browserId and optional browserAlias;
--browser accepts either. A pinned session never falls back to another profile.
switch_browser pins a connected profile immediately, or waits until that profile
connects. With no id or alias it waits for a new profile.

Install options:
  --mcp              also register tabpilot in each agent's MCP config
  --dry-run          print the diff and write nothing
  --yes, -y          skip the confirmation prompt
  --extension-id <id>  Also allow an unpacked copy of the extension
  --home <dir>       home directory to install into

Other:
  -h, --help         show this help
  -v, --version      print the version
`;

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

function wantsHelp(argv: readonly string[]): boolean {
  return argv.includes('--help') || argv.includes('-h');
}

function parseInstallFlags(argv: readonly string[]): InstallerOptions {
  const options: InstallerOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) {
      continue;
    }
    const equalsIndex = argument.indexOf('=');
    const name = equalsIndex === -1 ? argument : argument.slice(0, equalsIndex);
    const inline = equalsIndex === -1 ? undefined : argument.slice(equalsIndex + 1);
    const value = (): string | undefined => {
      if (inline !== undefined) {
        return inline;
      }
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('-')) {
        index += 1;
        return next;
      }
      return undefined;
    };

    switch (name) {
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--mcp':
        options.mcp = true;
        break;
      case '--yes':
      case '-y':
        options.yes = true;
        break;
      case '--extension-id': {
        const id = value();
        if (id !== undefined) {
          options.extensionId = id;
        }
        break;
      }
      case '--home': {
        const home = value();
        if (home !== undefined) {
          options.homeDir = home;
        }
        break;
      }
      case '--restart':
        options.restartDaemon = true;
        break;
      case '--bin': {
        const bin = value();
        if (bin !== undefined) {
          options.binPath = bin;
        }
        break;
      }
      default:
        break;
    }
  }
  return options;
}

async function runDaemonCommand(): Promise<void> {
  const daemon = await startDaemon();
  process.stderr.write(`tabpilot daemon listening on ${daemon.socketPath}\n`);

  const shutdown = (signal: NodeJS.Signals): void => {
    process.stderr.write(`tabpilot daemon: ${signal} received, shutting down\n`);
    void daemon
      .stop()
      .catch(() => undefined)
      .finally(() => {
        process.exit(0);
      });
  };
  process.once('SIGINT', () => {
    shutdown('SIGINT');
  });
  process.once('SIGTERM', () => {
    shutdown('SIGTERM');
  });
}

/** The subcommand router. Returns the process exit code. */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const command = argv[0];

  if (command === undefined) {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }

  const rest = argv.slice(1);

  switch (command) {
    case 'host': {
      await runNativeHost();
      return 0;
    }
    case 'daemon': {
      await runDaemonCommand();
      return 0;
    }
    case 'mcp': {
      await runMcpServer();
      return 0;
    }
    case 'install': {
      if (wantsHelp(rest)) {
        process.stdout.write(
          'Usage: tabpilot install [--mcp] [--dry-run] [--yes] [--extension-id <id>] [--home <dir>]\n' +
            'Default is Skill + CLI (binary, native hosts, ~/.agents/skills/tabpilot/SKILL.md).\n' +
            'Pass --mcp to also merge MCP server entries into detected agent configs.\n',
        );
        return 0;
      }
      const report = await runInstall(parseInstallFlags(rest));
      return report.errors.length > 0 ? 1 : 0;
    }
    case 'uninstall': {
      if (wantsHelp(rest)) {
        process.stdout.write('Usage: tabpilot uninstall [--dry-run] [--yes]\n');
        return 0;
      }
      const report = await runUninstall(parseInstallFlags(rest));
      return report.errors.length > 0 ? 1 : 0;
    }
    case 'doctor': {
      if (wantsHelp(rest)) {
        process.stdout.write(
          'Usage: tabpilot doctor [--home <dir>] [--yes] [--restart]\n' +
            'Prints the CLI version and the daemon version. --restart shuts down a stale\n' +
            'broker and starts the current build.\n',
        );
        return 0;
      }
      const report = await runDoctor(parseInstallFlags(rest));
      return report.exitCode;
    }
    case 'fetch': {
      return runToolCli('fetch_handle', rest);
    }
    case 'report':
    case 'usage':
    case 'notes': {
      try {
        const value =
          command === 'report'
            ? await reportCommand(rest)
            : command === 'usage'
              ? usageCommand(rest)
              : notesCommand(rest);
        process.stdout.write(`${JSON.stringify({ ok: true, ...value }, null, 2)}\n`);
        return 0;
      } catch (cause) {
        process.stderr.write(
          `${JSON.stringify({ ok: false, error: cause instanceof Error ? cause.message : String(cause) })}\n`,
        );
        return 1;
      }
    }
    case 'replay': {
      const [session, ...flags] = rest;
      try {
        if (session === undefined || session.startsWith('--'))
          throw new Error('usage: tabpilot replay <session> [--out <file> | --delete]');
        const run = readSessionRun(session);
        if (run.length === 0) throw new Error(`no recorded actions for session "${session}"`);
        if (flags[0] === '--delete' && flags.length === 1) {
          deleteRun(run[0]!.sessionId, getRunsDir());
          process.stdout.write(`${JSON.stringify({ ok: true, deleted: run[0]!.sessionId })}\n`);
          return 0;
        }
        if (flags.length > 0 && (flags[0] !== '--out' || flags.length !== 2))
          throw new Error(`invalid replay option ${flags[0]}`);
        const file = path.resolve(flags[1] ?? path.join(getRunsDir(), `${run[0]!.sessionId}.html`));
        fs.writeFileSync(file, renderReplay(run, getRunsDir()), { mode: 0o600 });
        process.stdout.write(
          `${JSON.stringify({ ok: true, file, actions: run.length, screenshots: run.filter((e) => e.shot !== undefined).length })}\n`,
        );
        return 0;
      } catch (cause) {
        process.stderr.write(
          `${JSON.stringify({ ok: false, error: cause instanceof Error ? cause.message : String(cause) })}\n`,
        );
        return 1;
      }
    }
    case 'rules': {
      const file = getRulesPath();
      try {
        const rules = readRules(file);
        process.stdout.write(
          `${JSON.stringify({ ok: true, file, exists: fs.existsSync(file), ...rules }, null, 2)}\n`,
        );
        return 0;
      } catch (cause) {
        process.stderr.write(
          `${JSON.stringify({ ok: false, error: cause instanceof Error ? cause.message : String(cause) })}\n`,
        );
        return 1;
      }
    }
    case 'flow': {
      const subcommand = rest[0];
      const args = rest.slice(1);
      if (subcommand === 'help' || subcommand === undefined || wantsHelp(args)) {
        process.stdout.write(
          'Usage: tabpilot flow list | pack list | pack install <name> [--replace] | draft <name> --session <name> [--description <text>] [--last <n>] [--out <file>] | save <file> [--check-text <text> | --check-url <pattern> | --accept-check] | check <name> [--input <json>] [--session <name>] [--browser <alias|browserId>] | fix <name> --step <n> --role <role> --name <name> | run <name> --input <json> [--tab-id <id>] [--session <name>] [--agent <name>] [--browser <alias|browserId>] | export <name> --playwright [--out <file>] | bind <name> --browser <alias|browserId> | bind <name> --clear | remove <name>\n',
        );
        return 0;
      }
      try {
        if (subcommand === 'list') {
          if (args.length !== 0) throw new Error('flow list takes no arguments');
          process.stdout.write(flowListOutput());
          return 0;
        }
        if (subcommand === 'save') {
          const [file, flag, value] = args;
          if (file === undefined || args.length > 3) throw new Error('usage: tabpilot flow save <file>');
          const check =
            flag === '--accept-check' && value === undefined
              ? ('suggested' as const)
              : (flag === '--check-text' || flag === '--check-url') && value !== undefined
                ? { kind: flag === '--check-text' ? ('text' as const) : ('url' as const), value }
                : undefined;
          if (flag !== undefined && check === undefined) throw new Error(`invalid flow save option ${flag}`);
          const draft = isDraft(JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')));
          if (!draft && check !== undefined) throw new Error(`${flag} only applies to a draft`);
          const flow = saveFlow(file, draft ? (value_) => finishDraft(value_, check) : undefined);
          process.stdout.write(
            `${JSON.stringify({ ok: true, saved: flow.name, index: path.join(getFlowsDir(), 'INDEX.md') })}\n`,
          );
          return 0;
        }
        if (subcommand === 'remove') {
          if (args.length !== 1) throw new Error('usage: tabpilot flow remove <name>');
          removeFlow(args[0]!);
          process.stdout.write(`${JSON.stringify({ ok: true, removed: args[0] })}\n`);
          return 0;
        }
        if (subcommand === 'draft') {
          const [name, ...flags] = args;
          const options = new Map<string, string>();
          for (let i = 0; i < flags.length; i += 2) {
            const value = flags[i + 1];
            if (!['--session', '--description', '--last', '--out'].includes(flags[i]!) || value === undefined)
              throw new Error(`invalid flow draft option ${flags[i]}`);
            options.set(flags[i]!, value);
          }
          const session = options.get('--session');
          if (name === undefined || session === undefined)
            throw new Error('usage: tabpilot flow draft <name> --session <name>');
          if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name))
            throw new Error('flow name must be lowercase letters, digits, and hyphens');
          const last = options.has('--last') ? Number(options.get('--last')) : undefined;
          if (last !== undefined && (!Number.isSafeInteger(last) || last < 1))
            throw new Error('--last must be a positive whole number');
          const run = readSessionRun(session);
          if (run.length === 0) throw new Error(`no recorded actions for session "${session}"`);
          const draft = buildDraft(last === undefined ? run : run.slice(-last), {
            name,
            description: options.get('--description') ?? `Draft from session ${session}`,
          });
          const file = path.resolve(options.get('--out') ?? `${name}.draft.json`);
          fs.writeFileSync(file, `${JSON.stringify(draft, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
          process.stdout.write(
            `${JSON.stringify({ ok: true, file, problems: draft.problems, notes: draft.notes, suggestedCheck: draft.suggestedCheck, steps: (draft.flow['steps'] as unknown[]).length, inputs: Object.keys(draft.flow['inputs'] as object) }, null, 2)}\n`,
          );
          return 0;
        }
        if (subcommand === 'pack') {
          process.stdout.write(`${JSON.stringify({ ok: true, ...packCommand(args) }, null, 2)}\n`);
          return 0;
        }
        if (subcommand === 'export') {
          const [name, format, flag, out] = args;
          if (
            name === undefined ||
            format !== '--playwright' ||
            (args.length !== 2 && (flag !== '--out' || out === undefined || args.length !== 4)) ||
            !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)
          )
            throw new Error('usage: tabpilot flow export <name> --playwright [--out <file>]');
          const code = exportPlaywright(loadFlow(name));
          if (out === undefined) process.stdout.write(code);
          else {
            fs.writeFileSync(path.resolve(out), code, { flag: 'wx' });
            process.stdout.write(`${JSON.stringify({ ok: true, file: path.resolve(out) })}\n`);
          }
          return 0;
        }
        if (subcommand === 'bind') {
          const [name, flag, browser] = args;
          const clear = flag === '--clear' && args.length === 2;
          if (name === undefined || (!clear && (flag !== '--browser' || browser === undefined || args.length !== 3)))
            throw new Error('usage: tabpilot flow bind <name> --browser <alias|browserId> | --clear');
          const browserId = await bindFlow(name, clear ? undefined : browser);
          process.stdout.write(
            `${JSON.stringify({ ok: true, flow: name, ...(browserId === undefined ? { cleared: true } : { browserId }) })}\n`,
          );
          return 0;
        }
        if (subcommand === 'fix') {
          const [name, ...flags] = args;
          const given = new Map<string, string>();
          for (let i = 0; i < flags.length; i += 2) {
            const value = flags[i + 1];
            if (!['--step', '--role', '--name', '--nth', '--row'].includes(flags[i]!) || value === undefined)
              throw new Error(`invalid flow fix option ${flags[i]}`);
            given.set(flags[i]!, value);
          }
          const step = Number(given.get('--step'));
          const role = given.get('--role');
          const label = given.get('--name');
          if (name === undefined || !Number.isSafeInteger(step) || step < 1 || role === undefined || label === undefined)
            throw new Error('usage: tabpilot flow fix <flow> --step <n> --role <role> --name <name> [--nth <n>] [--row <text>]');
          const nth = given.get('--nth');
          const row = given.get('--row');
          const target = {
            role,
            name: label,
            ...(nth === undefined ? {} : { nth: Number(nth) }),
            ...(row === undefined ? {} : { row }),
          };
          const fixed = fixFlow(name, step, target);
          process.stdout.write(
            `${JSON.stringify({ ok: true, flow: name, step, from: fixed.from, to: target, revision: fixed.revision })}\n`,
          );
          return 0;
        }
        if (subcommand === 'run' || subcommand === 'check') {
          const check = subcommand === 'check';
          const name = args[0];
          if (name === undefined)
            throw new Error(`usage: tabpilot flow ${subcommand} <name>${check ? '' : ' --input <json>'}`);
          let input: string | undefined;
          let session: string | undefined;
          let agent: string | undefined;
          let browser: string | undefined;
          let tabId: number | undefined;
          for (let i = 1; i < args.length; i += 1) {
            const flag = args[i];
            const value = args[i + 1];
            if (!flag?.startsWith('--') || value === undefined) {
              throw new Error(`invalid flow run option ${flag ?? ''}`);
            }
            i += 1;
            if (flag === '--input') input = value;
            else if (flag === '--session') session = value;
            else if (flag === '--agent') agent = value;
            else if (flag === '--browser') browser = value;
            else if (flag === '--tab-id') {
              tabId = Number(value);
              if (!Number.isSafeInteger(tabId) || tabId < 0) {
                throw new Error('--tab-id must be a non-negative integer');
              }
            } else throw new Error(`unknown flow ${subcommand} option ${flag}`);
          }
          if (input === undefined && !check) throw new Error('flow run requires --input <json>');
          return runFlow(name, input ?? '{}', {
            ...(check ? { check } : {}),
            ...(session ? { session } : {}),
            ...(agent ? { agent } : {}),
            ...(browser ? { browser } : {}),
            ...(tabId === undefined ? {} : { tabId }),
          });
        }
        throw new Error(`unknown flow command "${subcommand}"`);
      } catch (cause) {
        process.stderr.write(
          `${JSON.stringify({ ok: false, error: cause instanceof Error ? cause.message : String(cause) })}\n`,
        );
        return 1;
      }
    }
    default:
      break;
  }

  const tool = resolveCliToolName(command);
  if (tool !== undefined) {
    if (wantsHelp(rest)) {
      process.stdout.write(`${toolUsage(tool)}\n\n${TOOL_DESCRIPTIONS[tool]}\n`);
      return 0;
    }
    return runToolCli(command, rest);
  }

  process.stderr.write(`tabpilot: unknown command "${command}"\n\n${HELP}`);
  return 1;
}

if (isDirectRun()) {
  void main().then(
    (code) => {
      process.exitCode = code;
      return undefined;
    },
    (cause: unknown) => {
      const message = cause instanceof Error ? cause.message : String(cause);
      process.stderr.write(`tabpilot: ${message}\n`);
      process.exitCode = 1;
      return undefined;
    },
  );
}

/** Absolute path of this entry, for diagnostics. */
export const ENTRY_PATH = path.resolve(fileURLToPath(import.meta.url));
