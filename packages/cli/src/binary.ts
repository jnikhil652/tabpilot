/** Set by `binary/entry.js` when the CLI runs as a standalone compiled binary. */
export interface StandaloneBinary {
  /** Contents of `skills/tabpilot/SKILL.md` at build time. */
  skill: string;
  /** Contents of `flows/packs/*.json` at build time. */
  packs: unknown[];
}

export function standaloneBinary(): StandaloneBinary | undefined {
  return (globalThis as { __TABPILOT_BINARY__?: StandaloneBinary }).__TABPILOT_BINARY__;
}
