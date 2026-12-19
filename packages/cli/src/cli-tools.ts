/**
 * `tabpilot <tool>` — the same tools as MCP, exposed as CLI subcommands.
 *
 * The parser accepts long flags, `--key value` pairs and a small positional
 * shorthand so common calls stay short:
 *
 *   tabpilot navigate --session foo https://example.com
 *   tabpilot fetch tp_1234abcd
 *   tabpilot click --ref ref_1
 *   tabpilot tabs_context
 *   tabpilot find "sign in" --json '{"tabId":7}'
 */

import {
  createToolError,
  TabPilotErrorCode,
  TOOL_NAMES,
  type ToolName,
} from '@tabpilot/protocol';

import { DaemonClient, DaemonConnectionError } from './client.js';

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

type FlagType = 'string' | 'number' | 'boolean' | 'selected' | 'strings';

interface FlagSpec {
  target: string;
  type: FlagType;
}

interface ToolArgSpec {
  /** Positional arguments, mapped in order to these arg names. */
  positionals: string[];
  flags: Record<string, FlagSpec>;
  /** Remaining positionals are collected into this array argument. */
  rest?: string;
}

function flag(target: string, type: FlagType): FlagSpec {
  return { target, type };
}

const tabId = { 'tab-id': flag('tabId', 'number') } as const;

/** Aliases where the CLI name differs from the MCP tool name. */
export const CLI_TOOL_ALIASES: Readonly<Record<string, ToolName>> = {
  fetch: 'fetch_handle',
};

const TOOL_ARG_SPECS: Record<ToolName, ToolArgSpec> = {
  tabs_context: { positionals: [], flags: {} },
  tabs_create: {
    positionals: ['url'],
    flags: { url: flag('url', 'string'), active: flag('active', 'boolean') },
  },
  tabs_close: { positionals: ['tabId'], flags: { ...tabId } },
  tabs_adopt: {
    positionals: ['tabId'],
    flags: {
      ...tabId,
      active: flag('active', 'boolean'),
      url: flag('url', 'string'),
      title: flag('title', 'string'),
    },
  },
  navigate: {
    positionals: ['url'],
    flags: {
      url: flag('url', 'string'),
      direction: flag('direction', 'string'),
      wait: flag('wait', 'string'),
      'timeout-ms': flag('timeoutMs', 'number'),
      ...tabId,
    },
  },
  screenshot: {
    positionals: [],
    flags: {
      ref: flag('ref', 'string'),
      x: flag('x', 'number'),
      y: flag('y', 'number'),
      width: flag('width', 'number'),
      height: flag('height', 'number'),
      ...tabId,
    },
  },
  click: {
    positionals: [],
    flags: {
      ref: flag('ref', 'string'),
      x: flag('x', 'number'),
      y: flag('y', 'number'),
      button: flag('button', 'string'),
      'click-count': flag('clickCount', 'number'),
      ...tabId,
    },
  },
  hover: {
    positionals: [],
    flags: {
      ref: flag('ref', 'string'),
      x: flag('x', 'number'),
      y: flag('y', 'number'),
      ...tabId,
    },
  },
  drag: {
    positionals: [],
    flags: {
      'from-ref': flag('fromRef', 'string'),
      'to-ref': flag('toRef', 'string'),
      'from-x': flag('fromX', 'number'),
      'from-y': flag('fromY', 'number'),
      'to-x': flag('toX', 'number'),
      'to-y': flag('toY', 'number'),
      ...tabId,
    },
  },
  type: {
    positionals: ['text'],
    flags: {
      text: flag('text', 'string'),
      ref: flag('ref', 'string'),
      submit: flag('submit', 'boolean'),
      ...tabId,
    },
  },
  key: {
    positionals: ['key'],
    flags: { key: flag('key', 'string'), ...tabId },
  },
  scroll: {
    positionals: ['direction'],
    flags: {
      direction: flag('direction', 'string'),
      amount: flag('amount', 'number'),
      ref: flag('ref', 'string'),
      x: flag('x', 'number'),
      y: flag('y', 'number'),
      ...tabId,
    },
  },
  read_page: {
    positionals: [],
    flags: {
      ref: flag('ref', 'string'),
      'interactive-only': flag('interactiveOnly', 'boolean'),
      depth: flag('depth', 'number'),
      'max-chars': flag('maxChars', 'number'),
      since: flag('since', 'string'),
      ...tabId,
    },
  },
  find: {
    positionals: ['query'],
    flags: {
      query: flag('query', 'string'),
      limit: flag('limit', 'number'),
      ...tabId,
    },
  },
  get_page_text: {
    positionals: [],
    flags: {
      cursor: flag('cursor', 'string'),
      'max-chars': flag('maxChars', 'number'),
      ...tabId,
    },
  },
  form_input: {
    positionals: [],
    flags: {
      ref: flag('ref', 'string'),
      value: flag('value', 'string'),
      checked: flag('checked', 'boolean'),
      selected: flag('selected', 'selected'),
      ...tabId,
    },
  },
  eval_js: {
    positionals: ['expression'],
    flags: { expression: flag('expression', 'string'), ...tabId },
  },
  console: {
    positionals: ['pattern'],
    flags: {
      pattern: flag('pattern', 'string'),
      limit: flag('limit', 'number'),
      ...tabId,
    },
  },
  network: {
    positionals: ['pattern'],
    flags: {
      pattern: flag('pattern', 'string'),
      'include-body': flag('includeBody', 'boolean'),
      limit: flag('limit', 'number'),
      ...tabId,
    },
  },
  wait_for: {
    positionals: [],
    flags: {
      text: flag('text', 'string'),
      selector: flag('selector', 'string'),
      ref: flag('ref', 'string'),
      url: flag('url', 'string'),
      'network-idle': flag('networkIdle', 'boolean'),
      'timeout-ms': flag('timeoutMs', 'number'),
      ...tabId,
    },
  },
  handoff: {
    positionals: ['reason'],
    flags: {
      reason: flag('reason', 'string'),
      text: flag('text', 'string'),
      url: flag('url', 'string'),
      'timeout-ms': flag('timeoutMs', 'number'),
      ...tabId,
    },
  },
  file_upload: {
    positionals: ['ref'],
    flags: {
      ref: flag('ref', 'string'),
      selector: flag('selector', 'string'),
      ...tabId,
    },
    rest: 'paths',
  },
  upload_image: {
    positionals: ['path'],
    flags: {
      ref: flag('ref', 'string'),
      path: flag('path', 'string'),
      handle: flag('handle', 'string'),
      'mime-type': flag('mimeType', 'string'),
      ...tabId,
    },
  },
  resize_window: {
    positionals: ['width', 'height'],
    flags: {
      width: flag('width', 'number'),
      height: flag('height', 'number'),
      'window-id': flag('windowId', 'number'),
    },
  },
  gif_record: {
    positionals: ['action'],
    flags: {
      action: flag('action', 'string'),
      'show-clicks': flag('showClicks', 'boolean'),
      'show-labels': flag('showLabels', 'boolean'),
      quality: flag('quality', 'string'),
      fps: flag('fps', 'number'),
      'delay-ms': flag('delayMs', 'number'),
      'max-width': flag('maxWidth', 'number'),
      filename: flag('filename', 'string'),
      ...tabId,
    },
  },
  batch: { positionals: [], flags: {} },
  list_browsers: { positionals: [], flags: {} },
  select_browser: {
    positionals: ['browserId'],
    flags: {
      'browser-id': flag('browserId', 'string'),
      'browser-alias': flag('browserAlias', 'string'),
    },
  },
  switch_browser: {
    positionals: ['browserId'],
    flags: {
      'browser-id': flag('browserId', 'string'),
      'browser-alias': flag('browserAlias', 'string'),
      'timeout-ms': flag('timeoutMs', 'number'),
    },
  },
  dialog: {
    positionals: ['action'],
    flags: {
      action: flag('action', 'string'),
      'prompt-text': flag('promptText', 'string'),
      ...tabId,
    },
  },
  fetch_handle: {
    positionals: ['handle'],
    flags: { handle: flag('handle', 'string') },
  },
  flow_step: {
    positionals: [],
    flags: {
      ...tabId,
      'expected-origin': flag('expectedOrigin', 'string'),
      action: flag('action', 'string'),
      role: flag('role', 'string'),
      name: flag('name', 'string'),
      text: flag('text', 'string'),
      as: flag('as', 'string'),
      pattern: flag('pattern', 'string'),
      wait: flag('wait', 'boolean'),
    },
  },
};

/** Map a CLI name (`fetch`) or tool name to a protocol tool name. */
export function resolveCliToolName(name: string): ToolName | undefined {
  const alias = CLI_TOOL_ALIASES[name];
  if (alias !== undefined) {
    return alias;
  }
  return (TOOL_NAMES as readonly string[]).includes(name) ? (name as ToolName) : undefined;
}

export interface ParsedCliToolArgs {
  tool: ToolName;
  args: Record<string, unknown>;
  session?: string;
  agent?: string;
  browser?: string;
  readOnly?: boolean;
  replay?: boolean;
}

interface ParseState {
  readOnly?: boolean;
  replay?: boolean;
  session?: string;
  agent?: string;
  browser?: string;
  json: Record<string, unknown>;
  positionals: string[];
  flags: Record<string, string | undefined>;
}

function takeValue(
  argv: readonly string[],
  index: number,
  inline: string | undefined,
  name: string,
): { value: string; nextIndex: number } {
  if (inline !== undefined) {
    return { value: inline, nextIndex: index };
  }
  const value = argv[index + 1];
  if (value === undefined) {
    throw new CliUsageError(`--${name} needs a value`);
  }
  return { value, nextIndex: index + 1 };
}

function parseJsonObject(text: string, name: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new CliUsageError(`--${name} is not valid JSON: ${reason}`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CliUsageError(`--${name} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function coerce(spec: FlagSpec, raw: string | undefined, name: string): unknown {
  switch (spec.type) {
    case 'boolean': {
      if (raw === undefined) {
        return true;
      }
      if (raw === 'true') {
        return true;
      }
      if (raw === 'false') {
        return false;
      }
      throw new CliUsageError(`--${name} must be true or false`);
    }
    case 'number': {
      if (raw === undefined || raw.trim() === '') {
        throw new CliUsageError(`--${name} needs a number`);
      }
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        throw new CliUsageError(`--${name} must be a number`);
      }
      return value;
    }
    case 'selected': {
      if (raw === undefined) {
        throw new CliUsageError(`--${name} needs a value`);
      }
      if (raw.trimStart().startsWith('[')) {
        return parseSelectedArray(raw, name);
      }
      return raw;
    }
    case 'strings': {
      if (raw === undefined) {
        return [];
      }
      return parseSelectedArray(raw, name);
    }
    case 'string': {
      if (raw === undefined) {
        throw new CliUsageError(`--${name} needs a value`);
      }
      return raw;
    }
  }
}

function parseSelectedArray(raw: string, name: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new CliUsageError(`--${name} must be a JSON array: ${reason}`);
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new CliUsageError(`--${name} must be a JSON array of strings`);
  }
  return value as string[];
}

function parseArgv(argv: readonly string[], spec: ToolArgSpec): ParseState {
  const state: ParseState = {
    json: {},
    positionals: [],
    flags: {},
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) {
      continue;
    }

    if (!argument.startsWith('--')) {
      state.positionals.push(argument);
      continue;
    }

    const body = argument.slice(2);
    const equalsIndex = body.indexOf('=');
    const name = equalsIndex === -1 ? body : body.slice(0, equalsIndex);
    const inline = equalsIndex === -1 ? undefined : body.slice(equalsIndex + 1);

    if (name === 'session' || name === 'agent' || name === 'browser') {
      const taken = takeValue(argv, index, inline, name);
      index = taken.nextIndex;
      state[name] = taken.value;
      continue;
    }
    if (name === 'read-only') {
      state.readOnly = true;
      continue;
    }
    if (name === 'replay') {
      state.replay = true;
      continue;
    }
    if (name === 'json' || name === 'args') {
      const taken = takeValue(argv, index, inline, name);
      index = taken.nextIndex;
      Object.assign(state.json, parseJsonObject(taken.value, name));
      continue;
    }
    if (name === 'help' || name === 'h') {
      continue;
    }

    const specFlag = spec.flags[name];
    if (inline !== undefined) {
      state.flags[name] = inline;
      continue;
    }
    if (specFlag?.type === 'boolean') {
      const next = argv[index + 1];
      if (next === 'true' || next === 'false') {
        index += 1;
        state.flags[name] = next;
      } else {
        state.flags[name] = undefined;
      }
      continue;
    }

    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      state.flags[name] = undefined;
    } else {
      index += 1;
      state.flags[name] = next;
    }
  }

  return state;
}

function positionalNumber(raw: string, name: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new CliUsageError(`${name} must be a number`);
  }
  return value;
}

/** Parse a CLI invocation into a protocol tool call. Pure and testable. */
export function parseCliToolArgs(toolName: string, argv: readonly string[]): ParsedCliToolArgs {
  const tool = resolveCliToolName(toolName);
  if (tool === undefined) {
    throw new CliUsageError(
      `unknown tool "${toolName}" — run "tabpilot --help" for the list of tools`,
    );
  }

  const spec = TOOL_ARG_SPECS[tool];
  const state = parseArgv(argv, spec);
  const args: Record<string, unknown> = { ...state.json };

  const positionals = [...state.positionals];

  spec.positionals.forEach((target, index) => {
    const raw = positionals[index];
    if (raw === undefined) {
      return;
    }
    const isNumber = spec.flags[toFlagName(target)]?.type === 'number';
    args[target] = isNumber ? positionalNumber(raw, target) : raw;
  });

  if (spec.rest !== undefined) {
    const rest = positionals.slice(spec.positionals.length);
    if (rest.length > 0) {
      args[spec.rest] = rest;
    }
  }

  for (const [name, rawValue] of Object.entries(state.flags)) {
    const specFlag = spec.flags[name];
    if (specFlag === undefined) {
      throw new CliUsageError(
        `unknown option --${name} for ${tool} — run "tabpilot ${tool} --help"`,
      );
    }
    args[specFlag.target] = coerce(specFlag, rawValue === undefined ? undefined : rawValue, name);
  }

  applyToolSpecificArgs(tool, args);

  const parsed: ParsedCliToolArgs = { tool, args };
  if (state.session !== undefined) {
    parsed.session = state.session;
  }
  if (state.agent !== undefined) {
    parsed.agent = state.agent;
  }
  if (state.readOnly === true) {
    parsed.readOnly = true;
  }
  if (state.replay === true) {
    parsed.replay = true;
  }
  if (state.browser !== undefined) {
    parsed.browser = state.browser;
  }
  return parsed;
}

/** Map an arg name back to its kebab-case flag, to infer positional types. */
function toFlagName(target: string): string {
  return target.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function applyToolSpecificArgs(tool: ToolName, args: Record<string, unknown>): void {
  if (tool === 'screenshot') {
    const ref = args['ref'];
    const x = args['x'];
    const y = args['y'];
    const width = args['width'];
    const height = args['height'];
    delete args['ref'];
    delete args['x'];
    delete args['y'];
    delete args['width'];
    delete args['height'];
    if (typeof ref === 'string' && ref !== '') {
      args['region'] = { ref };
    } else if (
      typeof x === 'number' &&
      typeof y === 'number' &&
      typeof width === 'number' &&
      typeof height === 'number'
    ) {
      args['region'] = { x, y, width, height };
    }
  }

  if (tool === 'drag') {
    const fromX = args['fromX'];
    const fromY = args['fromY'];
    const toX = args['toX'];
    const toY = args['toY'];
    delete args['fromX'];
    delete args['fromY'];
    delete args['toX'];
    delete args['toY'];
    if (typeof fromX === 'number' && typeof fromY === 'number') {
      args['from'] = { x: fromX, y: fromY };
    }
    if (typeof toX === 'number' && typeof toY === 'number') {
      args['to'] = { x: toX, y: toY };
    }
  }
}

export interface RunToolCliOptions {
  socketPath?: string;
  autoStart?: boolean;
  /** Reuse an existing client instead of creating one. */
  client?: DaemonClient;
  /** Defaults to `process.stdout.write`. */
  stdout?: (text: string) => void;
  /** Defaults to `process.stderr.write`. */
  stderr?: (text: string) => void;
  defaultTimeoutMs?: number;
  /** How long to wait for a spawned daemon. Defaults to the client timeout. */
  startTimeoutMs?: number;
}

function writeJson(
  write: (text: string) => void,
  value: unknown,
): void {
  write(`${JSON.stringify(value, null, 2)}\n`);
}

/** The canonical id from a `select_browser` result, for the action guard. */
function selectedBrowserId(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const id = (value as Record<string, unknown>)['browserId'];
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/**
 * Run one tool from the command line. Prints a JSON object to stdout and
 * returns the process exit code (0 on `ok: true`, 1 on an error).
 */
export async function runToolCli(
  toolName: string,
  argv: readonly string[],
  options: RunToolCliOptions = {},
): Promise<number> {
  const out = options.stdout ?? ((text: string): void => void process.stdout.write(text));
  const err = options.stderr ?? ((text: string): void => void process.stderr.write(text));

  let parsed: ParsedCliToolArgs;
  try {
    parsed = parseCliToolArgs(toolName, argv);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    writeJson(out, {
      ok: false,
      error: createToolError(TabPilotErrorCode.INVALID_ARGS, message),
    });
    return 1;
  }

  const ownsClient = options.client === undefined;
  let client = options.client;

  try {
    if (client === undefined) {
      client = new DaemonClient({
        ...(options.socketPath === undefined ? {} : { socketPath: options.socketPath }),
        agentName: parsed.agent ?? 'tabpilot-cli',
        ...(parsed.session === undefined ? {} : { sessionName: parsed.session }),
        ...(parsed.readOnly === true ? { readOnly: true } : {}),
        ...(parsed.replay === true ? { replay: true } : {}),
        autoStart: options.autoStart ?? true,
        ...(options.defaultTimeoutMs === undefined
          ? {}
          : { defaultToolTimeoutMs: options.defaultTimeoutMs }),
        ...(options.startTimeoutMs === undefined
          ? {}
          : { startTimeoutMs: options.startTimeoutMs }),
        stderr: err,
      });
      await client.connect();
    }

    let expectedBrowserId: string | undefined;
    if (parsed.browser !== undefined && parsed.browser !== '') {
      // Accept an immutable browserId or a case-insensitive alias.
      const selected = await client.callTool('select_browser', {
        browserId: parsed.browser,
      });
      if (!selected.ok) {
        writeJson(out, {
          ok: false,
          error: selected.error ?? createToolError(
            TabPilotErrorCode.INTERNAL_ERROR,
            'could not select the browser',
          ),
        });
        return 1;
      }
      expectedBrowserId = selectedBrowserId(selected.result);
    }

    // Guard the two-step selection: if a concurrent client repins this named
    // session before the action lands, fail instead of rerouting.
    const result = await client.callTool(
      parsed.tool,
      parsed.args,
      undefined,
      expectedBrowserId === undefined ? {} : { expectedBrowserId },
    );
    if (!result.ok) {
      writeJson(out, {
        ok: false,
        error: result.error ?? createToolError(
          TabPilotErrorCode.INTERNAL_ERROR,
          'the tool failed without an error',
        ),
        ...(result['_meta'] === undefined ? {} : { _meta: result['_meta'] }),
      });
      return 1;
    }

    writeJson(out, {
      ok: true,
      sessionId: client.sessionId,
      result: result.result ?? null,
      ...(result['_meta'] === undefined ? {} : { _meta: result['_meta'] }),
    });
    return 0;
  } catch (cause) {
    const error =
      cause instanceof DaemonConnectionError
        ? createToolError(cause.code, cause.message, cause.nextStep)
        : createToolError(
            TabPilotErrorCode.INTERNAL_ERROR,
            cause instanceof Error ? cause.message : String(cause),
          );
    writeJson(out, { ok: false, error });
    return 1;
  } finally {
    if (ownsClient) {
      client?.close();
    }
  }
}

/** Human-readable flag list for `tabpilot <tool> --help`. */
export function toolUsage(toolName: string): string {
  const tool = resolveCliToolName(toolName);
  if (tool === undefined) {
    return `unknown tool "${toolName}"`;
  }
  const spec = TOOL_ARG_SPECS[tool];
  const lines = [`Usage: tabpilot ${tool === 'fetch_handle' ? 'fetch' : tool} [options]`];
  if (spec.positionals.length > 0) {
    lines.push(`  positional: ${spec.positionals.join(' ')}`);
  }
  const flags = Object.keys(spec.flags);
  if (flags.length > 0) {
    lines.push(`  options: ${flags.map((name) => `--${name}`).join(' ')}`);
  }
  lines.push(
    '  global: --session <name> --agent <name> --browser <id|alias> --json <object>',
  );
  return lines.join('\n');
}
