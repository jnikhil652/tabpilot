/**
 * Entry for the standalone binary (`bun build --compile`). There is no script
 * file on disk to compare with `process.argv`, so this starts the CLI itself.
 * It also embeds the agent skill and the flow packs.
 */
import skill from '../../../skills/tabpilot/SKILL.md' with { type: 'text' };
import github from '../../../flows/packs/github.json' with { type: 'json' };
import playConsole from '../../../flows/packs/play-console.json' with { type: 'json' };
import vercel from '../../../flows/packs/vercel.json' with { type: 'json' };
import { main } from '../src/index.ts';

globalThis.__TABPILOT_BINARY__ = { skill, packs: [github, playConsole, vercel] };

main().then(
  (code) => {
    process.exitCode = code;
  },
  (cause) => {
    process.stderr.write(`tabpilot: ${cause instanceof Error ? cause.message : String(cause)}\n`);
    process.exitCode = 1;
  },
);
