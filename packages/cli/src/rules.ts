/** `~/.tabpilot/rules.json`: the user's own limits on what agents may do. */

import fs from 'node:fs';
import path from 'node:path';

import { PolicySchema, type Policy } from '@tabpilot/protocol';

import { getTabPilotHome } from './paths.js';

export function getRulesPath(): string {
  return path.join(getTabPilotHome(), 'rules.json');
}

/** Read on every call, so an edit applies at once. A broken file throws. */
export function readRules(file = getRulesPath()): Policy {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`cannot read ${file}`, { cause });
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  const parsed = PolicySchema.safeParse(value);
  if (!parsed.success)
    throw new Error(
      `${file} is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'file'}: ${i.message}`).join('; ')}`,
    );
  return parsed.data;
}
