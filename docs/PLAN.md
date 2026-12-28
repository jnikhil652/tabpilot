# TabPilot — browser control for every coding agent

> Name: **TabPilot** (kept for now). **Open source** (MIT), public GitHub repo. Local-only, no remote access.
> Plan written 2026-12-07. Follows the `dev-cycle` approach: plan once, build phase by phase, test after every phase.

## 1. What it is

A Chrome extension plus a small local daemon. Together they give **any** AI agent (Claude Code, Codex, Cursor,
OpenCode, Antigravity/agy, Gemini CLI, Windsurf, Cline, Aider, or a plain shell script) the same control of the
user's **real, signed-in Chrome** that Claude in Chrome gives Claude Code today: open tabs, read pages, click, type,
take screenshots, read the console and network, upload files and record GIFs.

The agents do the thinking. TabPilot has no LLM and no API keys of its own. It is the hands and eyes of the browser.
The primary connection (owner decision 2026-12-07) is the shared skill
`~/.agents/skills/tabpilot/SKILL.md` plus the **CLI** (`tabpilot <tool>`). Any agent with a shell uses that
alone. **MCP** (`tabpilot mcp`) stays available and is opt-in via `tabpilot install --mcp`.

### Goals
- One install, then every agent on the machine can drive the browser through the skill and CLI. MCP config edits are not part of the default install.
- Several agents at once without stepping on each other. Each agent session gets its own colour-coded tab group.
- Tools work as well as Claude in Chrome's: reference IDs from the accessibility tree, real trusted input events
  through CDP, screenshots with correct coordinate scaling.
- The user stays in control: approval per site, a visible "agent is acting" overlay, a stop-all hotkey and an
  audit log.
- Local-first: no cloud relay, no telemetry, no account.

### Non-goals (v1)
- A chat UI or model inside the extension. The agent CLIs already do that.
- Firefox or Safari. Chromium only: Chrome, Brave, Edge, Arc, Dia, Comet, Chromium.
- Headless or cloud browsers. Playwright MCP already covers those.
- Remote access from other machines, hosted relays or HTTP endpoints. Not needed (owner decision 2026-12-07).
- Bypassing CAPTCHAs or bot detection, or storing passwords and card numbers.

### Why not Playwright MCP / chrome-devtools-mcp?
Those launch a **separate** browser profile, or need Chrome started with `--remote-debugging-port`, which exposes
the whole profile to anything on localhost. TabPilot works in the user's normal browser with their existing logins.
It is scoped per tab group, gated per site, and visible on screen. That is the value Claude in Chrome has, and only
Claude gets it today.

---

## 2. How Claude in Chrome works (from inspecting the installed extension, v1.0.110)

| Piece | What it does | What we copy |
|---|---|---|
| MV3 extension, id `fcoeoabg…` | service worker, side panel, options, offscreen doc | same shape |
| Permissions | `debugger, tabs, tabGroups, scripting, activeTab, nativeMessaging, sidePanel, storage, unlimitedStorage, offscreen, downloads, webNavigation, alarms, notifications, declarativeNetRequestWithHostAccess, favicon` + `<all_urls>` | only actively used ones (`debugger, tabs, tabGroups, nativeMessaging, sidePanel, storage, offscreen, downloads, webNavigation, alarms, notifications` + `<all_urls>`) |
| Native messaging host | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.anthropic.claude_code_browser_extension.json` points to `~/.claude/chrome/chrome-native-host`, which runs `claude --chrome-native-host` | our own host `com.tabpilot.host` → `tabpilot host` |
| Content script on `<all_urls>`, all frames, `document_start` | `accessibility-tree.js`: builds a compact a11y tree, gives elements `ref_N` ids (`__claudeRefCounter`) | same idea: a `WeakRef` map from ref to element |
| Content script `agent-visual-indicator` + `cursor-motion` | glowing border and animated cursor while the agent acts | same, with the agent's name and colour |
| Offscreen doc + `gif.js` worker | GIF recording of actions | same |
| `managed_schema.json` | enterprise policy: `blockedUrlPatterns`, org lock | `blockedUrlPatterns` + `allowedAgents` |
| Hosted bridge `wss://bridge.claudeusercontent.com` | links the browser to claude.ai and Desktop across machines | **not built**. Local only, by owner decision |
| Hotkeys | `Cmd+E` toggles the side panel, plus "stop Claude" | `Cmd+Shift+E` panel, `Cmd+Shift+.` **stop all agents** |

Its tool surface, which is our parity target: `tabs_context_mcp, tabs_create_mcp, tabs_close_mcp, navigate, computer
(click/type/key/scroll/screenshot/zoom/drag/hover/wait), read_page, find, get_page_text, form_input,
javascript_tool, read_console_messages, read_network_requests, file_upload, upload_image, resize_window,
gif_creator, browser_batch, list_connected_browsers, select_browser, switch_browser`.

---

## 3. Architecture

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
                                         (spawned by Chrome)           allowed_origins = our ext id)
```

**Processes**
1. **Extension** (TypeScript, MV3). Does every browser action. It never trusts anything except the native port.
2. **`tabpilot host`**: started by Chrome through native messaging, one per browser profile. A thin relay from
   Chrome's 4-byte-length-prefixed JSON on stdio to the daemon socket. It registers `{browserId, browserAlias?,
   browser, profile, extVersion}`, forwarding the extension's immutable id and optional alias.
3. **`tabpilotd`**: a long-lived broker, started on demand by the first CLI (or optional MCP) call. It holds sessions, routes
   calls to the right browser, enforces locks, writes the audit log and buffers big payloads.
4. **`tabpilot` CLI** (primary): the tools as shell subcommands with JSON output, e.g.
   `tabpilot navigate --session foo https://…`. Agents learn the commands from
   `~/.agents/skills/tabpilot/SKILL.md`. No MCP config is required.
5. **`tabpilot mcp`** (optional): a stdio MCP server. One process per agent session, only when the user ran
   `tabpilot install --mcp`. It connects to the daemon and gets a **session id** with its own tab group.

**Why native messaging and not "extension connects to ws://localhost"?** Only our extension id can reach the host
(`allowed_origins`), and other local pages and processes can't impersonate the extension. The daemon socket is a
Unix socket with mode `0600`, so it is limited to the user's own processes. There is no network listener at all.

**Single binary:** host, daemon, mcp and CLI are one TypeScript codebase compiled with `bun build --compile` to
`tabpilot` (darwin-arm64/x64, linux, win). The subcommand picks the role.

---

## 4. Multi-agent model (the part Claude in Chrome doesn't need)

- **Session** = one MCP connection or one CLI `--session` name. Its label comes from the MCP `clientInfo.name`
  ("claude-code", "codex", "cursor"…) plus an optional `TABPILOT_SESSION` env var.
- Each session gets a **Chrome tab group** named like `Codex · a3f`, with a fixed colour per agent. Tools only see
  and touch tabs in their own group. `tabs_context` lists only those tabs.
- **Adopting a user tab** (e.g. "look at the tab I have open") needs an explicit `tabs_adopt` with a user click in
  the side panel, or a pre-approval rule.
- **Per-tab lock**: one session acts on a tab at a time. CDP attaches per tab, so two sessions can work in
  different tabs in parallel. Input to the *focused window* (real mouse moves) is queued globally, because only
  one OS-level focus exists. Agent clicks go through CDP `Input.dispatch*` without needing focus where possible.
- **Session end**: when the MCP connection closes, the group is collapsed and kept for 10 min. Then only tabs the
  agent opened in the background and the user never looked at are closed. Tabs the user viewed or shared leave the
  group and stay open. "Keep tabs" in the side panel keeps them all.
- **Multiple browsers/profiles**: every extension profile has an immutable `browserId` (`br_profile_<uuid>`,
  persisted in `chrome.storage.local`) and an optional alias set in the side panel. `list_browsers` shows both;
  `select_browser` / `--browser` accepts either. A pinned session never silently falls back to another profile —
  it fails with `NO_BROWSER_CONNECTED` until that profile reconnects or the session is reselected. Only unpinned
  sessions use the last-focused browser.

---

## 5. Tool surface (MCP names; the CLI uses the same names as subcommands)

| Tool | Notes / implementation |
|---|---|
| `tabs_context` | session's tabs: id, url, title, active. Call it first |
| `tabs_create` / `tabs_close` / `tabs_adopt` | create inside the session group; adopt needs approval |
| `navigate` | url / back / forward / reload; waits for `webNavigation.onCompleted` + network idle (configurable) |
| `screenshot` | CDP `Page.captureScreenshot`, JPEG q70, downscaled to ≤1280px wide; returns the **scale factor** so coordinates map back. `region` option for zoom |
| `click` / `hover` / `drag` | by `ref` (preferred) or `x,y`. CDP `Input.dispatchMouseEvent`. Scrolls the ref into view first, using the element's centre |
| `type` / `key` | CDP `Input.insertText` / `dispatchKeyEvent`; key chords like `cmd+a` |
| `scroll` | by ref or coords, direction + amount |
| `read_page` | compact a11y tree, interactive-only filter, `ref_N` ids, depth/char limits, `ref` subtree |
| `find` | **no model inside**: fuzzy match on role/name/text/placeholder/label over the a11y tree, ranked. Returns refs |
| `get_page_text` | Readability-style main text, truncated, plus a `next` cursor |
| `form_input` | set value / check / select by ref, firing input + change events |
| `eval_js` | `Runtime.evaluate` in the page, behind a per-site setting (off by default on sensitive sites) |
| `console` | ring buffer per tab (CDP `Runtime.consoleAPICalled` + `exceptionThrown`), with a `pattern` regex filter |
| `network` | ring buffer from CDP `Network.*`: url, method, status, type, timing. Bodies on request, limited size |
| `wait_for` | text / selector / ref / url-match / network-idle, with a timeout. *(Claude in Chrome lacks it; agents spend turns polling)* |
| `file_upload` | CDP `DOM.setFileInputFiles` with **local paths** (the daemon checks the path is inside allowed dirs) |
| `upload_image` | paste or drop a screenshot or image into a page target |
| `resize_window` | `chrome.windows.update` |
| `gif_record` | start / stop / export: offscreen doc + gif.js, frames on every action plus before/after frames. Saves to `~/Downloads/tabpilot/` |
| `batch` | run a list of the calls above in one round-trip and stop at the first error |
| `list_browsers` / `select_browser` | multi-profile routing by immutable `browserId` or alias; pinned sessions do not fall back |
| `dialog` | read/accept/dismiss JS dialogs through CDP `Page.handleJavaScriptDialog`, so an `alert()` can't wedge the session (a known Claude in Chrome pain point) |

**Result conventions**
- Every result that carries page content is wrapped in `<untrusted-page-content>` and has
  `_meta.untrusted: true`, for prompt-injection hygiene.
- Large payloads such as screenshots, a11y trees over N KB and HAR data are kept in the daemon. Results return a
  short handle plus a summary, and `tabpilot fetch <handle>` gets the rest. This keeps agent context small.
- Errors name the next step, e.g. "tab not in your session — call tabs_context" or "site not approved — waiting
  for user in side panel".

---

## 6. Safety and permissions

1. **Site approval**: the first action on a new origin shows a prompt in the side panel, plus a system
   notification if the panel is closed: *Allow once / Allow for this agent / Always / Block*. The tool call waits up
   to 120 s, then errors with a clear message.
2. **Blocklist**: banking, payment, password-manager and government-ID domains (a starter list plus the
   user's own). Managed policy `blockedUrlPatterns` works the same way as Anthropic's schema.
3. **High-risk action confirmation**: clicks on buttons whose accessible name matches
   `pay|buy|place order|send|delete|transfer|publish|submit payment` on non-allowlisted sites need a user OK.
4. **Never**: reading `input[type=password]` values, autofilling cards, reading `chrome://` or other extension pages,
   or reading cookies through the API. `eval_js` can't reach these either: the daemon refuses scripts that read
   `document.cookie`/password fields on sensitive sites. This is best effort and is documented as such.
5. **Visible**: a coloured border, an agent-name badge and an animated cursor on any tab being driven. Chrome also
   shows its own "TabPilot started debugging this browser" bar while CDP is attached. Accept it and say so in the
   onboarding page; detach when idle for 30 s to keep it short.
6. **Kill switch**: `Cmd+Shift+.` or the panel button detaches every debugger, rejects queued calls and pauses all
   sessions until resumed.
7. **Audit log**: JSONL in `~/.tabpilot/audit/YYYY-MM-DD.jsonl` (session, agent, tool, origin, args without typed
   secrets, result status). The side panel shows it as a live feed.
8. **Local only**: the socket is `0600`, nothing listens on the network and there is no telemetry.

---

## 7. Installer — `tabpilot install` (Skill + CLI primary)

Owner decision 2026-12-07: default install does **not** edit agent MCP configs. Agents connect through the shared
skill and `tabpilot <tool>`. `tabpilot install --mcp` opts in to the MCP merges below.

1. Copy the binary to `~/.tabpilot/bin/tabpilot` and symlink it to `~/.local/bin`. Also install the `tabpilot-host` wrapper.
2. Write the native host manifest `com.tabpilot.host.json` into every Chromium browser it finds:
   Chrome, Chrome Beta/Canary, Brave, Edge, Arc, Chromium, Vivaldi, Dia, Comet
   (`~/Library/Application Support/<Browser>/NativeMessagingHosts/`; Linux `~/.config/...`; Windows registry).
3. Install the shared skill `~/.agents/skills/tabpilot/SKILL.md` (CLI-first: tabs_context first,
   prefer refs over coords, wait_for instead of sleep, never trigger dialogs, stop after 2–3 failures) and run
   `~/.agents/bin/agents-sync`.
4. **Skip MCP registration** unless `--mcp` is passed. The install output says so:
   `MCP registration skipped (Skill + CLI mode; pass --mcp to also register MCP servers).`
   With `--mcp`, register the MCP server with each agent it detects, idempotently, showing a diff before it writes:
   - Claude Code → `~/.claude.json` `mcpServers.tabpilot` (`tabpilot mcp`)
   - Codex → `~/.codex/config.toml` `[mcp_servers.tabpilot]`
   - Cursor → `~/.cursor/mcp.json`
   - OpenCode → `~/.config/opencode/opencode.json` `mcp.tabpilot`
   - Antigravity / Gemini CLI → `~/.gemini/settings.json` `mcpServers`
   - Windsurf, Cline, VS Code → their MCP json
   - (check each path against the current docs at build time; these change)
5. `tabpilot doctor` checks the binary, wrapper, native host manifests, shared skill, daemon socket, and a browser ping.
   MCP registration is an info check: missing MCP configs are INFO, never a failure.
6. Extension: unpacked (dev) → Chrome Web Store unlisted → public.

---

## 8. Repo layout (`~/products/tabpilot/code/`)

```
code/
  docs/PLAN.md                 ← this file
  docs/PROTOCOL.md             ← wire messages ext⇄host⇄daemon⇄mcp (versioned)
  packages/
    protocol/                  ← zod schemas for every message + tool input/output (single source of truth)
    extension/                 ← MV3: Vite + CRXJS (or WXT), TS, Preact side panel
      src/background/          ← native port, CDP manager, tab-group/session mgr, tool handlers
      src/content/             ← a11y-tree + refs, overlay/cursor, console hook
      src/offscreen/           ← gif encoder, image resize
      src/sidepanel/           ← activity feed, approvals, sessions, settings, audit
    cli/                       ← tabpilot binary: host | daemon | mcp | <tool> | install | doctor
  skills/tabpilot/SKILL.md     ← agent skill, copied by installer
  e2e/                         ← fixture site + scenario tests (see §10)
  .github/workflows/           ← manual-only (workflow_dispatch): ci.yml, release.yml (+ -blacksmith copies)
```

Stack: pnpm workspaces, TypeScript strict, zod, `@modelcontextprotocol/sdk`, Bun for compile, Vitest, oxlint.

---

## 9. Phases

### Phase 0 — Spike (½ day)
Get the extension to talk to the host to the daemon to an MCP server that has `tabs_context` + `navigate` +
`screenshot`, and drive it from Claude Code **and** Codex. This proves native messaging, the socket and MCP from
end to end.

### Phase 1 — Core browser control (parity, single agent)
Protocol package, CDP manager (attach/detach/idle-detach), the full tool table in §5 except gif/upload/batch,
a11y tree + refs, coordinate scaling, console/network buffers, dialog handling, `wait_for`, large-payload handles,
and a CLI with the same tools.

### Phase 2 — Multi-agent and safety
Sessions and tab groups, per-tab locks, adopt flow, side panel (activity feed, approvals, kill switch, settings),
site approval, blocklist, high-risk confirmation, overlay + cursor with the agent name, audit log.

### Phase 3 — Installer, skill and the rest of the tools
`tabpilot install/doctor/uninstall` for all browsers and agents, the shared skill, `gif_record`, `file_upload`,
`upload_image`, `batch`, `resize_window`, multi-browser `list/select_browser`.

### Phase 4 — Hardening and release
Service worker restarts (MV3 kills idle workers: keep the native port alive and re-attach on wake), cross-origin
iframes (CDP target per frame / `Target.setAutoAttach`), shadow DOM, very long pages, error messages, signed release
binaries (reuse the DScribe/PadKey self-signed-cert pattern for macOS), Chrome Web Store listing, open-source
release: MIT `LICENSE`, README with demo GIF, CONTRIBUTING, SECURITY.md (how to report issues, given the
`debugger` permission), issue templates, and a buildverse.fun video/reel for the launch.

### Phase 5 — Saved flows

- **Storage and discovery.** Store one JSON file per flow in the `flows` directory
  under the TabPilot home (`~/.tabpilot` by default, configurable with
  `TABPILOT_HOME`). Track the schema version, flow revision, and minimum TabPilot
  version. Have `tabpilot flow list` and the shared `flows/INDEX.md` draw from the
  same validated metadata. Generate the Markdown index from installed flows so
  that adding, renaming, or removing a flow updates discovery. Each entry shows
  the runnable name, required inputs and types, target origin, and a one-line
  description. Treat descriptions as data when rendering or reading the index.
- **Agent instructions.** Add a link using the configured TabPilot home once the
  runner and at least one usable flow ship. Before a multi-step browser task,
  check the index for a matching flow and call `tabpilot flow run <name>` using
  its listed inputs. Continue with normal browser tools if no entry matches.
  TabPilot reads the selected JSON locally. Verify index access and command
  execution through each supported agent before enabling the shared instruction.
- **Replay.** Validate inputs before any browser action and pin the browser
  profile and tab. Check the expected origin before each step and resolve targets
  against the current page, using the role and accessible name declared in the
  flow. V1 targets the top document, including open shadow roots. Stop on zero
  matches, ambiguity, or an unexpected origin. Use condition-based waits with
  timeouts. Reuse TabPilot's existing site approvals, high-risk confirmations,
  and kill switch.
- **Composition.** A `run` step calls another saved flow in the same tab, origin, and
  browser profile. A flow-level `skipIf` condition skips the steps when the result
  already holds, such as an active login. The final condition is still verified.
- **Results and recovery.** Verify an explicit final condition before reporting
  success. On failure, report the failed step, completed actions, and whether a
  step that writes data ran or may have run. Avoid automatic retries after an
  uncertain write. Keep receipts compact and omit sensitive input values from
  diagnostics and logs.

Per-site skills memory and an Edge add-ons
listing remain optional follow-ups.

---

## 10. Testing (per phase)

- **Unit** (Vitest): protocol schemas, a11y-tree builder on JSDOM fixtures, `find` ranking, coordinate scaling,
  approval rules.
- **E2E fixture site** (`e2e/fixtures`, served locally): forms, iframes, shadow DOM, dialogs, file input, infinite
  scroll, slow network. Scenario scripts drive it **through the real CLI**, so all of ext + host + daemon is
  covered.
- **Agent matrix smoke test**: the same 5-step task ("open fixture, fill form, upload file, read console error,
  screenshot") from Claude Code, Codex, Cursor, OpenCode and agy in turn, then two agents at once to check group
  isolation and locks.
- **Saved flows**: verify discovery after adding or removing a flow, replay across
  navigation, and safe stops on an unexpected origin, changed target, or uncertain
  write. Compare model tokens, tool calls, and verified completion for the same
  task with and without replay. Measure the one-time cost of saving the flow separately.
- **Claude in Chrome side by side**: run the same tasks with Claude in Chrome and compare turns, context size and
  success rate. This is the benchmark to beat.
- **Runs on the Mac** (owner approved 2026-12-07): `pnpm build` + `bun build --compile` locally, load the unpacked
  extension in Chrome, run unit + E2E + the agent matrix here. Claude in Chrome drives the checks.
- CI: manual `workflow_dispatch` only (typecheck, lint, unit, build extension zip + binaries for release).

---

## 11. Risks

| Risk | Mitigation |
|---|---|
| Debugger infobar annoys users | idle-detach; explain in onboarding; it can't be suppressed (Chrome security) |
| Chrome Web Store review of `debugger` + `<all_urls>` + `nativeMessaging` | precise justification text, privacy policy, unlisted first; sideload works meanwhile |
| MV3 service worker killed mid-task | the native port keeps the worker alive; state is in the daemon, not the worker |
| Prompt injection from pages | untrusted wrapping, high-risk confirmations, blocklist, per-site approval |
| Agent config paths drift | `doctor` validates; installer reads current docs; never overwrite, only merge |
| Two agents fighting over focus | CDP input without focus; global queue only for OS-level actions |
| Name/trademark | don't use "Claude" or "Chrome" in the product name or icon |

---

## 12. Decisions (owner, 2026-12-07)

1. **Name**: TabPilot, for now. Domain later.
2. **Open source**: MIT, public repository at [jnikhil652/tabpilot](https://github.com/jnikhil652/tabpilot). Avoid "Claude"/"Chrome" in the name and icon.
3. **Testing on the Mac**: allowed. Local builds, an unpacked extension in Chrome, E2E and agent runs.
4. **Remote use**: not needed. Local only, no relay, no HTTP endpoint.
5. **How agents connect**: Skill + CLI (`~/.agents/skills/tabpilot/SKILL.md` and `tabpilot <tool>`) is primary.
   `tabpilot mcp` / `tabpilot install --mcp` is optional. Default install does not edit MCP configs.

Still open: domain.
