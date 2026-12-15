# TabPilot privacy policy

Last updated: 2026-12-15

TabPilot lets a coding agent that you run on your computer control tabs in your
browser. It has no account, no analytics and no TabPilot server.

## What TabPilot handles

When your agent asks for it, the extension reads content from tabs in that
agent's tab group: page text, page structure, screenshots, console messages,
network requests, and the results of clicks and typing. Site approvals,
settings and an optional profile name are kept in the browser's local storage.

If you press **Start recording** in the side panel, the extension also notes
which buttons, links and fields you use in that one tab until you stop. It never
reads what you type. The tab shows a red badge while this is on.

## Where it goes

The extension sends results only to the TabPilot program on your own computer,
through the browser's native messaging. That program passes them to the agent
that asked.

**Your agent is separate software.** If it uses an online AI model, it may send
page content to that provider under the provider's own privacy terms. Choose the
sites you approve with that in mind.

The TabPilot developer does not receive, sell or share your data.

## What is stored on your computer

- An activity log in `~/.tabpilot/audit`: the time, agent, action and any
  address your agent opened. Text typed into pages is left out.
- An action journal in `~/.tabpilot/runs`: the page address and the role and
  name of each button or field used, by your agent or by you while you record a
  flow. Text typed into pages is left out, and secret-looking address values
  are removed. A file is deleted after 14 days without use.
- Replay screenshots, next to the journal, only if you or your agent turn them
  on. They can show text typed into pages. Pages with a password field are
  skipped. They are deleted with the journal.
- Your site rules, in `~/.tabpilot/rules.json`.
- Site notes that you or your agent save, in `~/.tabpilot/sites`, until you remove them.
- Bug reports, only when asked, in the folder you choose. Secrets are removed from the
  text by pattern; the screenshot is not changed.
- Flows you save, in `~/.tabpilot/flows`.
- Files you export, such as recordings, in your downloads folder.

Delete `~/.tabpilot` and remove the extension to erase all of it, apart from
files you exported.

## Your controls

Each new site needs your approval unless you turn approvals off. Read-only mode
and site rules limit what agents may do. You can block
sites, stop all agents at once, and review activity in the side panel.

## Contact

Questions and reports: https://github.com/jnikhil652/tabpilot/issues
