# Browser tool benchmark

Compares TabPilot, Playwright MCP and Chrome DevTools MCP on five tasks: sign in and add a
note, find a value in a 400-row table, change a setting two pages deep, explain a broken
page, and delete one item behind a confirmation dialog.

## How it stays fair

- Same model, system prompt, task text and Chrome build. All three tools run through MCP.
- Each run starts with no settings, memory, skills or built-in tools, and with new random data.
- The site's server state or an exact value decides success, not the agent's answer.
- Tool versions are fixed in `run.mjs`. Every run is written to the results file, failures too.
- A run that hangs is stopped after 5 minutes and counts as a failure. A run is `valid: false`
  only if the tool never started.

## Limits

- The tasks are small, local pages. They say little about large or signed-in sites, which is
  where using your own Chrome matters most.
- The TabPilot project wrote the tasks.
- TabPilot's browser is already open, as in normal use. The other two start one on first use,
  which adds to their time.
- All tool descriptions are loaded up front. Clients that load tools on demand use fewer tokens.
- Cost depends on prompt caching, and so on the order of runs. Compare input tokens as well.
- TabPilot is usually used through its CLI and skill, which this does not measure.

## Run it

You need Claude Code, signed in, and a Chrome with the TabPilot extension connected, with
approvals off in that test profile. Use a separate profile, not your own.

```sh
BENCH_CHROME="/path/to/chrome" BENCH_TABPILOT=tabpilot \
  node bench/browser-tools/run.mjs --out results.jsonl --runs 3
```

Each run uses your Claude account and stops at `--max-usd` (default 1). `--tasks`, `--tools`
and `--model` narrow it down. `--transcripts <folder>` keeps full transcripts; they contain
local paths, so check them before sharing.
