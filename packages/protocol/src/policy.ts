/**
 * User policy: read-only mode and per-site rules.
 *
 * Rules can only tighten access. There is deliberately no "allow": an agent that
 * edits the file could otherwise approve itself. These checks prevent mistakes;
 * they cannot stop a hostile program that already runs as the user.
 */

import { z } from 'zod';

import { matchUrlPattern } from './safety.js';
import type { ToolName } from './tools.js';

/** Does a tool change something on a page? A new tool must be classified here. */
const TOOL_EFFECT: Record<ToolName, 'read' | 'write' | 'depends'> = {
  tabs_context: 'read',
  tabs_create: 'read',
  tabs_close: 'read',
  tabs_adopt: 'read',
  navigate: 'read',
  screenshot: 'read',
  click: 'write',
  hover: 'read',
  drag: 'write',
  type: 'write',
  key: 'write',
  scroll: 'read',
  read_page: 'read',
  find: 'read',
  get_page_text: 'read',
  form_input: 'write',
  eval_js: 'write',
  console: 'read',
  network: 'read',
  wait_for: 'read',
  file_upload: 'write',
  upload_image: 'write',
  resize_window: 'read',
  gif_record: 'read',
  batch: 'depends',
  list_browsers: 'read',
  select_browser: 'read',
  switch_browser: 'read',
  dialog: 'depends',
  fetch_handle: 'read',
  flow_step: 'depends',
  handoff: 'read',
};

export function isWriteCall(tool: ToolName, args: Record<string, unknown>): boolean {
  const effect = TOOL_EFFECT[tool];
  if (effect !== 'depends') return effect !== 'read';
  if (tool === 'dialog') return args['action'] !== 'read';
  if (tool === 'flow_step') return args['action'] !== 'check' && args['action'] !== 'extract';
  const steps = args['steps'];
  if (!Array.isArray(steps)) return true;
  return steps.some((step: unknown) => {
    const entry = step as { tool?: ToolName; args?: Record<string, unknown> } | null;
    return entry?.tool === undefined || isWriteCall(entry.tool, entry.args ?? {});
  });
}

const PolicyRuleSchema = z
  .object({
    /** Same patterns as the blocklist: `*.example.com`, `example.com/admin*`. */
    site: z.string().min(1).max(300),
    /** `ask` confirms every change, even with approvals turned off. */
    access: z.enum(['ask', 'read-only', 'block']).optional(),
    /** Apply `access` only to buttons and links whose name contains one of these. */
    buttons: z.array(z.string().min(1).max(160)).min(1).max(50).optional(),
    /** Text that shows the right account is signed in, such as an email address. */
    account: z.string().min(3).max(200).optional(),
  })
  .strict()
  .superRefine((rule, ctx) => {
    if (rule.access === undefined && rule.account === undefined)
      ctx.addIssue({ code: 'custom', message: 'a rule needs "access" or "account"' });
    if (rule.buttons !== undefined && rule.access === undefined)
      ctx.addIssue({ code: 'custom', path: ['buttons'], message: '"buttons" needs "access"' });
  });
export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

export const PolicySchema = z
  .object({
    readOnly: z.boolean().optional(),
    rules: z.array(PolicyRuleSchema).max(200).optional(),
  })
  .strict();
export type Policy = z.infer<typeof PolicySchema>;

export interface PolicyDecision {
  deny?: string;
  /** Why the user must confirm this action. */
  ask?: string;
  /** Texts that must be on the page before the action. */
  accounts: string[];
}

/** Which button a call presses: a name, `unknown` if it could be any, or none. */
function pressedButton(
  tool: ToolName,
  args: Record<string, unknown>,
  targetName: string | undefined,
): string | 'none' | undefined {
  if (tool === 'click') return targetName;
  if (tool === 'flow_step')
    return args['action'] === 'click' ? String(args['name'] ?? '') : 'none';
  if (tool === 'type') return args['submit'] === true ? undefined : 'none';
  if (tool === 'form_input' || tool === 'file_upload' || tool === 'upload_image') return 'none';
  return undefined;
}

/**
 * Decide one call on one page. `targetName` is the accessible name of a clicked
 * element; leave it out when unknown and button rules apply to be safe.
 */
export function evaluatePolicy(
  policy: Policy,
  call: { tool: ToolName; args: Record<string, unknown>; url?: string; targetName?: string },
): PolicyDecision {
  const writes = isWriteCall(call.tool, call.args);
  const decision: PolicyDecision = { accounts: [] };
  if (policy.readOnly === true && writes) decision.deny = `read-only mode is on, so ${call.tool} is refused`;
  const { url } = call;
  if (url === undefined) return decision;
  for (const rule of policy.rules ?? []) {
    if (!matchUrlPattern(url, rule.site)) continue;
    if (writes && rule.account !== undefined) decision.accounts.push(rule.account);
    if (rule.access === undefined) continue;
    if (rule.buttons !== undefined) {
      if (!writes) continue;
      const pressed = pressedButton(call.tool, call.args, call.targetName);
      const applies =
        pressed === undefined ||
        (pressed !== 'none' &&
          rule.buttons.some((name) => pressed.toLowerCase().includes(name.toLowerCase())));
      if (!applies) continue;
      const what = pressed === undefined ? call.tool : `"${pressed.slice(0, 80)}"`;
      if (rule.access === 'ask') decision.ask ??= `${what} on ${rule.site}`;
      else decision.deny ??= `your rule for ${rule.site} refuses ${what}`;
    } else if (rule.access === 'block') {
      decision.deny ??= `your rule blocks ${rule.site}`;
    } else if (writes) {
      if (rule.access === 'ask') decision.ask ??= `${call.tool} on ${rule.site}`;
      else decision.deny ??= `your rule makes ${rule.site} read-only`;
    }
  }
  return decision;
}
