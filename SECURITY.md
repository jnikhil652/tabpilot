# Security policy

TabPilot is a local tool that attaches a debugger to your real browser. That is a large amount of power. This document is the threat model, what we do about it, and how to report a hole.

## Supported versions

Security fixes land on the default branch. There is no long-term support branch yet. Use the current release.

## Threat model

TabPilot is a Manifest V3 extension with three permissions that matter together:

| Capability | What an attacker wants it for |
|---|---|
| `debugger` | Attach the Chrome DevTools Protocol to any tab: read the DOM, run script, dispatch input, capture screenshots, read console and network. |
| `nativeMessaging` | A process on the machine that speaks to the extension. A confused or replaceable host can relay attacker commands into the browser. |
| `<all_urls>` | Content scripts and host access on every origin, including sites where the user is signed in. |

The extension runs inside the user's normal profile. It can see logged-in sessions. It is not a separate throwaway browser.

### Who we are defending against

- **Another local process** (malware, a compromised npm script, a different agent) trying to drive the browser or attach to the daemon socket.
- **A web page** trying to impersonate the extension, talk to the native host, or inject instructions into an agent's context (prompt injection via page text, console, dialogs, or network bodies).
- **A buggy or malicious agent** taking an action the user did not mean: paying, deleting, uploading a file outside allowed directories, or reading secrets.
- **Enterprise rollout** where an admin must be able to block origins and limit which agents may connect.

### Out of scope

- A person who already has an interactive desktop session as you. They can click the same buttons. TabPilot does not try to stop the logged-in user.
- Compromise of the browser itself, the OS, or the agent's model provider.
- Phishing pages the user chooses to approve. Approval is a user decision. The blocklist and high-risk prompts reduce accidents. They are not a content filter.
- Hiding the browser's debugger infobar. The browser shows it on purpose. We do not attempt to suppress it.

There is no remote-access feature. A vulnerability that adds a network listener, a relay, or an unauthenticated HTTP API is in scope and should be reported.

## Mitigations

- **Unix socket `0600`.** `~/.tabpilot/run.sock` is owner read/write only. `~/.tabpilot` is `0700`. Other users on the machine cannot connect. On Windows the equivalent is a user-scoped named pipe. Nothing binds a TCP or HTTP port.
- **Native messaging `allowed_origins`.** The host manifest names this extension id only. Chrome will not let another extension or a web page open `com.tabpilot.host`. The host is a relay. It does not accept browser commands from anywhere else.
- **No network listener.** `tabpilotd` speaks the local socket protocol only. MCP is stdio, spawned by the agent. There is no cloud relay and no telemetry.
- **Untrusted page content.** Tool results that contain page-authored text wrap those strings in `<untrusted-page-content>` and set `_meta.untrusted: true`. Agents are instructed to treat that text as data. `fetch_handle` keeps the flag of the stored result.
- **Per-site approval.** The first action on an origin waits for an explicit decision (once, this agent, always, or block), up to 120 seconds, then fails closed.
- **Blocklist.** Built-in patterns for banking, payments, password managers, and government-ID sites, plus user patterns. `chrome://` and other extension pages are blocked. Managed policy (`managed_schema.json`: `blockedUrlPatterns`, `allowedAgents`) applies the same rules for an enterprise install.
- **High-risk confirmation.** Clicks whose accessible name matches `pay|buy|place order|send|delete|transfer|publish|submit payment` on a non-allowlisted site need a separate user OK.
- **Kill switch.** `Cmd+Shift+.` or the side-panel button detaches every debugger, rejects queued calls, and pauses sessions until resumed.
- **Audit log.** Each tool attempt is appended to `~/.tabpilot/audit/YYYY-MM-DD.jsonl` and shown in the side panel. Typed secrets are redacted from logged args.

Passwords, card numbers, and cookies are not tool results. Calls that would read `input[type=password]`, autofill payment cards, or read cookies fail. They do not return a partial secret.

## Honest limits

**`eval_js` guards are best effort.** The daemon refuses expressions that look like they read `document.cookie` or password fields, and `eval_js` is off by default on sensitive sites. This is string-level refusal, not a JavaScript sandbox. Obfuscated script can slip past it. Treat `eval_js` as a sharp tool on sites you have approved, not as a security boundary. Do not enable it on banking or password-manager origins.

**The debugger infobar is the browser's, and it is real.** While the DevTools Protocol is attached, Chromium shows "TabPilot started debugging this browser". TabPilot cannot hide that bar, and it should not. The debugger detaches after **30 seconds** idle so the bar does not stay up all day. If you see the bar when no agent is working, detach from the side panel or hit the kill switch and treat it as a bug.

**Content-script refs and overlays run in the page.** A hostile page can see that an agent is driving the tab (the overlay is meant to be visible). It cannot open the native host. It can still try to influence the agent through on-screen text. That is why results are marked untrusted and why high-risk clicks ask you.

## Reporting a vulnerability

Please report privately. A public GitHub issue gives anyone watching the repo a working recipe before a fix exists.

1. Open a [GitHub Security Advisory](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability) on this repository (**Security → Advisories → Report a vulnerability**). If the advisory form is unavailable, email the maintainers listed on the repository and wait for a private reply before posting details anywhere public.
2. Include what you can: affected version or commit, operating system, browser, the agent client if one is involved, and a minimal way to reproduce. `tabpilot doctor` output helps.
3. Please give us a chance to ship a fix before you publish. We aim to acknowledge within 7 days and to keep you updated if a fix takes longer. We will credit you in the advisory unless you ask us not to.

Out-of-scope items above, and feature requests, belong in a normal GitHub issue.
