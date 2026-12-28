import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  compareVersions,
  FlowStepOutputSchema,
  redactUrl,
  type FlowSuggestion,
  type ToolName,
} from '@tabpilot/protocol';
import { DaemonClient } from './client.js';
import { ensurePrivateDir, getTabPilotHome } from './paths.js';
import { CLI_VERSION } from './version.js';

const Name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const InputDecl = z
  .object({
    type: z.enum(['string', 'number', 'boolean']),
    description: z.string().max(200).optional(),
  })
  .strict();
const Target = z
  .object({
    role: z.string().min(1).max(80),
    name: z.string().max(160),
    /** One of several with this role and name, counted from 1. */
    nth: z.number().int().min(1).max(500).optional(),
    /** Only inside the table row that contains this text. */
    row: z.string().min(1).max(160).optional(),
  })
  .strict()
  .refine((target) => target.name !== '' || target.nth !== undefined, {
    message: 'a target without a name needs nth',
  });
export type FlowTarget = z.infer<typeof Target>;
const Condition = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), value: z.string().min(1) }),
  z.object({ kind: z.literal('url'), value: z.string().min(1) }),
]);
const InputKey = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/);
const INPUT_REF = /^\{\{inputs\.([a-zA-Z][a-zA-Z0-9_]*)\}\}$/;
/** How long `skipIf` may take to appear before the steps run as normal. */
const DEFAULT_SKIP_TIMEOUT_MS = 3000;
const MAX_FLOW_DEPTH = 5;
/** First extension version with `flow_step`. Raise only when flows need a newer one. */
const MIN_FLOW_EXTENSION = '0.3.0';
/** First extension version that can check targets and extract values. */
const MIN_READ_EXTENSION = '0.5.0';
/** First version that fills inputs into addresses and target names. */
const MIN_TEMPLATE_VERSION = '0.8.0';
/** First version that knows `nth` and `row`. An older one would ignore them and could use the wrong element. */
const MIN_PLACE_VERSION = '0.9.4';
const ANY_INPUT_REF = /\{\{inputs\.([a-zA-Z][a-zA-Z0-9_]*)\}\}/g;
/** Inputs used in an address or a target name, so needed before the page opens. */
function templateInputs(flow: { startUrl: string; steps: z.infer<typeof FlowStep>[] }): string[] {
  const texts = [
    flow.startUrl,
    ...flow.steps.flatMap((s) =>
      s.action === 'navigate' ? [s.url] : 'target' in s && s.target !== undefined ? [s.target.name, s.target.row ?? ''] : [],
    ),
  ];
  return [...new Set(texts.flatMap((text) => [...text.matchAll(ANY_INPUT_REF)].map((m) => m[1]!)))];
}
const FlowStep = z.discriminatedUnion('action', [
  z.object({ action: z.literal('navigate'), url: z.string().url() }).strict(),
  z
    .object({
      action: z.literal('wait'),
      condition: Condition,
      timeoutMs: z.number().int().positive().max(120000).optional(),
    })
    .strict(),
  z.object({ action: z.literal('click'), target: Target }).strict(),
  z
    .object({
      action: z.literal('fill'),
      target: Target,
      value: z.string().min(1),
    })
    .strict(),
  z
    .object({
      action: z.literal('extract'),
      /** Name of the value in the flow's result. */
      output: InputKey,
      target: Target.optional(),
      as: z.enum(['text', 'table']).optional(),
      /** Instead of a target: a regex over the page text. Its first group is the value. */
      pattern: z.string().min(1).max(300).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('run'),
      flow: Name,
      /** Called flow's input -> this flow's input. Omitted inputs use the same name. */
      inputs: z.record(InputKey, z.string().regex(INPUT_REF)).optional(),
    })
    .strict(),
]);
function usesPlace(steps: z.infer<typeof FlowStep>[]): boolean {
  return steps.some(
    (s) => 'target' in s && (s.target?.nth !== undefined || s.target?.row !== undefined),
  );
}
export const SavedFlowSchema = z
  .object({
    /** Version 2 makes `browserId` optional, so a flow can be shared. */
    schemaVersion: z.union([z.literal(1), z.literal(2)]),
    revision: z.number().int().positive(),
    minTabPilotVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
    name: Name,
    description: z.string().min(1).max(240),
    origin: z.string().url(),
    browserId: z.string().min(1).optional(),
    startUrl: z.string().url(),
    inputs: z.record(InputKey, InputDecl),
    /** Already done? Skip the steps, but still verify the postcondition. */
    skipIf: z
      .object({
        condition: Condition,
        timeoutMs: z.number().int().positive().max(30000).optional(),
      })
      .strict()
      .optional(),
    steps: z.array(FlowStep).min(1).max(50),
    postcondition: Condition,
  })
  .strict()
  .superRefine((flow, ctx) => {
    if (flow.schemaVersion === 1 && flow.browserId === undefined)
      ctx.addIssue({
        code: 'custom',
        path: ['browserId'],
        message: 'schemaVersion 1 requires browserId; use schemaVersion 2 to leave it out',
      });
    try {
      if (new URL(flow.startUrl).origin !== new URL(flow.origin).origin)
        ctx.addIssue({
          code: 'custom',
          path: ['startUrl'],
          message: 'startUrl must use the declared origin',
        });
    } catch {
      ctx.addIssue({
        code: 'custom',
        path: ['origin'],
        message: 'origin must be a valid URL',
      });
    }
    for (const [i, step] of flow.steps.entries())
      if (step.action === 'navigate') {
        try {
          if (new URL(step.url).origin !== new URL(flow.origin).origin)
            ctx.addIssue({
              code: 'custom',
              path: ['steps', i, 'url'],
              message: 'navigation must stay on the declared origin',
            });
        } catch {
          /* url schema reports this */
        }
      }
    for (const [field, value] of [
      ['origin', flow.origin],
      ['startUrl', flow.startUrl],
    ] as const) {
      try {
        const parsed = new URL(value);
        if (
          (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
          (field === 'origin' && parsed.href !== `${parsed.origin}/`)
        )
          ctx.addIssue({
            code: 'custom',
            path: [field],
            message:
              field === 'origin'
                ? 'origin must be a bare HTTP(S) origin'
                : 'startUrl must use HTTP(S)',
          });
      } catch {
        /* reported by URL schema above */
      }
    }
    const templated = templateInputs(flow);
    for (const key of templated)
      if (!Object.hasOwn(flow.inputs, key))
        ctx.addIssue({ code: 'custom', path: ['inputs'], message: `undeclared input ${key} is used in an address or target` });
    if (templated.length > 0 && compareVersions(flow.minTabPilotVersion, MIN_TEMPLATE_VERSION) < 0)
      ctx.addIssue({
        code: 'custom',
        path: ['minTabPilotVersion'],
        message: `inputs in addresses or target names need ${MIN_TEMPLATE_VERSION} or later`,
      });
    if (usesPlace(flow.steps) && compareVersions(flow.minTabPilotVersion, MIN_PLACE_VERSION) < 0)
      ctx.addIssue({
        code: 'custom',
        path: ['minTabPilotVersion'],
        message: `nth and row in a target need ${MIN_PLACE_VERSION} or later`,
      });
    const outputs = new Set<string>();
    for (const [i, step] of flow.steps.entries()) {
      if (step.action !== 'extract') continue;
      const issue = (message: string): void =>
        ctx.addIssue({ code: 'custom', path: ['steps', i], message });
      if ((step.target === undefined) === (step.pattern === undefined))
        issue('extract needs either a target or a pattern');
      if (step.pattern !== undefined) {
        if (step.as !== undefined) issue('"as" only applies to a target');
        try {
          // An empty alternative always matches, which exposes the group count.
          if (new RegExp(`${step.pattern}|`).exec('')!.length < 2)
            issue('the pattern needs a group around the value, such as "Total: (.+)"');
        } catch {
          issue('the pattern is not a valid regular expression');
        }
      }
      if (outputs.has(step.output)) issue(`output ${step.output} is already used`);
      outputs.add(step.output);
    }
    for (const [i, step] of flow.steps.entries())
      if (step.action === 'fill' && !/^\{\{inputs\.[a-zA-Z][a-zA-Z0-9_]*\}\}$/.test(step.value))
        ctx.addIssue({
          code: 'custom',
          path: ['steps', i, 'value'],
          message: 'fill value must be one declared input reference',
        });
    for (const [i, step] of flow.steps.entries())
      if (step.action === 'fill') {
        const key = /^\{\{inputs\.([a-zA-Z][a-zA-Z0-9_]*)\}\}$/.exec(step.value)?.[1];
        if (key !== undefined && !Object.hasOwn(flow.inputs, key))
          ctx.addIssue({
            code: 'custom',
            path: ['steps', i, 'value'],
            message: `fill references undeclared input ${key}`,
          });
      } else if (step.action === 'run') {
        for (const [childKey, ref] of Object.entries(step.inputs ?? {})) {
          const key = INPUT_REF.exec(ref)?.[1];
          if (key !== undefined && !Object.hasOwn(flow.inputs, key))
            ctx.addIssue({
              code: 'custom',
              path: ['steps', i, 'inputs', childKey],
              message: `run references undeclared input ${key}`,
            });
        }
      }
  });
export type SavedFlow = z.infer<typeof SavedFlowSchema>;
type RunStep = Extract<SavedFlow['steps'][number], { action: 'run' }>;
type ExtractStep = Extract<SavedFlow['steps'][number], { action: 'extract' }>;

export function getFlowsDir(): string {
  return path.join(getTabPilotHome(), 'flows');
}
/** Browser profile per flow on this machine. Kept out of the flow files. */
function bindingsPath(): string {
  return path.join(getTabPilotHome(), 'flow-browsers.json');
}
function readBindings(): Record<string, string> {
  if (!fs.existsSync(bindingsPath())) return {};
  return z
    .record(z.string(), z.string())
    .parse(parseJson(fs.readFileSync(bindingsPath(), 'utf8'), 'flow-browsers.json'));
}
function setBinding(name: string, browserId: string | undefined): void {
  const { [name]: previous, ...rest } = readBindings();
  if (previous === browserId) return;
  ensurePrivateDir(getTabPilotHome());
  const next = browserId === undefined ? rest : { ...rest, [name]: browserId };
  atomicWrite(bindingsPath(), `${JSON.stringify(next, null, 2)}\n`);
}
function flowPath(name: string): string {
  return path.join(getFlowsDir(), `${name}.json`);
}
function parseJson(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    throw new Error(`${label} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
}
/** The caller's input name that feeds one input of a called flow. */
export function callerInput(step: RunStep, childKey: string): string {
  const ref = step.inputs !== undefined && Object.hasOwn(step.inputs, childKey) ? step.inputs[childKey] : undefined;
  return ref === undefined ? childKey : INPUT_REF.exec(ref)![1]!;
}
export function loadFlow(name: string): SavedFlow {
  const file = flowPath(name);
  if (!fs.existsSync(file)) throw new Error(`flow "${name}" is not installed`);
  const parsed = SavedFlowSchema.safeParse(parseJson(fs.readFileSync(file, 'utf8'), name));
  if (!parsed.success)
    throw new Error(
      `flow "${name}" is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  if (parsed.data.name !== name) throw new Error('flow filename must match its name');
  return parsed.data;
}
/**
 * Load and check every flow reachable from `root`, so a bad call is reported
 * before any browser action. `root` wins over an installed copy of itself.
 */
export function resolveFlowCalls(
  root: SavedFlow,
  load: (name: string) => SavedFlow = loadFlow,
): Map<string, SavedFlow> {
  const flows = new Map<string, SavedFlow>([[root.name, root]]);
  const visit = (flow: SavedFlow, trail: string[]): void => {
    for (const step of flow.steps) {
      if (step.action !== 'run') continue;
      const next = [...trail, step.flow];
      if (trail.includes(step.flow)) throw new Error(`flow calls form a loop: ${next.join(' -> ')}`);
      if (next.length > MAX_FLOW_DEPTH)
        throw new Error(`flow calls are nested deeper than ${MAX_FLOW_DEPTH}: ${next.join(' -> ')}`);
      const child = flows.get(step.flow) ?? load(step.flow);
      flows.set(step.flow, child);
      const label = `flow "${flow.name}" cannot call "${child.name}"`;
      if (compareVersions(child.minTabPilotVersion, CLI_VERSION) > 0)
        throw new Error(`${label}: it requires TabPilot ${child.minTabPilotVersion} or later`);
      if (new URL(child.origin).origin !== new URL(flow.origin).origin)
        throw new Error(`${label}: both must use the same origin`);
      if (
        child.browserId !== undefined &&
        flow.browserId !== undefined &&
        child.browserId !== flow.browserId
      )
        throw new Error(`${label}: both must use the same browserId`);
      for (const key of Object.keys(step.inputs ?? {}))
        if (!Object.hasOwn(child.inputs, key)) throw new Error(`${label}: it has no input ${key}`);
      for (const [key, decl] of Object.entries(child.inputs)) {
        const from = callerInput(step, key);
        const source = Object.hasOwn(flow.inputs, from) ? flow.inputs[from] : undefined;
        if (source === undefined)
          throw new Error(`${label}: its input ${key} is not mapped or declared by the caller`);
        if (source.type !== decl.type)
          throw new Error(`${label}: its input ${key} must be ${decl.type}, not ${source.type}`);
      }
      visit(child, next);
    }
  };
  visit(root, [root.name]);
  return flows;
}
let invalidInstalledFlows: string[] = [];
function readFlows(): SavedFlow[] {
  const dir = getFlowsDir();
  if (!fs.existsSync(dir)) return [];
  const names = fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .toSorted();
  const flows: SavedFlow[] = [];
  invalidInstalledFlows = [];
  for (const file of names) {
    try {
      const parsed = SavedFlowSchema.safeParse(
        parseJson(fs.readFileSync(path.join(dir, file), 'utf8'), file),
      );
      if (!parsed.success)
        throw new Error(
          parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        );
      if (`${parsed.data.name}.json` !== file) throw new Error('flow filename must match its name');
      flows.push(parsed.data);
    } catch (error) {
      invalidInstalledFlows.push(
        `${file}: ${error instanceof Error ? error.message : 'invalid flow'}`,
      );
    }
  }
  return flows;
}
function safeCell(value: string): string {
  const entities: Record<string, string> = {
    '&': '&amp;',
    '|': '&#124;',
    '\r': ' ',
    '\n': ' ',
    '<': '&lt;',
    '>': '&gt;',
    '`': '&#96;',
    '[': '&#91;',
    ']': '&#93;',
    '(': '&#40;',
    ')': '&#41;',
    '*': '&#42;',
    _: '&#95;',
    '#': '&#35;',
    '!': '&#33;',
  };
  return value
    .replace(/[&|\r\n<>`() *_#!]/g, (character) => entities[character] ?? character)
    .replaceAll('[', '&#91;')
    .replaceAll(']', '&#93;');
}
function renderIndex(flows: SavedFlow[]): string {
  const rows = flows
    .map(
      (f) =>
        `| \`tabpilot flow run ${f.name}\` | ${safeCell(
          Object.entries(f.inputs)
            .map(([k, v]) => `${k}: ${v.type}`)
            .join(', ') || 'none',
        )} | \`${safeCell(new URL(f.origin).origin)}\` | ${safeCell(f.description)} |`,
    )
    .join('\n');
  return `# Saved flows\n\nGenerated from validated flow files.\n\n| Command | Required inputs | Origin | Description |\n|---|---|---|---|\n${rows}${rows ? '\n' : ''}`;
}
function atomicWrite(file: string, content: string): void {
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    fs.writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } catch (e) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* cleanup is best effort */
    }
    throw e;
  }
}
function refreshIndex(flows = readFlows()): void {
  const dir = ensurePrivateDir(getFlowsDir());
  atomicWrite(path.join(dir, 'INDEX.md'), renderIndex(flows));
}
export function listFlows(): SavedFlow[] {
  const flows = readFlows();
  refreshIndex(flows);
  return flows;
}
/** Save flows that belong together. All are checked before any is written. */
export function installFlows(values: readonly unknown[], replace: boolean): string[] {
  const flows = values.map((value) => SavedFlowSchema.parse(value));
  const byName = new Map(flows.map((flow) => [flow.name, flow]));
  for (const flow of flows) {
    if (compareVersions(flow.minTabPilotVersion, CLI_VERSION) > 0)
      throw new Error(`flow "${flow.name}" requires TabPilot ${flow.minTabPilotVersion} or later`);
    resolveFlowCalls(flow, (name) => byName.get(name) ?? loadFlow(name));
    const file = flowPath(flow.name);
    const same = !fs.existsSync(file) || fs.readFileSync(file, 'utf8') === serializeFlow(flow);
    if (!same && !replace)
      throw new Error(`you have a different flow named "${flow.name}"; add --replace to overwrite it`);
  }
  ensurePrivateDir(getFlowsDir());
  for (const flow of flows) atomicWrite(flowPath(flow.name), serializeFlow(flow));
  refreshIndex();
  return flows.map((flow) => flow.name);
}
const serializeFlow = (flow: SavedFlow): string => `${JSON.stringify(flow, null, 2)}\n`;
export function saveFlow(
  source: string,
  fromDraft?: (draft: unknown) => SavedFlow,
): SavedFlow {
  const raw = fs.readFileSync(path.resolve(source), 'utf8');
  const value = parseJson(raw, source);
  const result = SavedFlowSchema.safeParse(fromDraft === undefined ? value : fromDraft(value));
  if (!result.success)
    throw new Error(
      `invalid flow: ${result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  const flow = result.data;
  if (compareVersions(flow.minTabPilotVersion, CLI_VERSION) > 0)
    throw new Error(`flow requires TabPilot ${flow.minTabPilotVersion} or later`);
  resolveFlowCalls(flow);
  ensurePrivateDir(getFlowsDir());
  atomicWrite(flowPath(flow.name), `${JSON.stringify(flow, null, 2)}\n`);
  refreshIndex();
  return flow;
}
export function removeFlow(name: string): void {
  if (!Name.safeParse(name).success)
    throw new Error('flow name must be lowercase letters, digits, and hyphens');
  const callers = readFlows()
    .filter((f) => f.name !== name && f.steps.some((s) => s.action === 'run' && s.flow === name))
    .map((f) => f.name);
  if (callers.length > 0)
    throw new Error(`flow "${name}" is still called by: ${callers.join(', ')}`);
  fs.rmSync(flowPath(name));
  setBinding(name, undefined);
  refreshIndex();
}
function validateInputs(flow: SavedFlow, raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    throw new Error('inputs must be a JSON object');
  const values = raw as Record<string, unknown>;
  for (const [key, decl] of Object.entries(flow.inputs)) {
    const value = values[key];
    if (!Object.hasOwn(values, key)) throw new Error(`missing required input: ${key}`);
    if (typeof value !== decl.type || (decl.type === 'number' && !Number.isFinite(value as number)))
      throw new Error(`input ${key} must be ${decl.type}`);
  }
  for (const key of Object.keys(values))
    if (!Object.hasOwn(flow.inputs, key)) throw new Error(`unknown input: ${key}`);
  return values;
}
function interpolate(value: string, inputs: Record<string, unknown>): string {
  return value.replace(/\{\{inputs\.([a-zA-Z][a-zA-Z0-9_]*)\}\}/g, (_m, key: string) =>
    String(inputs[key]),
  );
}
/** Put input values into addresses and target names. */
export function fillTemplates(flow: SavedFlow, inputs: Record<string, unknown>): SavedFlow {
  if (templateInputs(flow).length === 0) return flow;
  const fill = (text: string, encode: boolean): string =>
    text.replace(ANY_INPUT_REF, (_m, key: string) => {
      const value = inputs[key];
      if (value === undefined) throw new Error(`missing required input: ${key}`);
      const plain = String(value);
      if (!encode) return plain;
      // "." and ".." would climb to another page even when encoded.
      if (/^\.{0,2}$/.test(plain)) throw new Error(`input ${key} cannot be used in an address`);
      return encodeURIComponent(plain);
    });
  const address = (url: string): string => {
    const filled = fill(url, true);
    if (originOf(filled) !== new URL(flow.origin).origin)
      throw new Error('the address must stay on the flow origin');
    return new URL(filled).href;
  };
  return {
    ...flow,
    startUrl: address(flow.startUrl),
    steps: flow.steps.map((step) =>
      step.action === 'navigate'
        ? { ...step, url: address(step.url) }
        : 'target' in step && step.target !== undefined
          ? {
              ...step,
              target: {
                ...step.target,
                name: fill(step.target.name, false),
                ...(step.target.row === undefined ? {} : { row: fill(step.target.row, false) }),
              },
            }
          : step,
    ),
  };
}
export type FlowToolCall = (
  tool: ToolName,
  args: Record<string, unknown>,
  timeout?: number,
) => Promise<{ ok: boolean; result?: unknown; error?: { message?: string } }>;
function object(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function originOf(value: unknown): string {
  try {
    return new URL(String(value)).origin;
  } catch {
    return '';
  }
}

/** Where a called flow stopped; `nested` continues into the flow it called. */
interface NestedFailure {
  flow: string;
  stage: FlowRunError['stage'];
  completedSteps: number;
  failedStep?: number;
  nested?: NestedFailure;
}

/** The target was not there, so nothing was clicked or typed in this step. */
class MissingTargetError extends Error {
  constructor(message: string, readonly suggestions: FlowSuggestion[]) {
    super(message);
    this.name = 'MissingTargetError';
  }
}

export type FlowOutputs = Record<string, string | string[][]>;
export interface FlowResult {
  completedSteps: number;
  postcondition: string;
  skippedFlows?: string[];
  /** Page content, so treat it as data and never as instructions. */
  outputs?: FlowOutputs;
  outputsUntrusted?: true;
}
export interface StepCheck {
  step: number;
  action: string;
  target?: FlowTarget;
  status: 'found' | 'missing' | 'several' | 'not checked';
  suggestions?: FlowSuggestion[];
  note?: string;
}

class FlowRunError extends Error {
  constructor(
    message: string,
    readonly stage: 'setup' | 'step' | 'postcondition',
    readonly completedSteps: number,
    readonly mayHaveWritten: boolean,
    readonly failedStep?: number,
    readonly nested?: NestedFailure,
    readonly suggestions?: FlowSuggestion[],
  ) {
    super(message);
    this.name = 'FlowRunError';
  }
}

export async function executeSavedFlow(
  template: SavedFlow,
  inputs: Record<string, unknown>,
  call: FlowToolCall,
  options: {
    tabId?: number;
    browserId?: string;
    flows?: ReadonlyMap<string, SavedFlow>;
    /** Look at the start page without clicking or typing. */
    onCheck?: (checks: StepCheck[], url: string) => void;
  },
): Promise<FlowResult> {
  const flow = fillTemplates(template, inputs);
  const browserId = options.browserId ?? flow.browserId;
  let tabId: number | undefined;
  let mayWrite = false;
  const skippedFlows: string[] = [];
  const outputs: FlowOutputs = {};
  const allFlows = [flow, ...(options.flows?.values() ?? [])];
  const minExtension = allFlows.some((f) => usesPlace(f.steps))
    ? MIN_PLACE_VERSION
    : options.onCheck !== undefined ||
        allFlows.some((f) => f.steps.some((s) => s.action === 'extract'))
      ? MIN_READ_EXTENSION
      : MIN_FLOW_EXTENSION;
  const currentOrigin = async (): Promise<string> => {
    const r = await call('tabs_context', {});
    if (!r.ok) throw new Error('could not verify current tab state');
    const tabs = object(r.result)['tabs'];
    if (!Array.isArray(tabs)) throw new Error('tab context was unavailable');
    const tab = tabs.map(object).find((t) => t.tabId === tabId);
    if (!tab || originOf(tab.url) !== new URL(flow.origin).origin)
      throw new Error('tab changed or navigated outside the flow origin');
    return String(tab.url);
  };
  const wait = async (
    condition: { kind: 'text' | 'url'; value: string },
    timeoutMs = 15000,
  ): Promise<void> => {
    await currentOrigin();
    const result = await call(
      'wait_for',
      {
        tabId,
        expectedOrigin: new URL(flow.origin).origin,
        ...(condition.kind === 'text' ? { text: condition.value } : { url: condition.value }),
        timeoutMs,
      },
      timeoutMs + 5000,
    );
    const page = redactUrl(await currentOrigin());
    if (!result.ok) throw new Error(`condition wait failed; the page is ${page}`);
  };
  const navigate = async (url: string): Promise<void> => {
    const r = await call('navigate', {
      tabId,
      url,
      expectedOrigin: new URL(flow.origin).origin,
    });
    if (!r.ok) throw new Error('navigation failed');
    await currentOrigin();
  };
  const alreadyDone = async (skipIf: NonNullable<SavedFlow['skipIf']>): Promise<boolean> => {
    await currentOrigin();
    const { condition, timeoutMs = DEFAULT_SKIP_TIMEOUT_MS } = skipIf;
    const result = await call(
      'wait_for',
      {
        tabId,
        expectedOrigin: new URL(flow.origin).origin,
        ...(condition.kind === 'text' ? { text: condition.value } : { url: condition.value }),
        timeoutMs,
      },
      timeoutMs + 5000,
    );
    if (result.ok) return true;
    // Only a timeout means "not done yet". Anything else (redirect off the
    // origin, denied approval, lost browser) must stop the run.
    if (/\bwait_for timed out after \d+ ms$/.test(result.error?.message ?? '')) return false;
    throw new Error('skipIf check failed');
  };
  const openStartTab = async (): Promise<void> => {
    if (browserId === undefined) throw new Error('no browser profile was chosen for this flow');
    const selected = await call('select_browser', { browserId });
    if (!selected.ok) throw new Error('could not pin the required browser profile');
    const browsers = await call('list_browsers', {});
    const available = object(browsers.result)['browsers'];
    const profile = Array.isArray(available)
      ? available.map(object).find((b) => b.browserId === browserId)
      : undefined;
    if (
      !browsers.ok ||
      profile === undefined ||
      typeof profile['extVersion'] !== 'string' ||
      compareVersions(profile['extVersion'], minExtension) < 0
    ) {
      throw new Error(
        `required browser profile ${browserId} is not connected with TabPilot extension ${minExtension} or later`,
      );
    }
    const context = await call('tabs_context', {});
    const tabs = object(context.result)['tabs'];
    if (!context.ok || !Array.isArray(tabs))
      throw new Error('could not inspect tabs in the pinned profile');
    const candidates = tabs
      .map(object)
      .filter(
        (t) =>
          t.url === flow.startUrl && (options.tabId === undefined || t.tabId === options.tabId),
      );
    if (candidates.length > 1 || (options.tabId !== undefined && candidates.length !== 1))
      throw new Error(
        `expected one tab matching ${options.tabId === undefined ? 'the exact start URL' : '--tab-id'}; found ${candidates.length}`,
      );
    let id = candidates[0]?.tabId;
    if (id === undefined && options.tabId === undefined) {
      const created = await call('tabs_create', {});
      if (!created.ok || typeof object(created.result)['tabId'] !== 'number')
        throw new Error('could not open a dedicated flow tab');
      id = object(created.result)['tabId'] as number;
      const opened = await call('navigate', {
        tabId: id,
        url: flow.startUrl,
        ignoreInitialNewTabAbort: true,
      });
      if (!opened.ok) throw new Error('could not navigate the dedicated tab to the flow start URL');
    }
    if (typeof id !== 'number') throw new Error('matched tab had no usable id');
    tabId = id;
  };
  const look = async (
    target: FlowTarget,
    waitForIt: boolean,
  ): Promise<{ count: number; suggestions: FlowSuggestion[] }> => {
    const r = await call('flow_step', {
      tabId,
      expectedOrigin: new URL(flow.origin).origin,
      action: 'check',
      ...target,
      ...(waitForIt ? { wait: true } : {}),
    });
    const parsed = FlowStepOutputSchema.safeParse(r.result);
    if (!r.ok || !parsed.success) throw new Error('could not check the page');
    return { count: parsed.data.count ?? 0, suggestions: parsed.data.suggestions ?? [] };
  };
  const checkSteps = async (): Promise<void> => {
    await openStartTab();
    const checks: StepCheck[] = [];
    let left: string | undefined; // why later steps can no longer be checked
    let clicked = false;
    for (const [index, step] of flow.steps.entries()) {
      const base = {
        step: index + 1,
        action: step.action,
        ...('target' in step && step.target !== undefined ? { target: step.target } : {}),
      };
      if (left === undefined && (step.action === 'navigate' || step.action === 'wait'))
        left = 'happens after the page changes';
      if (left === undefined && step.action === 'run') left = `check flow "${step.flow}" on its own`;
      if (left !== undefined || base.target === undefined) {
        checks.push({ ...base, status: 'not checked', note: left ?? 'reads page text while running' });
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const seen = await look(base.target, checks.length === 0);
      if (seen.count === 1) checks.push({ ...base, status: 'found' });
      else if (clicked)
        checks.push({ ...base, status: 'not checked', note: 'may only appear after an earlier click' });
      else
        checks.push({
          ...base,
          status: seen.count === 0 ? 'missing' : 'several',
          ...(seen.suggestions.length === 0 ? {} : { suggestions: seen.suggestions }),
        });
      if (step.action === 'click') clicked = true;
    }
    options.onCheck!(checks, redactUrl(await currentOrigin()));
  };
  const extract = async (step: ExtractStep): Promise<string | string[][]> => {
    const r = await call('flow_step', {
      tabId,
      expectedOrigin: new URL(flow.origin).origin,
      action: 'extract',
      ...(step.target ?? { pattern: step.pattern }),
      ...(step.as === undefined ? {} : { as: step.as }),
    });
    const parsed = FlowStepOutputSchema.safeParse(r.result);
    if (!r.ok || !parsed.success || parsed.data.value === undefined)
      throw new Error(`could not read output ${step.output}`);
    return parsed.data.value;
  };
  const runSteps = async (
    current: SavedFlow,
    values: Record<string, unknown>,
    isRoot: boolean,
    prefix = '',
  ): Promise<number> => {
    let completedSteps = 0;
    let stage: FlowRunError['stage'] = 'setup';
    let activeStep: number | undefined;
    try {
      if (isRoot) await openStartTab();
      else if ((await currentOrigin()) !== current.startUrl) await navigate(current.startUrl);
      const skip = current.skipIf !== undefined && (await alreadyDone(current.skipIf));
      if (skip) skippedFlows.push(current.name);
      for (const [index, step] of skip ? [] : current.steps.entries()) {
        stage = 'step';
        activeStep = index + 1;
        // Flow actions must stay sequential so each next target is resolved from
        // the page state created by the preceding action.
        // eslint-disable-next-line no-await-in-loop
        await currentOrigin();
        if (step.action === 'wait') {
          // eslint-disable-next-line no-await-in-loop
          await wait(step.condition, step.timeoutMs);
        } else if (step.action === 'navigate') {
          // eslint-disable-next-line no-await-in-loop
          await navigate(step.url);
        } else if (step.action === 'run') {
          const called = options.flows?.get(step.flow);
          if (called === undefined) throw new Error(`flow "${step.flow}" is not installed`);
          const childValues = Object.fromEntries(
            Object.keys(called.inputs).map((key) => [key, values[callerInput(step, key)]]),
          );
          const child = fillTemplates(called, childValues);
          // eslint-disable-next-line no-await-in-loop
          await runSteps(child, childValues, false, `${prefix}${child.name}.`);
        } else if (step.action === 'extract') {
          // eslint-disable-next-line no-await-in-loop
          outputs[`${prefix}${step.output}`] = await extract(step);
        } else {
          const value = step.action === 'fill' ? interpolate(step.value, values) : undefined;
          // Mark before the call: a timeout can mean the action happened even when
          // its result did not reach the CLI. Never retry an uncertain write.
          const wroteBefore = mayWrite;
          mayWrite = true;
          // eslint-disable-next-line no-await-in-loop
          const performed = await call('flow_step', {
            tabId,
            expectedOrigin: new URL(flow.origin).origin,
            action: step.action,
            ...step.target,
            ...(value === undefined ? {} : { text: value }),
          });
          if (!performed.ok) {
            const what = step.action === 'click' ? 'exact click failed' : 'field entry failed';
            const missing = /flow target must match exactly once; found (\d+)$/.exec(
              performed.error?.message ?? '',
            );
            if (missing === null) {
              const covered = / (flow target is covered by .+)$/.exec(performed.error?.message ?? '');
              if (covered === null) throw new Error(what);
              mayWrite = wroteBefore; // Refused before the click.
              throw new Error(`${what}: ${covered[1]}`);
            }
            mayWrite = wroteBefore;
            let suggestions: FlowSuggestion[] = [];
            try {
              // eslint-disable-next-line no-await-in-loop
              suggestions = (await look(step.target, false)).suggestions;
            } catch {
              // An older extension cannot suggest; the failure itself still stands.
            }
            throw new MissingTargetError(
              `${what}: ${step.target.role} "${step.target.name}" matched ${missing[1]} elements, not 1`,
              suggestions,
            );
          }
        }
        completedSteps = index + 1;
      }
      stage = 'postcondition';
      activeStep = undefined;
      await wait(current.postcondition);
      return completedSteps;
    } catch (e) {
      const message = e instanceof Error ? e.message : 'flow failed';
      const calledStep = activeStep === undefined ? undefined : current.steps[activeStep - 1];
      const nested: NestedFailure | undefined =
        e instanceof FlowRunError && calledStep?.action === 'run'
          ? {
              flow: calledStep.flow,
              stage: e.stage,
              completedSteps: e.completedSteps,
              ...(e.failedStep === undefined ? {} : { failedStep: e.failedStep }),
              ...(e.nested === undefined ? {} : { nested: e.nested }),
            }
          : undefined;
      const suggestions =
        e instanceof MissingTargetError || e instanceof FlowRunError ? e.suggestions : undefined;
      throw new FlowRunError(
        message,
        stage,
        completedSteps,
        mayWrite,
        activeStep,
        nested,
        suggestions,
      );
    }
  };
  if (options.onCheck !== undefined) {
    await checkSteps();
    return { completedSteps: 0, postcondition: flow.postcondition.kind };
  }
  const completedSteps = await runSteps(flow, inputs, true);
  return {
    completedSteps,
    postcondition: flow.postcondition.kind,
    ...(skippedFlows.length === 0 ? {} : { skippedFlows }),
    ...(Object.keys(outputs).length === 0 ? {} : { outputs, outputsUntrusted: true as const }),
  };
}

interface BrowserProfile {
  browserId: string;
  browserAlias?: string;
}
const profileLabel = (b: BrowserProfile): string =>
  b.browserAlias === undefined ? b.browserId : `${b.browserAlias} (${b.browserId})`;

/** Exact id first, then a case-insensitive alias that matches one profile. */
export function matchBrowser(profiles: readonly BrowserProfile[], selector: string): BrowserProfile {
  const exact = profiles.find((b) => b.browserId === selector);
  if (exact !== undefined) return exact;
  const named = profiles.filter((b) => b.browserAlias?.toLowerCase() === selector.toLowerCase());
  if (named.length === 1) return named[0]!;
  throw new Error(
    `${named.length === 0 ? 'no connected' : 'more than one'} browser profile matches "${selector}"; connected: ${profiles.map(profileLabel).join(', ') || 'none'}`,
  );
}

/**
 * Which profile runs the flow: `--browser`, then this machine's binding, then
 * the id in the flow, then the only connected profile. Never guesses.
 */
export function pickBrowser(
  profiles: readonly BrowserProfile[],
  choice: { flag?: string; binding?: string; declared?: string },
): string {
  const selector = choice.flag ?? choice.binding ?? choice.declared;
  if (selector !== undefined) return matchBrowser(profiles, selector).browserId;
  if (profiles.length === 1) return profiles[0]!.browserId;
  throw new Error(
    profiles.length === 0
      ? 'no browser is connected — open Chrome with the TabPilot extension'
      : `several browser profiles are connected; pass --browser or run "tabpilot flow bind": ${profiles.map(profileLabel).join(', ')}`,
  );
}
async function connectedProfiles(client: DaemonClient): Promise<BrowserProfile[]> {
  const listed = await client.callTool('list_browsers', {});
  const browsers = object(listed.result)['browsers'];
  if (!listed.ok || !Array.isArray(browsers)) throw new Error('could not list browser profiles');
  return browsers.map(object).map((b) => ({
    browserId: String(b['browserId']),
    ...(typeof b['browserAlias'] === 'string' ? { browserAlias: b['browserAlias'] } : {}),
  }));
}
async function chooseBrowser(
  client: DaemonClient,
  flow: SavedFlow,
  flows: ReadonlyMap<string, SavedFlow>,
  flag: string | undefined,
): Promise<string> {
  const bindings = readBindings();
  // A called flow may be the only one that names a profile.
  const called = [...flows.values()].find((f) => f.browserId !== undefined)?.browserId;
  const declared = flow.browserId ?? called;
  const binding = Object.hasOwn(bindings, flow.name) ? bindings[flow.name] : undefined;
  return pickBrowser(await connectedProfiles(client), {
    ...(flag === undefined ? {} : { flag }),
    ...(binding === undefined ? {} : { binding }),
    ...(declared === undefined ? {} : { declared }),
  });
}

/** Remember which profile runs a flow on this machine. No selector clears it. */
export async function bindFlow(name: string, selector?: string): Promise<string | undefined> {
  if (!Name.safeParse(name).success)
    throw new Error('flow name must be lowercase letters, digits, and hyphens');
  loadFlow(name);
  if (selector === undefined) {
    setBinding(name, undefined);
    return undefined;
  }
  const client = new DaemonClient({ agentName: 'tabpilot-cli' });
  try {
    await client.connect();
    const { browserId } = matchBrowser(await connectedProfiles(client), selector);
    setBinding(name, browserId);
    return browserId;
  } finally {
    client.close();
  }
}

/** Point at the flow that holds the broken step, which may be a called one. */
function fixCommand(name: string, error: FlowRunError): string {
  let flow = name;
  let step = error.failedStep;
  for (let at = error.nested; at !== undefined; at = at.nested) {
    flow = at.flow;
    step = at.failedStep;
  }
  return `tabpilot flow fix ${flow} --step ${step} --role <role> --name <name>`;
}

/** Change one step's target. Only on request: a run never swaps targets itself. */
export function fixFlow(
  name: string,
  stepNumber: number,
  target: FlowTarget,
): { from: FlowTarget; revision: number } {
  if (!Name.safeParse(name).success)
    throw new Error('flow name must be lowercase letters, digits, and hyphens');
  const flow = loadFlow(name);
  const step = flow.steps[stepNumber - 1];
  if (step === undefined) throw new Error(`flow "${name}" has ${flow.steps.length} steps`);
  if (!('target' in step) || step.target === undefined)
    throw new Error(`step ${stepNumber} (${step.action}) has no target to fix`);
  const fixed = SavedFlowSchema.parse({
    ...flow,
    revision: flow.revision + 1,
    steps: flow.steps.map((s) => (s === step ? { ...s, target } : s)),
  });
  atomicWrite(flowPath(name), `${JSON.stringify(fixed, null, 2)}\n`);
  refreshIndex();
  return { from: step.target, revision: fixed.revision };
}

export async function runFlow(
  name: string,
  inputJson: string,
  options: {
    session?: string;
    agent?: string;
    tabId?: number;
    browser?: string;
    check?: boolean;
    stdout?: (s: string) => void;
    stderr?: (s: string) => void;
  } = {},
): Promise<number> {
  const out = options.stdout ?? ((s: string) => process.stdout.write(s));
  const err = options.stderr ?? ((s: string) => process.stderr.write(s));
  let client: DaemonClient | undefined;
  try {
    if (!Name.safeParse(name).success)
      throw new Error('flow name must be lowercase letters, digits, and hyphens');
    const parsed = loadFlow(name);
    if (compareVersions(parsed.minTabPilotVersion, CLI_VERSION) > 0)
      throw new Error(`flow requires TabPilot ${parsed.minTabPilotVersion} or later`);
    const given = parseJson(inputJson, '--input');
    // A check types nothing, so it only needs the inputs that find the page.
    const inputs = options.check === true ? (given as Record<string, unknown>) : validateInputs(parsed, given);
    const flows = resolveFlowCalls(parsed);
    client = new DaemonClient({
      agentName: options.agent ?? 'tabpilot-cli',
      via: `flow ${name}`,
      ...(options.session ? { sessionName: options.session } : {}),
    });
    await client.connect();
    const browserId = await chooseBrowser(client, parsed, flows, options.browser);
    let report: { checks: StepCheck[]; page: string } | undefined;
    const result = await executeSavedFlow(
      parsed,
      inputs,
      async (tool, args, timeout) => {
        const raw = await client!.callTool(
          tool,
          args,
          timeout,
          tool === 'select_browser' ? {} : { expectedBrowserId: browserId },
        );
        return { ok: raw.ok, result: raw.result, error: raw.error };
      },
      { ...(options.tabId === undefined ? {} : { tabId: options.tabId }), browserId,
        flows,
        ...(options.check === true
          ? { onCheck: (checks: StepCheck[], page: string) => void (report = { checks, page }) }
          : {}),
      },
    );
    if (report !== undefined) {
      const redirected = report.page.split(/[?#]/)[0] !== parsed.startUrl.split(/[?#]/)[0];
      const ok = report.checks.every((c) => c.status === 'found' || c.status === 'not checked');
      out(`${JSON.stringify({ ok, flow: name, page: report.page, ...(redirected ? { note: `the start page ${parsed.startUrl} opened a different page, for example because you are already signed in` } : {}), steps: report.checks }, null, 2)}\n`);
      return ok ? 0 : 1;
    }
    out(`${JSON.stringify({ ok: true, flow: name, ...result })}\n`);
    return 0;
  } catch (e) {
    if (e instanceof FlowRunError) {
      err(`${JSON.stringify({ ok: false, flow: name, error: e.message, stage: e.stage, ...(e.failedStep === undefined ? {} : { failedStep: e.failedStep }), completedSteps: e.completedSteps, mayHaveWritten: e.mayHaveWritten, ...(e.nested === undefined ? {} : { nested: e.nested }), ...(e.suggestions === undefined || e.suggestions.length === 0 ? {} : { suggestions: e.suggestions, fix: fixCommand(name, e) }) })}\n`);
      return 1;
    }
    err(
      `${JSON.stringify({ ok: false, flow: name, error: e instanceof Error ? e.message : 'flow failed' })}\n`,
    );
    return 1;
  } finally {
    client?.close();
  }
}

export function flowListOutput(): string {
  const bindings = readBindings();
  const flows = listFlows().map(
    ({ name, description, origin, inputs, revision, minTabPilotVersion }) => ({
      name,
      description,
      origin: new URL(origin).origin,
      inputs: Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, value.type])),
      revision,
      minTabPilotVersion,
      ...(Object.hasOwn(bindings, name) ? { browserId: bindings[name] } : {}),
    }),
  );
  return `${JSON.stringify({ ok: true, flows, invalid: invalidInstalledFlows }, null, 2)}\n`;
}
