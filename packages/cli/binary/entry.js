/**
 * Entry for the standalone binary (`bun build --compile`). There is no script
 * file on disk to compare with `process.argv`, so this starts the CLI itself.
 * It also embeds the agent skill, which `tabpilot install` writes out.
 */
import skill from '../../../skills/tabpilot/SKILL.md' with { type: 'text' };
import { main } from '../src/index.ts';

globalThis.__TABPILOT_BINARY__ = { skill };

main().then(
  (code) => {
    process.exitCode = code;
  },
  (cause) => {
    process.stderr.write(`tabpilot: ${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exitCode = 1;
  },
);
