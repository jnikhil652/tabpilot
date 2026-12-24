<img src="packages/extension/public/icons/icon.svg" width="48" height="48" alt="TabPilot" />

# TabPilot

One install, and every coding agent on the machine can drive your real, signed-in Chromium browser.

TabPilot is a local browser-control extension plus a small daemon. Agents do the thinking. TabPilot has no model and no API keys of its own. It is the hands and eyes of the browser. The primary connection (owner decision 2026-12-07) is the shared skill at `~/.agents/skills/tabpilot/SKILL.md` plus the **`tabpilot` CLI**. **MCP** (`tabpilot mcp`, enabled with `tabpilot install --mcp`) is optional.

Supported clients include Claude Code, Codex, Cursor, OpenCode, Antigravity, and Gemini CLI, plus Windsurf, Cline, Aider, and any shell script that can run a command. Any of them can drive the browser with `tabpilot <tool>` and the skill alone. No MCP config edit is required.

- **One install.** Install once. Every agent on the machine can drive the browser through the skill and CLI.
- **Several agents at once.** Each session gets its own colour-coded tab group and only sees tabs in that group.
- **100% local.** No cloud relay, no telemetry, no account, no API keys. Nothing listens on the network.

Chromium browsers only (Chrome, Brave, Edge, Arc, Dia, Comet, Chromium, and the other channels the installer detects). TabPilot does not launch a separate browser profile and does not need `--remote-debugging-port`.

## Architecture

```
 Claude Code ─┐                                    ┌──────────── Chrome (user profile) ────────────┐
 Codex ───────┤  skill + CLI    ┌─────────────┐    │  service worker ── chrome.debugger (CDP)       │
 Cursor ──────┼─ tabpilot <tool>│  tabpilotd  │◀──▶│        │            chrome.tabs / tabGroups    │
 OpenCode ────┤                 │  (broker)   │    │        ├── content scripts (a11y tree, refs,   │
 agy/Gemini ──┤  optional MCP   │ sessions,   │    │        │    overlay, console hook)             │
              └─ (tabpilot mcp) │ locks, audit│    │        ├── offscreen doc (GIF, image encode)   │
                                └──────┬──────┘    │        └── side panel (activity, approvals)    │
                       unix socket     │           └───────────────▲────────────────────────────────┘
                 ~/.tabpilot/run.sock  └──── tabpilot host ◀───────┘  Chrome native messaging (stdio,
                                         (spawned by Chrome)           allowed_origins = our ext ids)
```

| Process | Role |
|---|---|
| Extension | MV3. Performs every browser action. Trusts only the native-messaging port. |
| `tabpilot host` | Started by the browser. Relays native-messaging frames to the daemon socket. |
| `tabpilotd` | Broker. Sessions, routing, locks, the audit log, and large-payload handles. |
| `tabpilot` CLI | Primary interface. The same tools as shell subcommands with JSON output. Agents reach it through `~/.agents/skills/tabpilot/SKILL.md`. |
| `tabpilot mcp` | Optional stdio MCP server. One process per agent session, with its own tab group. Registered only by `tabpilot install --mcp`. |

The daemon socket is `~/.tabpilot/run.sock` with mode `0600`. The native host manifest sets `allowed_origins` to the Web Store extension and any unpacked id you add, so other local pages cannot impersonate it. There is no TCP or HTTP listener.

Host, daemon, MCP, and CLI are one TypeScript program. `bun build --compile` produces a single `tabpilot` binary. The subcommand picks the role.

Wire format: [`docs/PROTOCOL.md`](docs/PROTOCOL.md). Design: [`docs/PLAN.md`](docs/PLAN.md).

## Quickstart

### Install on macOS or Linux

1. Add [TabPilot from the Chrome Web Store](https://chromewebstore.google.com/detail/tabpilot/clihpjgdelefjabkhiknedanoimjjoda). It also works in Brave, Edge, Arc and other Chromium browsers.
2. Install the command-line program and connect it:

```bash
brew install jnikhil652/tap/tabpilot
tabpilot install
tabpilot doctor
```

After `brew upgrade tabpilot`, run `tabpilot install` again. The Web Store updates the extension by itself. `tabpilot doctor` tells you when the installed copy, the daemon or the extension in any browser profile needs an update.

Every release also has standalone binaries for macOS, Linux and Windows, plus `SHA256SUMS`. They need no Node.js. Windows native messaging is not set up automatically yet.

### Build from source

Requirements: Node.js 22 or newer, pnpm 12 (see `packageManager` in `package.json`), and a Chromium browser.

```bash
pnpm install && pnpm build
```

Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and select `packages/extension/dist`. An unpacked copy has its own id, so copy it from that page and pass it once:

```bash
node packages/cli/dist/index.js install --extension-id <id>
tabpilot doctor
```

`tabpilot install` writes `~/.tabpilot/bin/tabpilot` (a Node launcher from source, or a copy of the standalone binary), symlinks it to `~/.local/bin/tabpilot`, writes native-messaging host manifests, and copies the skill to `~/.agents/skills/tabpilot/SKILL.md` (then runs `~/.agents/bin/agents-sync` when that file exists, and links the skill into `~/.claude/skills` when Claude Code is set up). Agents with the skill call `tabpilot <tool>` directly.

`tabpilot doctor` prints the CLI version and the broker's `daemonVersion` from `hello_ack`. A missing or different version means a stale broker is still bound to `~/.tabpilot/run.sock`. `tabpilot doctor --restart` sends `shutdown` and starts the current build. The CLI also restarts a stale broker once, by itself, after `hello`. A socket connect that fails with EACCES or EPERM is `PERMISSION_DENIED` (often an agent sandbox blocking Unix sockets) and is not reported as a missing daemon.

MCP registration is opt-in:

```bash
tabpilot install --mcp
```

That merges a `tabpilot` MCP server (`tabpilot mcp`) into detected agent configs. Skip it unless you want MCP.

Optional single-file binary for the current machine:

```bash
pnpm build:bun
```

That writes `packages/cli/dist/tabpilot`. Day-to-day development can skip it and use the Node launcher from `tabpilot install`.

From an agent, follow the skill and run the CLI:

```bash
tabpilot tabs_context
tabpilot navigate https://example.com
```

`tabpilot mcp` is only for sessions that were registered with `tabpilot install --mcp`.

## Browser profiles and aliases

Each installed extension profile gets a stable id (`br_profile_<uuid>`) the first time it starts. The id survives renames, service-worker restarts and native-port reconnects. It is independent of the optional display alias.

Set an alias in the side panel: **Settings → Browser alias**, type a name such as `jnikhil652`, and choose **Save alias**. Aliases are local to that browser profile; clearing the field and saving removes the alias. Chromium channels use generic display labels (`Chrome`, `Brave`, `Edge`, …), so the alias is how you tell two profiles apart.

`list_browsers` prints both values:

```bash
tabpilot list_browsers
```

`--browser` (and `select_browser`) accepts either the alias or the exact `browserId`. Alias matching is case-insensitive; an explicit `browserId` wins if both are supplied. If two connected profiles share an alias, TabPilot refuses to guess and asks for the exact `browserId`:

```bash
tabpilot tabs_context --session curmed-admin-jnikhil652 --agent codex --browser jnikhil652
```

That example is the shape for “Use `jnikhil652` to test the CurMed admin”. One named session per task/profile, such as `curmed-admin-jnikhil652`. A session pinned with `--browser` stays pinned: if that profile disconnects, its calls fail with `NO_BROWSER_CONNECTED` instead of silently rerouting to another profile. Only unpinned sessions fall back: first to the most recently registered connected profile, then to any remaining connected profile. The daemon does not track live Chrome window focus, so `focused` in `list_browsers` means “most recently registered”, not “currently in front”.

`switch_browser` pins the same way, and waits when the profile is not connected yet (default 60 seconds, max 300). With no id or alias it waits for a profile that was not connected when the call started. A timeout is `NO_BROWSER_CONNECTED` and lists the profiles connected at that moment.

## Saved flows

Do a task once, by agent or by hand, and TabPilot drafts a flow you can save,
check and run by name. Typed values become inputs and are never stored. TabPilot loads
the definition locally, resolves targets as it goes, and reports a verified
outcome or the step that stopped the run. The agent only needs to read the
flow's name, inputs, and description.

See the [saved-flow guide](docs/phases/phase-5-saved-flows.md) for the CLI and JSON
definition format.

## Flow packs

Ready-made flows that read GitHub, Vercel and Google Play Console:

```sh
tabpilot flow pack list
tabpilot flow pack install github
```

See [flow packs](docs/phases/phase-8-flow-packs.md) to use them or add one.

## Limits you control

- **Read-only mode** lets agents look but not click or type.
- **Site rules** block a site, make it read-only, or ask every time, down to a button name.
- **Account check** stops an agent that is signed in to the wrong account.
- **Handoff** gives you the tab for a login code or CAPTCHA, then lets the agent go on.
- **Replay** shows everything a session did as a local page.

See [trust and control](docs/phases/phase-6-trust.md).

## For developers

- **Bug report:** `tabpilot report` saves steps, console errors, failed requests and a screenshot, with secrets removed from the text.
- **Changes only:** `read_page --since last` returns what changed, not the whole page.
- **Playwright export:** turn a saved flow into a test.
- **Site notes** and a **token estimate** per session and tool.
- **Verify skill:** an agent checks its own web change and records a GIF.

See [developer tools](docs/phases/phase-7-dev-tools.md).

## Tools

CLI subcommands are the primary tool names. MCP uses the same names when it is enabled. Call `tabs_context` first. Page-authored text comes back inside `<untrusted-page-content>` with `_meta.untrusted: true`. Screenshots and other bulky results return a handle; `fetch_handle` (or `tabpilot fetch <handle>`) reads the bytes from the daemon. Handles are session-scoped and expire after 10 minutes.

| Tool | What it does |
|---|---|
| `tabs_context` | This session's tabs: id, url, title, active (`active` marks the session's current tab, the one calls without a tab id go to). |
| `tabs_create` | Open a tab inside the session's colour-coded group. It opens in the background so it never takes over the tab you are looking at; pass `--active` to bring it to the front. |
| `tabs_close` | Close a tab that belongs to the session. |
| `tabs_adopt` | Move an already-open tab into the session group. Pass a tab id, `--active` for the focused tab, or `--url` (optional `--title`). One match needs an approval, except in YOLO mode. Several matches are listed and not adopted. The side panel can share the current tab into a session directly. |
| `navigate` | URL, back, forward, or reload. Waits for load, then network idle when asked. |
| `screenshot` | JPEG (quality 70, width ≤ 1280) plus the scale factor that maps pixels back to CSS. Optional region. |
| `click` | By `ref` (preferred) or `x,y`. Scrolls the ref into view and clicks its centre. |
| `hover` | Pointer move by ref or coordinates. |
| `drag` | Drag between refs or points. |
| `type` | Insert text into an input, textarea, or contenteditable (including an open shadow root). Checks that the text landed and returns `verified` plus `method` (`insertText`, `keyEvents`, or `execCommand`). Optional submit. |
| `key` | Key chord such as `cmd+a`. |
| `scroll` | By ref or coordinates, direction and amount. |
| `read_page` | Compact accessibility tree with `ref_N` ids. |
| `find` | Natural-language fuzzy match on role, name, text, placeholder, or label. Stopwords, role words, synonyms, ordinals, and position words are scored locally. No model inside. Returns refs. |
| `get_page_text` | Main text, truncated, with a `next` cursor. |
| `form_input` | Set, check, or select by ref. Fires `input` and `change`. |
| `eval_js` | `Runtime.evaluate` in the page. Off by default on sensitive sites. |
| `console` | Per-tab console ring buffer. Optional regex `pattern`. |
| `network` | Recent requests (url, method, status, type, timing). Bodies only when asked, size-capped. |
| `wait_for` | Text, selector, ref, URL match, or network idle, with a timeout. |
| `file_upload` | Set local paths on a file input by `ref` or CSS `selector`. Hidden and zero-size inputs count, and a native file chooser is accepted. The daemon rejects paths outside allowed directories. |
| `upload_image` | Paste or drop an image from a path or a stored handle. |
| `resize_window` | Resize the browser window. |
| `gif_record` | Start, stop, or export. Export options: `showClicks` and `showLabels` (default true), `quality` (`low` / `medium` / `high`, or 1–30; default `medium`), `fps` or `delayMs` (`delayMs` wins), `maxWidth`, and `filename`. Frames on each action plus before/after. Action captions redact password typing as `type "(password)"`. Export writes `~/Downloads/tabpilot/`. |
| `batch` | Run a list of the calls above in one round-trip. Stops at the first error. |
| `list_browsers` | Connected browser profiles with their stable `browserId` and optional `browserAlias`. |
| `select_browser` | Pin this session to one profile by alias or exact `browserId`. An explicit `browserId` wins if both are given. Unpinned sessions use the most recently registered connected profile, then any connected profile. |
| `switch_browser` | Pin a profile now, or wait until it connects. Optional `browserId`, `browserAlias`, and `timeoutMs` (default 60s, max 300s). No id or alias waits for a profile that was not connected when the call started. |
| `dialog` | Read, accept, or dismiss a JavaScript dialog so `alert()` cannot wedge the session. "Leave site?" prompts in TabPilot tabs are accepted automatically, except during a handoff. |
| `fetch_handle` | Daemon-local. Fetch a large result stored under a handle. Not sent to the extension. |

Global CLI flags: `--session <name>`, `--agent <name>`, `--browser <alias|browserId>`, and `--json <object>`.

`ref` values (`ref_1`, `ref_2`, …) are only meaningful in the tab that minted them.

## Safety

You stay in control of a `debugger` + `nativeMessaging` + `<all_urls>` extension:

- **Per-site approval.** By default, the first action on a new origin waits (up to 120 seconds) for Allow once, Allow for this agent, Always, or Block.
- **Notifications.** When TabPilot needs you — a site approval, a risky action, a rule that asks, a tab adoption, or a handoff — it sends a system notification unless the side panel is open and Chrome is the focused app. Answer from the notification (Allow once / Deny, or I'm done for a handoff) without switching to Chrome, or click it to focus the right window and tab with the side panel open; if unanswered it reminds you once after 60 s and once more 15 s before the timeout, then clears. If nothing appears, allow notifications for Google Chrome in macOS System Settings → Notifications and check Focus modes.
- **Blocklist.** Banking, payment, password-manager, and government-ID domains, plus your own patterns. Enterprise policy uses `managed_schema.json` (`blockedUrlPatterns`, `allowedAgents`), the same shape as a managed Chromium policy.
- **High-risk confirmation.** By default, clicks whose accessible name matches pay, buy, place order, send, delete, transfer, publish, or submit payment need a user OK on sites that are not allowlisted.
- **YOLO Mode.** Enable it from the side panel and TabPilot stops asking for permission: sites, high-risk clicks, adopting an open tab, and `ask` site rules all go ahead. Blocked and read-only sites, account checks, managed agent restrictions, and the kill switch still apply. A handoff still waits for you.
- **Passwords and cookies.** TabPilot does not read `input[type=password]` values, autofill cards, read `chrome://` or other extension pages, or read cookies through the API.
- **Visible overlay.** A coloured border, the agent name, and an animated cursor sit on every tab being driven.
- **Kill switch.** `Cmd+Shift+.` (or the side-panel button) detaches every debugger, rejects queued calls, and pauses sessions until you resume.
- **Audit log.** JSONL at `~/.tabpilot/audit/YYYY-MM-DD.jsonl` (session, agent, tool, origin, args with typed secrets removed, result status). The side panel shows the same feed.
- **Debugger infobar.** While the Chrome DevTools Protocol is attached, the browser shows its own bar: "TabPilot started debugging this browser". That bar cannot be suppressed. TabPilot detaches after 30 seconds idle so the bar stays short. Onboarding says so.

Details and how to report a vulnerability: [`SECURITY.md`](SECURITY.md).

## Testing

```bash
pnpm test          # Vitest: package unit tests and e2e/
pnpm typecheck
pnpm lint          # oxlint on packages/ and e2e/
```

`e2e/` is a local fixture site (forms, iframes, shadow DOM, dialogs, file input) plus scenario tests that drive the real CLI, host, and daemon path. `pnpm test` includes `e2e/**/*.test.ts`. A full browser matrix (load the unpacked extension and run the same task from each agent) is described in [`docs/PLAN.md`](docs/PLAN.md) §10.

GitHub Actions workflows in `.github/workflows/` are **manual only** (`workflow_dispatch`). They do not run on push or pull request. Dispatch `ci.yml` when you want a hosted check. If GitHub-hosted runners are blocked, dispatch `ci-blacksmith.yml` instead.

## License

[MIT](LICENSE) © 2026 TabPilot contributors.
