import { describe, expect, it } from 'vitest';

import { evaluatePolicy, isWriteCall, PolicySchema, type Policy, type ToolName } from '../src/index.js';

const URL_ = 'https://bank.example/pay';
const run = (policy: Policy, tool: ToolName, args = {}, targetName?: string, url = URL_) =>
  evaluatePolicy(policy, { tool, args, url, ...(targetName === undefined ? {} : { targetName }) });

describe('policy', () => {
  it('has no way to loosen access', () => {
    expect(PolicySchema.safeParse({ rules: [{ site: 'a.example', access: 'allow' }] }).success).toBe(false);
    expect(PolicySchema.safeParse({ rules: [{ site: 'a.example' }] }).success).toBe(false);
    expect(PolicySchema.safeParse({ allow: true }).success).toBe(false);
    expect(PolicySchema.safeParse({ rules: [{ site: 'a', account: 'x@y.z', buttons: ['Pay'] }] }).success).toBe(false);
  });

  it('knows which calls change something, inside batches too', () => {
    expect(isWriteCall('read_page', {})).toBe(false);
    expect(isWriteCall('eval_js', {})).toBe(true);
    expect(isWriteCall('dialog', { action: 'read' })).toBe(false);
    expect(isWriteCall('dialog', { action: 'accept' })).toBe(true);
    expect(isWriteCall('flow_step', { action: 'extract' })).toBe(false);
    expect(isWriteCall('flow_step', { action: 'fill' })).toBe(true);
    expect(isWriteCall('batch', { steps: [{ tool: 'find', args: {} }] })).toBe(false);
    expect(isWriteCall('batch', { steps: [{ tool: 'find', args: {} }, { tool: 'key', args: {} }] })).toBe(true);
    expect(isWriteCall('batch', { steps: [{ nope: 1 }] })).toBe(true);
    expect(isWriteCall('batch', {})).toBe(true);
  });

  it('applies read-only, block and ask per site, and the strictest wins', () => {
    expect(run({ readOnly: true }, 'click').deny).toContain('read-only');
    expect(run({ readOnly: true }, 'find').deny).toBeUndefined();
    const block: Policy = { rules: [{ site: '*.example', access: 'block' }] };
    expect(run(block, 'read_page').deny).toContain('blocks');
    expect(run(block, 'read_page', {}, undefined, 'https://other.test/').deny).toBeUndefined();
    const both: Policy = { rules: [{ site: 'bank.example', access: 'ask' }, { site: 'bank.example/pay*', access: 'read-only' }] };
    expect(run(both, 'click', {}, 'Go')).toMatchObject({ ask: expect.any(String), deny: expect.any(String) });
  });

  it('matches buttons by name, and assumes the worst when the button is unknown', () => {
    const policy: Policy = { rules: [{ site: 'bank.example', access: 'read-only', buttons: ['pay', 'Delete'] }] };
    const denied = (tool: ToolName, args = {}, name?: string): boolean => run(policy, tool, args, name).deny !== undefined;
    expect(denied('click', {}, 'PAY now')).toBe(true);
    expect(denied('click', {}, 'Cancel')).toBe(false);
    expect(denied('click', { x: 1, y: 1 })).toBe(true);
    expect(denied('key', { key: 'Enter' })).toBe(true);
    expect(denied('eval_js')).toBe(true);
    expect(denied('type', { text: 'a' })).toBe(false);
    expect(denied('type', { text: 'a', submit: true })).toBe(true);
    expect(denied('flow_step', { action: 'click', name: 'Pay' })).toBe(true);
    expect(denied('flow_step', { action: 'fill', name: 'Pay' })).toBe(false);
    expect(denied('read_page')).toBe(false);
  });

  it('asks for the account only before changes', () => {
    const policy: Policy = { rules: [{ site: 'bank.example', account: 'me@x.test' }] };
    expect(run(policy, 'click', {}, 'Go').accounts).toEqual(['me@x.test']);
    expect(run(policy, 'find').accounts).toEqual([]);
  });
});
