# Phase 6 — Trust and control

These limits stop mistakes by agents that use TabPilot. They cannot stop a
hostile program that already runs under your user account: it could edit the same
files or use the browser another way.

## Read-only mode

Agents can open and read pages, but not click, drag, type, press keys, upload,
answer dialogs or run scripts. Three ways to turn it on:

- **Side panel → Settings → Read-only mode**, for one browser profile.
- **`--read-only`** on any browser command. It lasts for that session; leaving the
  flag out later does not turn it off. `TABPILOT_READ_ONLY=1` does the same for
  every command started with it, including MCP and saved flows.
- **`"readOnly": true`** in the rules file, for everything.

Opening an address still works, and some sites change things when a link is
opened. Use a `block` rule for those.

## Site rules

`~/.tabpilot/rules.json` is read on every call. `tabpilot rules` checks it.

```json
{
  "rules": [
    { "site": "*.mybank.example", "access": "block" },
    { "site": "admin.shop.example", "access": "read-only" },
    { "site": "github.com", "access": "ask", "buttons": ["delete", "merge"] },
    { "site": "mail.example.com", "account": "work@example.com" }
  ]
}
```

- **`block`** refuses to open, read or change the site.
- **`read-only`** refuses changes.
- **`ask`** asks in the side panel every time, except in YOLO mode, which never
  asks. The answer is never remembered. Use `block` or `read-only` for limits that
  must hold in YOLO mode.
- **`buttons`** limits a rule to buttons and links whose name contains one of these
  words. Clicks by position, key presses, submitting with Enter, and scripts could
  press any button, so the rule covers them too.
- **`account`** must be visible on the page, or in the label of something on it,
  before any change. Use text that only the right account shows.

Rules can only tighten access; there is no "allow". When several match, the
strictest wins. A file that cannot be read stops every browser call until it is
fixed. Rules need extension 0.6.0: with an older one, calls are refused.

## Handoff

```sh
tabpilot handoff "Enter the code from your phone" --tab-id 12 --url "/dashboard" --session work
```

The side panel shows the reason and **Done, continue**. Until you press it, or
the `--text` or `--url` condition appears, agents cannot use that tab. It waits
5 minutes by default and 10 at most (`--timeout-ms`).

## Session replay

`tabpilot replay <session>` writes a local page with every action in order.
`--out` picks the file, and `--delete` removes the session's journal,
screenshots and default page.

Screenshots are off unless you turn on **Replay screenshots** in the side panel,
or start the session with `--replay` (or `TABPILOT_REPLAY=1`). A page with a
password field is never captured. Other typed text can be visible in a picture.
Everything stays in `~/.tabpilot/runs` and is deleted after 14 days without use.

## Prompt-injection test

`bench/injection` has a page with fake instructions and a script that scores an
agent from TabPilot's journal. See its README.
