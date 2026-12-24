# Contributing to TabPilot

Thanks for looking. TabPilot is MIT-licensed. Changes should keep the product local-only: no cloud relay, no telemetry, no network listener.

## Monorepo

pnpm workspaces, TypeScript strict, zod, Vitest, oxlint. Node.js **22 or newer**. The `packageManager` field in `package.json` pins pnpm.

```
packages/protocol/     zod schemas for every wire message and tool (source of truth)
packages/cli/          tabpilot binary: host | daemon | mcp | <tool> | install | doctor
packages/extension/    MV3 extension (Vite). Unpacked build output is dist/
skills/tabpilot/       agent skill. `tabpilot install` copies it into ~/.agents/skills/
e2e/                   fixture site and scenario tests (CLI → host → daemon)
docs/PLAN.md           product plan
docs/PROTOCOL.md       wire protocol
```

`@tabpilot/protocol` is the schema package. If a message or tool shape changes, change the schema and `docs/PROTOCOL.md` together.

Do not put "Claude" or "Chrome" in the product name, icon, or extension listing title. The Chrome Web Store description must not name supported clients. A comma-separated list of those products was rejected on 2026-12-10 as keyword spam (Yellow Argon). In the store listing, say "a coding agent on your computer". Product names are fine in the README, the skill, and GitHub issues.

## Dev setup

```bash
pnpm install
pnpm build
```

Load `packages/extension/dist` as an unpacked extension. Then:

```bash
node packages/cli/dist/index.js install --extension-id <id from chrome://extensions>
tabpilot doctor
```

`pnpm build:bun` runs `bun build --compile` and writes a single-file `packages/cli/dist/tabpilot` for the current machine. That step is optional. `tabpilot install` writes a Node launcher, which is enough for development.

Extension watch mode:

```bash
pnpm --filter @tabpilot/extension dev
```

## Tests, lint, types

```bash
pnpm test        # packages/*/test and e2e/**/*.test.ts
pnpm typecheck
pnpm lint
```

Tests resolve workspace packages from source, so `pnpm test` does not need a prior build. E2E scenarios live in `e2e/` and run under the same Vitest config. They talk to a real daemon and host bridge. They do not need a GUI browser.

Run the command that covers what you changed before opening a PR. For protocol changes, run the protocol tests and any CLI or extension test that constructs those messages.

## Pull requests

- One change per PR. Describe why, not only which files moved.
- Match the existing style: strict TypeScript, no new dependencies unless the PR says why the stdlib or current deps cannot do it.
- Keep page content untrusted. Results that carry page text stay inside `<untrusted-page-content>` and set `_meta.untrusted: true`.
- Do not add a network server, telemetry, or a hosted relay.
- Do not weaken the socket mode (`0600`), native-messaging `allowed_origins`, the blocklist, per-site approval, or the kill switch to make a test pass.
- Workflows under `.github/workflows/` stay manual (`workflow_dispatch` only). Do not add `push`, `pull_request`, or `schedule` triggers. CI does not run by itself when you open a PR. A maintainer dispatches `ci.yml` (or `ci-blacksmith.yml` when GitHub-hosted runners are blocked).
- If you change the tool surface or the wire format, update `docs/PROTOCOL.md` and the README tool table in the same PR.

## Reporting issues

Bugs: use the bug-report template and paste `tabpilot doctor` output. Security issues: follow [`SECURITY.md`](SECURITY.md). Do not file a public issue for a vulnerability.
