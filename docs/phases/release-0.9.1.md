# TabPilot 0.9.1

TabPilot is on the [Chrome Web Store](https://chromewebstore.google.com/detail/tabpilot/clihpjgdelefjabkhiknedanoimjjoda).

- `tabpilot install` now connects the Web Store extension without an extension
  id. Use `--extension-id` only for an unpacked copy; ids you added before are kept.
- `tabpilot doctor` tells you to run `tabpilot install` again when the browser
  setup does not allow the Web Store extension yet.
- Extension and command-line versions that differ only in the last number no
  longer show an update warning.
- On a Mac, shortcuts such as Cmd+A and Cmd+Z now work in text fields.

The shortcut fix is in the extension. The Web Store copy gets it once Google
approves 0.9.1.

Upgrading: `brew upgrade tabpilot`, then `tabpilot install`.
