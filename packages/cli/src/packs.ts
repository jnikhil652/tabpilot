/** Flow packs: ready-made flows for one site, shipped with the CLI. */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import { standaloneBinary } from './binary.js';
import { installFlows, SavedFlowSchema } from './flows.js';

export const FlowPackSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/),
    description: z.string().min(1).max(240),
    /** What the user must have first, such as being signed in. */
    needs: z.string().min(1).max(240),
    /** Whether any flow changes something on the site. */
    changesData: z.boolean(),
    /** When someone last ran every flow on the real site. */
    testedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    flows: z.array(SavedFlowSchema).min(1).max(20),
  })
  .strict();
export type FlowPack = z.infer<typeof FlowPackSchema>;

export function packsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'flows', 'packs');
}

export function readPacks(): FlowPack[] {
  const embedded = standaloneBinary()?.packs;
  const values =
    embedded ??
    fs
      .readdirSync(packsDir())
      .filter((name) => name.endsWith('.json'))
      .toSorted()
      .map((name) => JSON.parse(fs.readFileSync(path.join(packsDir(), name), 'utf8')) as unknown);
  return values.map((value) => FlowPackSchema.parse(value));
}

export function packCommand(args: readonly string[]): Record<string, unknown> {
  const [action, name, flag] = args;
  if (action === 'list' && name === undefined)
    return {
      packs: readPacks().map(({ flows, ...pack }) => ({
        ...pack,
        flows: flows.map((flow) => ({
          name: flow.name,
          description: flow.description,
          inputs: Object.keys(flow.inputs),
        })),
      })),
    };
  if (action === 'install' && name !== undefined && args.length <= 3 && (flag === undefined || flag === '--replace')) {
    const packs = readPacks();
    const pack = packs.find((p) => p.name === name);
    if (pack === undefined)
      throw new Error(`no pack named "${name}"; there are: ${packs.map((p) => p.name).join(', ')}`);
    return { installed: installFlows(pack.flows, flag === '--replace'), needs: pack.needs };
  }
  throw new Error('usage: tabpilot flow pack list | install <name> [--replace]');
}
