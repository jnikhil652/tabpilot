import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillTemplates, getFlowsDir, SavedFlowSchema } from '../src/flows.js';
import { packCommand, packsDir, readPacks } from '../src/packs.js';
import { exportPlaywright } from '../src/playwright-export.js';

let dir = '';
const previous = process.env['TABPILOT_HOME'];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-packs-'));
  process.env['TABPILOT_HOME'] = dir;
});
afterEach(() => {
  if (previous === undefined) delete process.env['TABPILOT_HOME'];
  else process.env['TABPILOT_HOME'] = previous;
  fs.rmSync(dir, { recursive: true, force: true });
});

const template = {
  schemaVersion: 2, revision: 1, minTabPilotVersion: '0.8.0', name: 'open-repo', description: 'Open',
  origin: 'https://a.example', startUrl: 'https://a.example/{{inputs.owner}}',
  inputs: { owner: { type: 'string' } },
  steps: [{ action: 'click', target: { role: 'link', name: '{{inputs.owner}}' } }],
  postcondition: { kind: 'text', value: 'x' },
};

describe('inputs in addresses and names', () => {
  it('encodes addresses, keeps names as they are, and stays on the page path', () => {
    const flow = SavedFlowSchema.parse(template);
    const filled = fillTemplates(flow, { owner: 'a/b?c=#d e' });
    expect(filled.startUrl).toBe('https://a.example/a%2Fb%3Fc%3D%23d%20e');
    expect(filled.steps[0]).toMatchObject({ target: { name: 'a/b?c=#d e' } });
    for (const owner of ['', '.', '..']) expect(() => fillTemplates(flow, { owner })).toThrow('cannot be used');
    expect(() => fillTemplates(flow, {})).toThrow('missing required input: owner');
    expect(exportPlaywright(flow, new Map())).toContain(
      "page.goto('https://a.example/' + encodeURIComponent(inputs.owner))",
    );
    expect(exportPlaywright(flow, new Map())).toContain('{ name: inputs.owner, exact: true }');
  });
  it('rejects undeclared inputs, inputs in the host, and older versions', () => {
    const ok = (over: object): boolean => SavedFlowSchema.safeParse({ ...template, ...over }).success;
    expect(ok({})).toBe(true);
    expect(ok({ inputs: {} })).toBe(false);
    expect(ok({ minTabPilotVersion: '0.7.0' })).toBe(false);
    expect(ok({ startUrl: 'https://{{inputs.owner}}.example/' })).toBe(false);
  });
});

describe('flow packs', () => {
  it('ships only valid packs, each also built into the binary', () => {
    const entry = fs.readFileSync(path.join(packsDir(), '../../packages/cli/binary/entry.js'), 'utf8');
    const files = fs.readdirSync(packsDir()).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(entry).toContain(`flows/packs/${file}`);
    for (const pack of readPacks()) {
      expect(files).toContain(`${pack.name}.json`);
      for (const flow of pack.flows) {
        expect(flow.startUrl).toMatch(/^https:/);
        expect(flow.browserId).toBeUndefined();
        if (!pack.changesData) expect(flow.steps.map((s) => s.action)).not.toContain('fill');
      }
    }
  });
  it('installs a whole pack, and never overwrites a changed flow by itself', () => {
    expect(packCommand(['install', 'github'])['installed']).toContain('github-latest-release');
    packCommand(['install', 'github']);
    const file = path.join(getFlowsDir(), 'github-latest-release.json');
    const mine = { ...JSON.parse(fs.readFileSync(file, 'utf8')), description: 'Mine' };
    fs.writeFileSync(file, JSON.stringify(mine));
    expect(() => packCommand(['install', 'github'])).toThrow('--replace');
    expect(fs.readFileSync(file, 'utf8')).toContain('Mine');
    packCommand(['install', 'github', '--replace']);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('Mine');
    expect(() => packCommand(['install', 'nope'])).toThrow('there are: github');
  });
});
