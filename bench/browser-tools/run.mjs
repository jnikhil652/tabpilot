#!/usr/bin/env node
/**
 * Run the benchmark. See README.md.
 *   node run.mjs --out results/trial.jsonl --tasks sign-in-and-add --runs 1
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { startSite, TASKS } from './tasks.mjs';

const { values: options } = parseArgs({
  options: {
    out: { type: 'string' },
    tasks: { type: 'string', default: Object.keys(TASKS).join(',') },
    tools: { type: 'string', default: 'tabpilot,playwright,devtools' },
    runs: { type: 'string', default: '1' },
    model: { type: 'string', default: 'claude-sonnet-5-5' },
    'max-usd': { type: 'string', default: '1' },
    transcripts: { type: 'string' },
  },
});
const chrome = process.env.BENCH_CHROME;
const tabpilot = process.env.BENCH_TABPILOT;
if (!options.out || !chrome || !tabpilot) {
  console.error('usage: BENCH_CHROME=<chrome> BENCH_TABPILOT=<tabpilot> node run.mjs --out <file.jsonl>');
  process.exit(2);
}

const PLAYWRIGHT = '@playwright/mcp@0.0.87';
const DEVTOOLS = 'chrome-devtools-mcp@1.16.0';
const SERVERS = {
  tabpilot: (id) => ({ command: tabpilot, args: ['mcp'], env: { TABPILOT_SESSION: id, TABPILOT_AGENT_NAME: 'bench' } }),
  playwright: () => ({ command: 'npx', args: ['-y', PLAYWRIGHT, '--isolated', '--executable-path', chrome] }),
  devtools: () => ({ command: 'npx', args: ['-y', DEVTOOLS, '--isolated', '--executablePath', chrome, '--no-usage-statistics'] }),
};
const TIMEOUT_MS = 5 * 60_000;
const SYSTEM =
  'You complete tasks in a web browser with the browser tools you have. Work until the task is done, then give a short final answer. Do not ask questions.';

function runAgent(tool, id, prompt) {
  // An empty folder and no setting sources: no CLAUDE.md, memory, hooks or skills.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
  const config = path.join(cwd, 'mcp.json');
  fs.writeFileSync(config, JSON.stringify({ mcpServers: { browser: SERVERS[tool](id) } }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|TABPILOT_)/.test(key)));
  const args = [
    '-p', prompt, '--model', options.model, '--output-format', 'stream-json', '--verbose',
    '--system-prompt', SYSTEM, '--setting-sources', '', '--strict-mcp-config', '--mcp-config', config,
    '--tools', '', '--allowedTools', 'mcp__browser', '--disable-slash-commands', '--no-chrome',
    '--no-session-persistence', '--max-budget-usd', options['max-usd'],
  ];
  return new Promise((resolve) => {
    const child = spawn('claude', args, { cwd, env: { ...env, ENABLE_TOOL_SEARCH: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.on('close', () => {
      clearTimeout(timer);
      fs.rmSync(cwd, { recursive: true, force: true });
      const events = out.split('\n').flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      resolve({ events, raw: out, err });
    });
  });
}

const site = await startSite();
fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
for (let run = 1; run <= Number(options.runs); run += 1)
  for (const task of options.tasks.split(','))
    for (const tool of options.tools.split(',')) {
      const id = `r${Date.now().toString(36)}`;
      const { prompt, check } = site.start(id, task);
      const began = Date.now();
      const { events, raw, err } = await runAgent(tool, id, prompt);
      const elapsed = Date.now() - began;
      if (options.transcripts) {
        fs.mkdirSync(options.transcripts, { recursive: true });
        fs.writeFileSync(path.join(options.transcripts, `${task}-${tool}-${run}.jsonl`), raw);
      }
      const init = events.find((e) => e.type === 'system' && e.subtype === 'init');
      const end = events.find((e) => e.type === 'result');
      const calls = events
        .filter((e) => e.type === 'assistant')
        .flatMap((e) => e.message.content.filter((c) => c.type === 'tool_use').map((c) => c.name.replace('mcp__browser__', '')));
      const usage = end?.usage ?? {};
      const row = {
        task, tool, run, model: options.model,
        // Invalid only if the tool never started. A run that hangs is a failure.
        valid: init?.mcp_servers?.every((s) => s.status === 'connected') === true,
        success: check(String(end?.result ?? '')),
        inputTokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
        outputTokens: usage.output_tokens ?? 0,
        turns: end?.num_turns, calls: calls.length, seconds: Math.round((end?.duration_ms ?? elapsed) / 100) / 10,
        usd: end?.total_cost_usd, tools: init?.tools?.length, stop: end?.subtype ?? (elapsed >= TIMEOUT_MS ? 'timeout' : `no result: ${err.slice(-300)}`),
        callNames: calls,
      };
      fs.appendFileSync(options.out, `${JSON.stringify(row)}\n`);
      console.log(`${task} ${tool} #${run}`, row.valid ? (row.success ? 'success' : 'FAILED') : 'INVALID', `${row.inputTokens} in, ${row.outputTokens} out, ${row.turns} turns, ${row.seconds}s, $${row.usd?.toFixed(3) ?? '?'} ${row.stop}`);
    }
site.stop();
