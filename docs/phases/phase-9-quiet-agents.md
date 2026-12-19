# Phase 9 — Quiet agents

Agents now work in tabs behind the one you are using.

## Background tabs

`tabs_create` opens a tab in the background. Chrome no longer jumps to the
front and your tab no longer switches. Pass `--active` when you want to watch.

A new window also opens without focus, so it does not cover your work. Each
session remembers its current tab, so later calls without a tab id go to the
tab the agent just opened.

Background tabs are kept from being discarded, and are woken if Chrome froze
them anyway. A call that waits on page content gives up after 20 seconds
instead of hanging.

## "Leave site?" prompts

A "Leave site?" prompt in a TabPilot tab is now accepted automatically. It is
not accepted during a handoff, when you are the one working in the tab.
`tabs_close` no longer hangs on these prompts.

## Notifications

When an agent needs you — an approval, or a handoff — you get a notification.
It has Allow once and Deny buttons, and I'm done for a handoff. Clicking the
notification jumps to the tab. If nobody answers, it reminds you again.

## Fixes

- Typing on X no longer entered text twice. Type now checks that focus stayed
  in the field before typing again, and `find` ranks hidden duplicate matches
  last.
- `read_page` missed deeply nested feeds such as X search, and content inside
  web components (slots). It now lists both.
- `get_page_text` returned only one post on feed pages. It now returns every
  post.
- `scroll` now scrolls at the middle of the page, checks that the page moved,
  falls back when the wheel fails, and reports how far it moved in `moved`.
- An agent's click could press TabPilot's own Stop button. It no longer can.

## How it was checked

Covered by unit tests, plus an isolated Chrome for Testing run of each fix
above. The safety checks pass 8/8.
