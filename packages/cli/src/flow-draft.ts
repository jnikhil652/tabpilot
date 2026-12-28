/** Turn a journalled session into a saved-flow draft. */

import { z } from 'zod';

import { SavedFlowSchema, type SavedFlow } from './flows.js';
import type { JournalEntry } from './journal.js';
import { CLI_VERSION } from './version.js';

type Step = SavedFlow['steps'][number];
type Condition = SavedFlow['postcondition'];

const DraftSchema = z
  .object({
    draft: z.literal(true),
    /** Actions that could not be turned into a step. Saving needs this empty. */
    problems: z.array(z.string()),
    /** Worth a look, but saving is allowed. */
    notes: z.array(z.string()).optional(),
    suggestedCheck: z.object({ kind: z.enum(['text', 'url']), value: z.string() }).optional(),
    flow: z.record(z.string(), z.unknown()),
  })
  .strict();
export type FlowDraft = z.infer<typeof DraftSchema>;

export function isDraft(value: unknown): boolean {
  return typeof value === 'object' && value !== null && 'draft' in value;
}

const ACTIONS = new Set([
  'navigate', 'click', 'type', 'form_input', 'key', 'drag', 'file_upload',
  'upload_image', 'eval_js', 'dialog', 'flow_step',
]);

function originOf(url: string | undefined): string | undefined {
  try {
    const { origin, protocol } = new URL(url ?? '');
    return protocol === 'http:' || protocol === 'https:' ? origin : undefined;
  } catch {
    return undefined;
  }
}

const ID_SEGMENT = /^(?:\d+|[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f-]{27}|(?=.*\d)[\w-]{16,})$/i;

/** Matches this page whatever its query; ids in the path may differ next time. */
function pagePattern(url: string): string {
  const { origin, pathname } = new URL(url);
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const route = pathname
    .split('/')
    .map((part) => (ID_SEGMENT.test(part) ? '[^/?#]+' : escape(part)))
    .join('/');
  return `^${escape(origin)}${route}(?:[?#]|$)`;
}

function inputName(label: string, taken: Record<string, unknown>): string {
  const words = label.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, ' ').trim().split(' ');
  const camel = words
    .map((w, i) => (i === 0 ? w.toLowerCase() : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
    .join('')
    .slice(0, 40);
  const base = /^[a-zA-Z]/.test(camel) ? camel : 'value';
  let name = base;
  for (let n = 2; Object.hasOwn(taken, name); n += 1) name = `${base}${n}`;
  return name;
}

export function buildDraft(
  entries: readonly JournalEntry[],
  meta: { name: string; description: string },
): FlowDraft {
  const problems: string[] = [];
  const notes: string[] = [];
  const steps: Step[] = [];
  const inputs: SavedFlow['inputs'] = {};
  const fields = new Map<string, string>();
  const actions = entries.filter((e) => e.ok && e.surface === 'browser' && ACTIONS.has(e.tool) &&
    !(e.tool === 'flow_step' && ['check', 'extract'].includes(String(e.args['action']))));

  const first = actions[0];
  const requested = first?.tool === 'navigate' ? first.args['url'] : undefined;
  const startUrl = typeof requested === 'string' ? requested : first?.url;
  const origin = originOf(startUrl);
  if (first === undefined) problems.push('the session has no actions to save');
  else if (origin === undefined) problems.push('the first action was not on a web page');

  const navigateTo = (url: string, what: string): void => {
    if (originOf(url) !== origin) problems.push(`${what}: a flow must stay on ${origin}`);
    else if (url.includes('redacted')) problems.push(`${what}: the address held a secret that was removed`);
    else steps.push({ action: 'navigate', url });
  };

  let page: string | undefined;
  for (const [index, entry] of actions.entries()) {
    const { tool, args, target } = entry;
    const label = target?.name ? `${target.role} "${target.name}"` : 'an element without a name';
    const where = `action ${index + 1} (${tool})`;
    if (tool === 'navigate') {
      if (typeof args['url'] !== 'string') problems.push(`${where}: back, forward and reload cannot be saved`);
      else if (index > 0) navigateTo(args['url'], where);
      else if (args['url'].includes('redacted'))
        problems.push(`${where}: the address held a secret that was removed`);
      continue;
    }
    if (entry.url !== undefined && originOf(entry.url) !== origin) {
      problems.push(`${where}: a flow must stay on ${origin}`);
      continue;
    }
    if (entry.url !== undefined) {
      // The action before opened another page: wait for it, so the next step
      // cannot act on the old one.
      const pattern = pagePattern(entry.url);
      if (page !== undefined && pattern !== page && steps.at(-1)?.action === 'click')
        steps.push({ action: 'wait', condition: { kind: 'url', value: pattern } });
      page = pattern;
    }
    if (tool === 'flow_step') {
      problems.push(`${where}: part of another saved flow; call that flow with a "run" step`);
      continue;
    }
    if (tool !== 'click' && tool !== 'type' && tool !== 'form_input') {
      problems.push(`${where}: this action cannot be saved in a flow`);
      continue;
    }
    if (target === undefined) {
      problems.push(`${where}: no element was recorded; use a ref from read_page or find`);
      continue;
    }
    const samePage = originOf(target.href) === origin && target.href?.includes('redacted') !== true;
    if (tool === 'click' && target.href !== undefined && !target.unique && (samePage || target.nth === undefined)) {
      // Several links share this name, but the address says which one it was. A
      // download from another site is clicked instead: its address often expires.
      navigateTo(target.href, where);
      continue;
    }
    const placed = target.name === '' || !target.unique;
    if (target.role === '' || (placed && target.nth === undefined)) {
      problems.push(`${where}: ${label} is not the only match on the page`);
      continue;
    }
    const flowTarget = {
      role: target.role,
      name: target.name,
      ...(placed ? { nth: target.nth } : {}),
    };
    if (placed)
      notes.push(
        `${where}: uses ${target.role} "${target.name}" number ${target.nth} on the page, whatever is there next time; in a table, add "row" with text from the right row`,
      );
    if (tool === 'click' || typeof args['checked'] === 'boolean') {
      steps.push({ action: 'click', target: flowTarget });
      continue;
    }
    // Typing into the same field again replaces the earlier value.
    const key = `${entry.url ?? ''}|${target.role}|${target.name}|${flowTarget.nth ?? ''}`;
    const previous = steps.at(-1);
    const repeats =
      previous?.action === 'fill' &&
      previous.target.role === target.role &&
      previous.target.name === target.name &&
      previous.target.nth === flowTarget.nth;
    if (!repeats) {
      const input = fields.get(key) ?? inputName(target.name, inputs);
      fields.set(key, input);
      inputs[input] = { type: 'string', description: (target.name || target.role).slice(0, 200) };
      steps.push({ action: 'fill', target: flowTarget, value: `{{inputs.${input}}}` });
    }
    if (args['submit'] === true)
      problems.push(`${where}: Enter was pressed to submit; click the submit button instead`);
  }
  if (first !== undefined && steps.length === 0 && problems.length === 0)
    problems.push('the session only opened a page; there is nothing to repeat');
  if (steps.length > 50) problems.push(`a flow can have 50 steps; this session has ${steps.length}`);

  // A URL only proves something if the last action led to it. If the page did not
  // change, or nobody looked afterwards, the check would pass without success.
  const lastAction = actions.at(-1);
  const after =
    lastAction === undefined ? [] : entries.slice(entries.lastIndexOf(lastAction) + 1);
  const last = after.findLast((e) => e.ok && originOf(e.url) === origin)?.url;
  let suggestedCheck: Condition | undefined;
  if (
    last !== undefined &&
    !last.includes('redacted') &&
    lastAction?.url !== undefined &&
    pagePattern(last) !== pagePattern(lastAction.url)
  ) {
    suggestedCheck = { kind: 'url', value: pagePattern(last) };
  }
  return {
    draft: true,
    problems,
    ...(notes.length === 0 ? {} : { notes }),
    ...(suggestedCheck === undefined ? {} : { suggestedCheck }),
    flow: {
      schemaVersion: 2,
      revision: 1,
      minTabPilotVersion: CLI_VERSION,
      name: meta.name,
      description: meta.description,
      origin,
      startUrl,
      inputs,
      steps,
    },
  };
}

/** A draft becomes a flow only with no open problems and a confirmed final check. */
export function finishDraft(value: unknown, check: Condition | 'suggested' | undefined): SavedFlow {
  const draft = DraftSchema.parse(value);
  if (draft.problems.length > 0)
    throw new Error(`the draft still has problems: ${draft.problems.join('; ')}`);
  const postcondition = check === 'suggested' ? draft.suggestedCheck : check;
  if (postcondition === undefined)
    throw new Error(
      `say how the flow knows it worked: --check-text <text>, --check-url <pattern>${draft.suggestedCheck === undefined ? '' : ` or --accept-check for ${draft.suggestedCheck.kind} ${draft.suggestedCheck.value}`}`,
    );
  return SavedFlowSchema.parse({ ...draft.flow, postcondition });
}
