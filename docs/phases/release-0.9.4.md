# TabPilot 0.9.4

0.9.3 was built but not released; its fix is included here.

- **TabPilot no longer closes tabs you are using.** A session's tabs used to close
  10 minutes after its last command, even a half-filled form. Now only tabs an agent
  opened in the background that you never looked at are closed. Tabs you viewed or
  shared leave the group and stay open, and so does every tab with "Keep tabs" on.
- **Icon-only buttons and links have names.** They use the label of the icon inside
  (`aria-label`, `alt` or `title`), in `read_page`, `find`, recordings and flows.
- **Flows can pick one of several matching elements** with `nth` (counted from 1) and
  `row` (text in the same table row, which can hold an input). `row` keeps working when
  the table is sorted differently; `nth` uses whatever is in that place.
- **Drafts save repeated and unnamed controls by place** and list them under `notes`.
  Check each note before you save.
- **Downloads from another site are saved as a click** on the link. The flow itself
  still never leaves its own site.
- **Recordings keep clicks on table headers and styled text** without a button role.

A flow with `nth` or `row` needs the 0.9.4 extension. An older one would ignore them,
so TabPilot refuses to run the flow there.

The extension changes reach the Web Store copy once Google approves 0.9.4.

Upgrading: `brew upgrade tabpilot`, then `tabpilot install`.
