import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { readRules } from '../src/rules.js';

let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabpilot-rules-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

it('has no rules without a file, and refuses a broken one', () => {
  const file = path.join(dir, 'rules.json');
  expect(readRules(file)).toEqual({});
  fs.writeFileSync(file, '{"rules":[');
  expect(() => readRules(file)).toThrow('not valid JSON');
  fs.writeFileSync(file, '{"rules":[{"site":"a.example","access":"allow"}]}');
  expect(() => readRules(file)).toThrow('rules.0.access');
  fs.writeFileSync(file, '{"readOnly":true}');
  expect(readRules(file)).toEqual({ readOnly: true });
});
