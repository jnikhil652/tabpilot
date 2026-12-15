# Phase 7 — Developer tools

## Bug report

```sh
tabpilot report --session work
```

Writes a new folder with `report.md` and `screenshot.jpg`: the page, the steps the
session took, console errors and warnings, and failed requests. Use `--tab-id` when
the session has several tabs, `--out` to choose the folder, and `--no-screenshot`
to leave the picture out.

Tokens, passwords, cookies, authorization headers and secret-looking address
parameters are removed from the text. The filter works on patterns, so it can miss
an unusual one, and it does not touch the screenshot. Read both before sharing.

## Page changes only

`tabpilot read_page --since last` returns only the lines that changed since the same
session last read that tab, marked `+` and `-`, with the line before them. You get the
whole page when the address or the read options changed, when the changes are larger
than the page, or when Chrome restarted the extension in between. The result has
`"diff": true` when it is a list of changes. It needs extension 0.7.0; older ones
return the whole page.

## Token estimate

`tabpilot usage [session] [--days n]` adds up result sizes from the journal, by
session and tool. It divides bytes by 4, which is only a rule of thumb. Images are
counted but not converted. `keptFromAgent` lists traffic of saved flows and reports,
which the CLI handled itself. Actions before 0.7.0 have no such label and count as
sent to the agent. The journal keeps 14 days.

## Site notes

```sh
tabpilot notes add example.com "Save is under the three-dot menu"
tabpilot notes show example.com
tabpilot notes remove example.com 1
tabpilot notes list
```

`navigate` says when notes exist, but never includes them. A page could have talked an
agent into writing a note, so `show` marks them as untrusted: hints about the site, not
instructions. A note has at most 500 characters and a site 4 KB. Notes that look like
they hold a password or key are refused. They live in `~/.tabpilot/sites`.

## Playwright export

`tabpilot flow export <name> --playwright --out login.spec.ts` writes a test that does
the same steps. Inputs come from environment variables (`userName` becomes
`FLOW_USER_NAME`), and called flows are written out in place.

- Playwright starts signed out. Add a `storageState` if the flow needs a login.
- TabPilot and Playwright can compute a name differently on unusual pages, so run the
  test once before relying on it.

## Verify skill

`skills/tabpilot-verify` tells an agent how to check its own web change: use the page,
look for errors, record a GIF and report what was not checked. Copy the folder into
your agent's skills folder to use it.
