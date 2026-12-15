// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';

import type { ToolCallMessage } from '@tabpilot/protocol';

import { ApprovalManager } from '../src/background/approvals';
import { CdpManager } from '../src/background/cdp';
import { TabGroupManager } from '../src/background/tab-groups';
import { ToolDispatcher } from '../src/background/tools';
import { handleContentMessage, type ContentRequest } from '../src/content/index';
import { RefRegistry } from '../src/content/refs';

/** How often the export looked whether the file was finished. */
let looks = 0;

const SECRET = 'correct-horse-battery-staple';

function createHarness() {
  const messages: Record<string, unknown>[] = [];
  const downloads: { filename?: string }[] = [];
  const registry = new RefRegistry();
  const tabs = new Map<number, { id: number; url: string; title: string; groupId: number }>();
  let nextTabId = 1;
  let nextGroupId = 10;

  const chromeApi = {
    tabs: {
      async create(props: { url?: string }): Promise<{ id: number; url: string; title: string }> {
        const tab = { id: nextTabId, url: props.url ?? '', title: 'Example', groupId: -1 };
        nextTabId += 1;
        tabs.set(tab.id, tab);
        return { id: tab.id, url: tab.url, title: tab.title };
      },
      async get(tabId: number) {
        const tab = tabs.get(tabId);
        if (tab === undefined) {
          throw new Error(`no tab ${tabId}`);
        }
        return { ...tab };
      },
      async update(tabId: number, props: { url?: string }) {
        const tab = tabs.get(tabId);
        if (tab !== undefined && props.url !== undefined) {
          tab.url = props.url;
        }
        return tab === undefined ? { id: tabId } : { ...tab };
      },
      async group(groupOptions: { tabIds: number[]; groupId?: number }): Promise<number> {
        const groupId = groupOptions.groupId ?? nextGroupId;
        if (groupOptions.groupId === undefined) {
          nextGroupId += 1;
        }
        for (const tabId of groupOptions.tabIds) {
          const tab = tabs.get(tabId);
          if (tab !== undefined) {
            tab.groupId = groupId;
          }
        }
        return groupId;
      },
      async sendMessage(_tabId: number, message: ContentRequest): Promise<unknown> {
        return handleContentMessage(message, document, registry);
      },
    },
    tabGroups: {
      async update(): Promise<void> {
        return undefined;
      },
    },
    storage: {
      local: {
        async get(): Promise<Record<string, unknown>> {
          return {};
        },
        async set(): Promise<void> {
          return undefined;
        },
      },
    },
    debugger: {
      async attach(): Promise<void> {
        return undefined;
      },
      async detach(): Promise<void> {
        return undefined;
      },
      async sendCommand(): Promise<unknown> {
        return {};
      },
    },
    runtime: {
      async sendMessage(message: Record<string, unknown>): Promise<Record<string, unknown>> {
        messages.push(message);
        if (message['action'] === 'export') {
          return { ok: true, recording: false, dataBase64: 'R0lGODlh' };
        }
        return { ok: true, recording: message['action'] !== 'stop' };
      },
    },
    downloads: {
      async download(options: { filename?: string }): Promise<number> {
        downloads.push(options);
        looks = 0;
        return 1;
      },
      async search() {
        looks += 1;
        return [looks < 2 ? { state: 'in_progress' } : { state: 'complete', filename: '/dl/tabpilot/secret.gif' }];
      },
    },
  };

  const cdp = new CdpManager({ chromeApi, idleTimeoutMs: 0 });
  const tabGroups = new TabGroupManager({ chromeApi });
  const approvals = new ApprovalManager({ chromeApi, timeoutMs: 30 });
  const dispatcher = new ToolDispatcher({
    cdp,
    tabGroups,
    approvals,
    chromeApi,
    now: () => 1_700_000_000_000,
  });

  return { messages, downloads, registry, cdp, tabGroups, approvals, dispatcher };
}

describe('gif_record action capture', () => {
  const harnesses: ReturnType<typeof createHarness>[] = [];

  afterEach(() => {
    document.body.replaceChildren();
    for (const harness of harnesses) {
      harness.cdp.dispose();
      harness.tabGroups.dispose();
      harness.approvals.dispose();
    }
    harnesses.length = 0;
  });

  it('logs the click label and redacts password typing', async () => {
    document.body.innerHTML = `
      <button id="signin">Sign in</button>
      <input id="pw" type="password">
    `;
    const button = document.querySelector('#signin');
    const input = document.querySelector('#pw');
    if (button === null || !(input instanceof HTMLInputElement)) {
      throw new Error('missing controls');
    }

    const harness = createHarness();
    harnesses.push(harness);
    await harness.approvals.setYoloMode(true);
    const created = await harness.tabGroups.tabsCreate('sess_gif', 'https://example.com/login', true, {
      agentName: 'codex',
    });

    const call = async (
      id: string,
      tool: ToolCallMessage['tool'],
      args: Record<string, unknown>,
    ): Promise<Awaited<ReturnType<ToolDispatcher['dispatch']>>> => {
      const message: ToolCallMessage = {
        type: 'tool_call',
        id,
        sessionId: 'sess_gif',
        agentName: 'codex',
        tool,
        args: { tabId: created.tabId, ...args },
      };
      return harness.dispatcher.dispatch(message);
    };

    const started = await call('gif-start', 'gif_record', { action: 'start' });
    expect(started.ok).toBe(true);

    const typed = await call('gif-type', 'type', {
      ref: harness.registry.assign(input),
      text: SECRET,
    });
    expect(typed.ok).toBe(true);

    const clicked = await call('gif-click', 'click', {
      ref: harness.registry.assign(button),
    });
    expect(clicked.ok).toBe(true);

    const exported = await call('gif-export', 'gif_record', {
      action: 'export',
      showClicks: false,
      quality: 'low',
      fps: 5,
      maxWidth: 640,
      filename: '../secret.gif',
    });
    expect(exported.ok).toBe(true);
    expect(exported.result).toMatchObject({ recording: false, path: '/dl/tabpilot/secret.gif' });

    expect(JSON.stringify(harness.messages)).not.toContain(SECRET);

    const exportMessage = harness.messages.find((message) => message['action'] === 'export');
    expect(exportMessage?.['showClicks']).toBe(false);
    expect(exportMessage?.['quality']).toBe('low');
    expect(exportMessage?.['fps']).toBe(5);
    expect(exportMessage?.['maxWidth']).toBe(640);
    const actions = exportMessage?.['actions'];
    expect(Array.isArray(actions)).toBe(true);
    if (!Array.isArray(actions)) {
      return;
    }
    expect(actions.map((entry) => (entry as { label?: string }).label)).toEqual([
      'type "(password)"',
      'click "Sign in"',
    ]);
    expect(harness.downloads[0]?.filename).toBe('tabpilot/secret.gif');
    expect(looks).toBe(2);
  });
});
