---
name: tabpilot-verify
description: Check a web change you just made in the user's real Chrome - open the local or preview URL with TabPilot, do what a user would do, look for console errors and failed requests, record a GIF, and write a short result. Use after finishing a UI or web change, or for "verify this in the browser", "check it works", "test my change", "record a demo of this change", "add a GIF to the PR".
---

# tabpilot-verify

Prove a web change works by using it. Read the `tabpilot` skill first; its rules apply.

## 1. Decide what to check

- From the diff, write down: the page, the steps a user takes, and what must be
  visible at the end. Add one thing that could have broken nearby.
- Use the app that is already running. If none is, ask before starting a server.
- Local, preview or staging only. On production, look but do not change anything.

## 2. Run it

```sh
tabpilot tabs_create --session verify --agent <you>
tabpilot navigate --json '{"tabId":ID,"url":"http://localhost:3000/cart"}' --session verify --agent <you>
tabpilot gif_record --json '{"tabId":ID,"action":"start"}' --session verify --agent <you>
# do the steps with find, click, form_input and wait_for
tabpilot read_page --tab-id ID --since last --session verify --agent <you>
tabpilot gif_record --json '{"tabId":ID,"action":"stop"}' --session verify --agent <you>
tabpilot gif_record --json '{"tabId":ID,"action":"export","filename":"cart-fix.gif"}' --session verify --agent <you>
```

- Open the page before you start recording; a blank tab cannot be recorded.
- Reload first if the page was open before your change.
- Check the end result with `wait_for` or `read_page`. A click that returned `ok`
  is not proof.
- `tabpilot console` and `tabpilot network`: were there errors, and are they new?
- The GIF shows whatever is on the page. Use test data, and do not record a page
  with private details.
- Found a bug? `tabpilot report --session verify` saves the evidence. Fix it, then
  repeat the whole check from the start.

## 3. Report

Say plainly:

- **Checked:** the steps, and the URL
- **Result:** works, or what failed
- **Not checked:** other browsers, sizes, sign-in states, or anything skipped
- **GIF:** the path that `export` returned, inside the browser's Downloads folder

Never write "verified" for something you did not see.

## Pull request

Only when the user asks. Open the PR page in Chrome, attach the GIF to a comment
with `tabpilot upload_image` or `tabpilot file_upload`, wait until the upload link
appears in the box, show the user the text, and submit after they agree.
