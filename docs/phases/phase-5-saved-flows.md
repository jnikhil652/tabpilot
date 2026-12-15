# Phase 5 — Saved flows

Saved flows let an agent repeat a verified browser task in one CLI call. The
agent passes a flow name and typed inputs. TabPilot resolves each target on the
current page, waits for the expected state, and returns a compact result.

## Use a saved flow

`tabpilot flow list` returns the installed flow names, inputs, target origins,
and descriptions. It also refreshes `flows/INDEX.md` inside the configured
TabPilot home directory. A flow definition lives beside the index as its own
JSON file.

```sh
tabpilot flow save invoice-search.json
tabpilot flow list
tabpilot flow run invoice-search --input '{"invoice":"INV-42"}' --session billing --agent codex
```

The run receipt records whether the final condition was verified. If replay
stops after an interaction, inspect the receipt before rerunning the flow.

TabPilot picks the browser profile in this order: `--browser`, the profile bound
on this machine, the `browserId` in the flow, then the only connected profile.
It stops and lists the profiles if none of these settles it. Bind a flow once
with an alias or ID, or undo it with `--clear`:

```sh
tabpilot flow bind invoice-search --browser work
```

Within that session, TabPilot reuses a
single tab at `startUrl` or opens a new one if there is no match. If multiple
tabs match, pass `--tab-id` to select one of them. Use `tabpilot flow remove
<name>` to delete a definition and refresh the index.

## Definition

Use the exact role and accessible name you observed on the site. Leave out
`browserId` so other people can use the flow; older flows with `schemaVersion` 1
and a `browserId` still work. This example uses a fictitious billing site.

```json
{
  "schemaVersion": 2,
  "revision": 1,
  "minTabPilotVersion": "0.3.0",
  "name": "invoice-search",
  "description": "Find an invoice in the billing dashboard.",
  "origin": "https://billing.example.com",
  "startUrl": "https://billing.example.com/invoices",
  "inputs": {
    "invoice": { "type": "string" }
  },
  "steps": [
    {
      "action": "fill",
      "target": { "role": "textbox", "name": "Invoice number" },
      "value": "{{inputs.invoice}}"
    },
    {
      "action": "click",
      "target": { "role": "button", "name": "Search" }
    }
  ],
  "postcondition": { "kind": "text", "value": "Search results" }
}
```

Definitions support `navigate` with a same-origin `url`, `wait` with a text or
URL condition, `click` with a `target`, `fill` with a `target` and a declared
input reference, and `run` to call another saved flow. `fill` replaces the current form value. Use a final condition
that becomes true only after the task succeeds.

### Call another flow

A `run` step runs another installed flow in the same tab, so a login can be used
on its own and inside longer tasks:

```json
{ "action": "run", "flow": "billing-login", "inputs": { "password": "{{inputs.billingPassword}}" } }
```

`inputs` maps the called flow's input names to this flow's inputs. An input left
out of the map uses the caller's input of the same name. TabPilot goes to the
called flow's `startUrl`, runs its steps, and checks its final condition before
it continues. The tab then stays where the called flow ended, so add a `navigate`
step if the next step needs a different page.

Both flows must use the same origin and run in the same browser profile. Save the called flow first.
Missing flows, input mismatches, loops, and calls nested more than five flows
deep (counting the first flow) are rejected on save, and checked again on each
run before any browser action. A flow cannot be removed while another calls it.

### Skip a flow that is already done

Add `skipIf` beside `steps` to skip all of a flow's steps when a condition already
holds, such as being signed in:

```json
"skipIf": { "condition": { "kind": "text", "value": "Sign out" }, "timeoutMs": 3000 }
```

The check runs once the flow's `startUrl` has loaded, both for direct runs and
for `run` steps. It waits up to `timeoutMs` (3000 by default) for the condition,
then runs the steps. The final condition is verified even after a skip.

Prefer text that only appears in the finished state. A URL condition is an
unanchored regular expression over the full URL: `/dashboard` also matches
`/login?next=/dashboard`, and can match briefly before the app redirects to its
login page. Use a pattern such as `^https://billing\\.example\\.com/dashboard$`
(in JSON, with the backslashes doubled as shown).

The success receipt lists skipped flows in `skippedFlows`. If a called flow
fails, `failedStep` is the `run` step and `nested` gives the called flow's name,
stage, and step.

## Scope

- Add CLI commands to save, list, and run versioned JSON flows.
- Let flows call other saved flows, and skip a flow whose result already holds.
- Generate one shared Markdown index from validated definitions. Include the
  flow name, required inputs, target origin, and a short description.
- Keep replay in one browser profile and session-owned tab. Enforce the expected
  origin, require unique element matches, and preserve the normal site and action
  approval rules.
- Verify the final condition. Report completed steps and any uncertain write on
  failure so an agent can decide whether to repair the run or start over.

## Verification

The 2026-12-12 scratch build passed the workspace typecheck and all 230 tests.
A built CLI smoke test with a simulated browser
verified saving, generated discovery, new-tab replay, partial completion on a
failed final check, input redaction, and index refresh on removal.

An isolated Chrome for Testing profile verified form entry, a real click, the
final URL, consecutive runs in one session, and early stops on ambiguous
targets and cross-origin redirects. The run exposed a new-tab navigation race.
Replay now ignores stale new-tab events during initial navigation.

On 2026-12-15 a login flow and a flow that calls it ran in a normal Chrome
profile against a local test site. The signed-out run logged in and saved, the
signed-in run skipped the login, and a wrong password stopped before saving.
The typed password did not appear in the audit log.

Model token savings have yet to be measured.

Enable the shared `AGENTS.md` link once a useful flow is installed and discovery
works through the supported agent clients.
