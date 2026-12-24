# TabPilot 0.9.2

- **YOLO mode never asks for permission.** Taking over an open tab and site rules
  set to `ask` used to ask even with YOLO mode on. Now they go ahead.
- Blocked sites, read-only sites, account checks and the kill switch still apply in
  YOLO mode, and an agent cannot take over a blocked tab. A handoff still waits
  for you.
- `tabpilot install` links the skill into `~/.claude/skills`, so Claude Code finds
  it without an extra step. An existing `tabpilot` skill there is left alone.
- Fixed a hang on the first browser call after Chrome starts. Chrome sometimes never
  answers when asked for a managed (company) policy; TabPilot now waits 3 seconds at
  most, and applies the policy as soon as it arrives.

**Check your rules:** if you use an `ask` rule as a safety limit, YOLO mode now
skips it. Use `block` or `read-only` for limits that must always hold.

The YOLO change is in the extension. The Web Store copy gets it once Google
approves 0.9.2.

Upgrading: `brew upgrade tabpilot`, then `tabpilot install`.
