// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';

import { TabPilotErrorCode, type ToolCallMessage } from '@tabpilot/protocol';

import { ApprovalManager } from '../src/background/approvals';
import { CdpManager } from '../src/background/cdp';
import { TabGroupManager } from '../src/background/tab-groups';
import { ToolDispatcher } from '../src/background/tools';
import { handleContentMessage, type ContentRequest } from '../src/content/index';
import { RefRegistry } from '../src/content/refs';

interface DebugCommand {
  method: string;
  params?: Record<string, unknown>;
}

interface HarnessOptions {
  openChooser?: boolean;
  failClick?: boolean;
  /** `null` omits backendNodeId so the dispatcher falls back to DOM.requestNode. */
  backendNodeId?: number | null;
  fileChooserTimeoutMs?: number;
}

function markedElement(): Element | null {
  const visit = (root: ParentNode): Element | null => {
    const found = root.querySelector(`[data-tabpilot-file-target]`);
    if (found !== null) {
      return found;
    }
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot !== null) {
        const inner = visit(element.shadowRoot);
        if (inner !== null) {
          return inner;
        }
      }
    }
    return null;
  };
  return visit(document);
}

function createHarness(options: HarnessOptions = {}) {
  const commands: DebugCommand[] = [];
  const eventListeners: Array<
    (source: { tabId?: number }, method: string, params?: object) => void
  > = [];
  let markedId: string | null = null;
  const backendNodeId = options.backendNodeId === undefined ? 7 : options.backendNodeId;
  const registry = new RefRegistry();
  const tabs = new Map<number, { id: number; url: string; title: string; groupId: number }>();
  let nextTabId = 1;
  let nextGroupId = 10;

  const chromeApi = {
    tabs: {
      async create(props: { url?: string }): Promise<{ id: number; url: string; title: string }> {
        const tab = {
          id: nextTabId,
          url: props.url ?? '',
          title: 'Cover',
          groupId: -1,
        };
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
      async sendCommand(
        target: { tabId?: number },
        method: string,
        params?: Record<string, unknown>,
      ): Promise<unknown> {
        commands.push({ method, ...(params === undefined ? {} : { params }) });
        if (method === 'Runtime.evaluate') {
          const marked = markedElement();
          markedId = marked?.id ?? null;
          if (marked === null) {
            return { result: { type: 'object', subtype: 'null', value: null } };
          }
          return { result: { type: 'object', subtype: 'node', objectId: 'obj_file' } };
        }
        if (method === 'DOM.describeNode') {
          const node: Record<string, unknown> = { nodeName: 'INPUT', nodeId: 4 };
          if (backendNodeId !== null) {
            node['backendNodeId'] = backendNodeId;
          }
          return { node };
        }
        if (method === 'DOM.requestNode') {
          return { nodeId: 11 };
        }
        if (
          options.failClick === true &&
          method === 'Input.dispatchMouseEvent' &&
          params?.['type'] === 'mousePressed'
        ) {
          throw new Error('click blocked');
        }
        if (
          options.openChooser === true &&
          method === 'Input.dispatchMouseEvent' &&
          params?.['type'] === 'mousePressed'
        ) {
          for (const listener of eventListeners) {
            listener({ tabId: target.tabId }, 'Page.fileChooserOpened', {
              backendNodeId: 99,
              mode: 'selectSingle',
            });
          }
        }
        return {};
      },
      onEvent: {
        addListener(listener: (source: { tabId?: number }, method: string, params?: object) => void): void {
          eventListeners.push(listener);
        },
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
    now: () => 100,
    ...(options.fileChooserTimeoutMs === undefined
      ? {}
      : { fileChooserTimeoutMs: options.fileChooserTimeoutMs }),
  });

  return {
    commands,
    registry,
    cdp,
    tabGroups,
    approvals,
    dispatcher,
    markedId: () => markedId,
  };
}

async function callFileUpload(
  harness: ReturnType<typeof createHarness>,
  args: Record<string, unknown>,
): Promise<Awaited<ReturnType<ToolDispatcher['dispatch']>>> {
  await harness.approvals.setYoloMode(true);
  const created = await harness.tabGroups.tabsCreate(
    'sess_upload',
    'https://example.com/cover',
    true,
    { agentName: 'codex' },
  );
  const call: ToolCallMessage = {
    type: 'tool_call',
    id: 'upload-1',
    sessionId: 'sess_upload',
    agentName: 'codex',
    tool: 'file_upload',
    args: { ...args, tabId: created.tabId },
  };
  return harness.dispatcher.dispatch(call);
}

function setFiles(commands: DebugCommand[]): DebugCommand | undefined {
  return commands.find((command) => command.method === 'DOM.setFileInputFiles');
}

describe('file_upload', () => {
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

  async function upload(html: string, selector: string, options?: HarnessOptions) {
    document.body.innerHTML = html;
    const harness = createHarness(options);
    harnesses.push(harness);
    const element = document.querySelector(selector);
    if (element === null) {
      throw new Error(`missing ${selector}`);
    }
    const ref = harness.registry.assign(element);
    const result = await callFileUpload(harness, {
      ref,
      paths: ['/tmp/cover.png', '/tmp/extra.png'],
    });
    return { harness, ref, result };
  }

  it('sets files on the ref itself when that node is a hidden file input', async () => {
    const { harness, result } = await upload(
      '<input id="self" type="file" style="display:none;width:0;height:0">',
      '#self',
    );

    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ uploaded: true, via: 'self' });
    expect(harness.markedId()).toBe('self');
    expect(setFiles(harness.commands)?.params).toEqual({
      files: ['/tmp/cover.png', '/tmp/extra.png'],
      backendNodeId: 7,
    });
    expect(harness.commands.some((command) => command.method === 'DOM.getNodeForLocation')).toBe(
      false,
    );
    expect(harness.commands.some((command) => command.method === 'DOM.describeNode')).toBe(true);
    expect(document.querySelector('[data-tabpilot-file-target]')).toBeNull();
  });

  it('sets files on a descendant file input inside an open shadow root', async () => {
    document.body.innerHTML = '<div id="host"></div>';
    const host = document.querySelector('#host');
    if (host === null) {
      throw new Error('missing host');
    }
    host.attachShadow({ mode: 'open' }).innerHTML =
      '<input id="inner" type="file" hidden>';
    const harness = createHarness();
    harnesses.push(harness);
    const result = await callFileUpload(harness, {
      ref: harness.registry.assign(host),
      paths: ['/tmp/cover.png'],
    });

    expect(result.result).toEqual({ uploaded: true, via: 'descendant' });
    expect(harness.markedId()).toBe('inner');
    expect(setFiles(harness.commands)?.params).toMatchObject({ backendNodeId: 7 });
  });

  it('sets files on the input referenced by a label', async () => {
    const { harness, result } = await upload(
      `
        <label id="cover-label" for="cover">Add a cover image</label>
        <input id="cover" type="file" hidden>
      `,
      '#cover-label',
    );

    expect(result.result).toEqual({ uploaded: true, via: 'label' });
    expect(harness.markedId()).toBe('cover');
  });

  it('sets files on the nearest, most recently added input outside the dialog', async () => {
    const { harness, result } = await upload(
      `
        <input id="older" type="file">
        <div role="dialog"><button id="add">Add a cover image</button></div>
        <input id="cover" type="file" style="display:none">
      `,
      '#add',
    );

    expect(result.result).toEqual({ uploaded: true, via: 'nearby' });
    expect(harness.markedId()).toBe('cover');
    expect(harness.commands.some((command) => command.method === 'DOM.getNodeForLocation')).toBe(
      false,
    );
  });

  it('targets a file input by selector without a ref', async () => {
    document.body.innerHTML = '<input id="direct" type="file" hidden>';
    const harness = createHarness();
    harnesses.push(harness);
    const result = await callFileUpload(harness, {
      selector: '#direct',
      paths: ['/tmp/cover.png'],
    });

    expect(result.result).toEqual({ uploaded: true, via: 'selector' });
    expect(harness.markedId()).toBe('direct');
    expect(setFiles(harness.commands)?.params).toMatchObject({
      files: ['/tmp/cover.png'],
      backendNodeId: 7,
    });
  });

  it('falls back to DOM.requestNode when describeNode has no backend id', async () => {
    const { harness, result } = await upload(
      '<input id="self" type="file" hidden>',
      '#self',
      { backendNodeId: null },
    );

    expect(result.result).toEqual({ uploaded: true, via: 'self' });
    expect(setFiles(harness.commands)?.params).toEqual({
      files: ['/tmp/cover.png', '/tmp/extra.png'],
      nodeId: 11,
    });
    expect(harness.commands.some((command) => command.method === 'DOM.requestNode')).toBe(true);
  });

  it('clicks the ref and uses the file chooser backend node when no input is associated', async () => {
    const { harness, result } = await upload('<button id="add">Add a cover image</button>', '#add', {
      openChooser: true,
    });

    expect(result.result).toEqual({ uploaded: true, via: 'file-chooser' });
    expect(setFiles(harness.commands)?.params).toEqual({
      files: ['/tmp/cover.png', '/tmp/extra.png'],
      backendNodeId: 99,
    });
    const intercepts = harness.commands.filter(
      (command) => command.method === 'Page.setInterceptFileChooserDialog',
    );
    expect(intercepts.map((command) => command.params?.['enabled'])).toEqual([true, false]);
    const setIndex = harness.commands.findIndex(
      (command) => command.method === 'DOM.setFileInputFiles',
    );
    const disableIndex = harness.commands.findIndex(
      (command) =>
        command.method === 'Page.setInterceptFileChooserDialog' &&
        command.params?.['enabled'] === false,
    );
    expect(setIndex).toBeGreaterThan(-1);
    expect(disableIndex).toBeGreaterThan(setIndex);
  });

  it('returns invalid args and disables interception when no chooser opens', async () => {
    const { harness, result } = await upload('<button id="add">Add</button>', '#add', {
      fileChooserTimeoutMs: 40,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({
      code: TabPilotErrorCode.INVALID_ARGS,
      message: expect.stringMatching(/no file input found for ref ref_1 and no file chooser opened/),
    });
    const intercepts = harness.commands.filter(
      (command) => command.method === 'Page.setInterceptFileChooserDialog',
    );
    expect(intercepts.map((command) => command.params?.['enabled'])).toEqual([true, false]);
    expect(setFiles(harness.commands)).toBeUndefined();
  });

  it('disables interception when the click fails', async () => {
    const { harness, result } = await upload('<button id="add">Add</button>', '#add', {
      openChooser: true,
      failClick: true,
    });

    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: TabPilotErrorCode.CDP_ERROR });
    const intercepts = harness.commands.filter(
      (command) => command.method === 'Page.setInterceptFileChooserDialog',
    );
    expect(intercepts.map((command) => command.params?.['enabled'])).toEqual([true, false]);
  });

  it('rejects a selector that is not a file input, and a call with neither ref nor selector', async () => {
    document.body.innerHTML = '<button id="add">Add</button>';
    const harness = createHarness();
    harnesses.push(harness);

    const missed = await callFileUpload(harness, {
      selector: '#add',
      paths: ['/tmp/cover.png'],
    });
    expect(missed.ok).toBe(false);
    expect(missed.error).toMatchObject({
      code: TabPilotErrorCode.INVALID_ARGS,
      message: expect.stringMatching(/selector #add did not match a file input/),
    });
    expect(
      harness.commands.some((command) => command.method === 'Page.setInterceptFileChooserDialog'),
    ).toBe(false);

    const missing = await callFileUpload(harness, { paths: ['/tmp/cover.png'] });
    expect(missing.ok).toBe(false);
    expect(missing.error).toMatchObject({
      code: TabPilotErrorCode.INVALID_ARGS,
      message: expect.stringMatching(/file_upload requires ref or selector|args do not match/),
    });
  });
});
