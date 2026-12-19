// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';

import { TabPilotErrorCode, TypeOutputSchema, type ToolCallMessage } from '@tabpilot/protocol';

import { ApprovalManager } from '../src/background/approvals';
import { CdpManager } from '../src/background/cdp';
import { TabGroupManager } from '../src/background/tab-groups';
import { ToolDispatcher } from '../src/background/tools';
import { handleContentMessage, type ContentRequest } from '../src/content/index';
import { findElements } from '../src/content/find';
import { RefRegistry } from '../src/content/refs';
import { TYPE_TARGET_ATTR } from '../src/content/type-target';

interface DebugCommand {
  method: string;
  params?: Record<string, unknown>;
}

interface HarnessOptions {
  /** When false, `Input.insertText` does not change the field. Default true. */
  insertTextLands?: boolean;
  /** When false, per-character key events do not change the field. Default true. */
  keyEventsLand?: boolean;
  /** Text goes to whatever has focus, like a real browser, not to the marked field. */
  landInActive?: boolean;
  /** Focus jumps here just before insertText lands. */
  stealFocusOnInsert?: () => HTMLElement | null;
}

function appendToActive(chunk: string): void {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    active.value += chunk;
  }
}

function findMarked(root: ParentNode = document): Element | null {
  for (const el of root.querySelectorAll(`[${TYPE_TARGET_ATTR}]`)) {
    return el;
  }
  for (const el of root.querySelectorAll('*')) {
    if (el.shadowRoot !== null) {
      const inner = findMarked(el.shadowRoot);
      if (inner !== null) {
        return inner;
      }
    }
  }
  return null;
}

function appendToMarked(chunk: string): void {
  const target = findMarked();
  if (target === null || chunk === '') {
    return;
  }
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    target.value = target.value.slice(0, start) + chunk + target.value.slice(end);
    const next = start + chunk.length;
    try {
      target.setSelectionRange(next, next);
    } catch {
      // Some input types reject a selection range.
    }
    return;
  }
  target.textContent = `${target.textContent ?? ''}${chunk}`;
}

function createHarness(options: HarnessOptions = {}) {
  const commands: DebugCommand[] = [];
  const insertTextLands = options.insertTextLands !== false;
  const keyEventsLand = options.keyEventsLand !== false;
  const land = options.landInActive === true ? appendToActive : appendToMarked;
  const registry = new RefRegistry();
  const tabs = new Map<number, { id: number; url: string; title: string; groupId: number }>();
  let nextTabId = 1;
  let nextGroupId = 10;

  const chromeApi = {
    tabs: {
      async create(props: { url?: string }): Promise<{ id: number; url: string; title: string }> {
        const tab = { id: nextTabId, url: props.url ?? '', title: 'Posts', groupId: -1 };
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
        _target: { tabId?: number },
        method: string,
        params?: Record<string, unknown>,
      ): Promise<unknown> {
        commands.push({ method, ...(params === undefined ? {} : { params }) });
        if (method === 'Input.insertText') {
          options.stealFocusOnInsert?.()?.focus();
          if (insertTextLands) land(String(params?.['text'] ?? ''));
        }
        if (
          method === 'Input.dispatchKeyEvent' &&
          params?.['type'] === 'char' &&
          keyEventsLand
        ) {
          land(String(params['text'] ?? ''));
        }
        return {};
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
  });

  return { commands, registry, cdp, tabGroups, approvals, dispatcher };
}

async function callType(
  harness: ReturnType<typeof createHarness>,
  args: Record<string, unknown>,
): Promise<Awaited<ReturnType<ToolDispatcher['dispatch']>>> {
  await harness.approvals.setYoloMode(true);
  const created = await harness.tabGroups.tabsCreate(
    'sess_type',
    'https://example.com/posts',
    true,
    { agentName: 'codex' },
  );
  const call: ToolCallMessage = {
    type: 'tool_call',
    id: 'type-1',
    sessionId: 'sess_type',
    agentName: 'codex',
    tool: 'type',
    args: { ...args, tabId: created.tabId },
  };
  return harness.dispatcher.dispatch(call);
}

function charEvents(commands: DebugCommand[]): DebugCommand[] {
  return commands.filter(
    (command) =>
      command.method === 'Input.dispatchKeyEvent' && command.params?.['type'] === 'char',
  );
}

describe('type', () => {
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

  it('types into an input and verifies insertText', async () => {
    document.body.innerHTML = '<input id="title">';
    const input = document.querySelector('#title');
    if (!(input instanceof HTMLInputElement)) {
      throw new Error('missing input');
    }
    const harness = createHarness();
    harnesses.push(harness);
    const result = await callType(harness, {
      ref: harness.registry.assign(input),
      text: 'Hello',
    });

    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ typed: true, verified: true, method: 'insertText' });
    expect(TypeOutputSchema.safeParse(result.result).success).toBe(true);
    expect(input.value).toBe('Hello');
    expect(input.hasAttribute(TYPE_TARGET_ATTR)).toBe(false);
    expect(charEvents(harness.commands)).toHaveLength(0);
    expect(harness.commands.some((command) => command.method === 'Input.insertText')).toBe(true);
    expect(
      harness.commands.some(
        (command) =>
          command.method === 'Input.dispatchMouseEvent' && command.params?.['type'] === 'mousePressed',
      ),
    ).toBe(false);
  });

  it('types into a nested contenteditable inside a wrapper', async () => {
    document.body.innerHTML = `
      <div id="wrap" role="textbox">
        <div id="editor" contenteditable="true" tabindex="0"></div>
      </div>
    `;
    const wrap = document.querySelector('#wrap');
    const editor = document.querySelector('#editor');
    if (wrap === null || editor === null) {
      throw new Error('missing composer');
    }
    const harness = createHarness();
    harnesses.push(harness);
    const result = await callType(harness, {
      ref: harness.registry.assign(wrap),
      text: 'Post body',
    });

    expect(result.result).toEqual({ typed: true, verified: true, method: 'insertText' });
    expect(editor.textContent).toBe('Post body');
    expect(wrap.getAttribute(TYPE_TARGET_ATTR)).toBeNull();
  });

  it('types into an editor inside an open shadow root', async () => {
    document.body.innerHTML = '<div id="host"></div>';
    const host = document.querySelector('#host');
    if (host === null) {
      throw new Error('missing host');
    }
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<div id="editor" contenteditable="plaintext-only" tabindex="0"></div>';
    const editor = shadow.querySelector('#editor');
    const harness = createHarness();
    harnesses.push(harness);
    const result = await callType(harness, {
      ref: harness.registry.assign(host),
      text: 'Shadow post',
    });

    expect(result.result).toEqual({ typed: true, verified: true, method: 'insertText' });
    expect(editor?.textContent).toBe('Shadow post');
    expect(host.textContent).toBe('');
  });

  it('falls back to key events when insertText does not land', async () => {
    document.body.innerHTML = '<div id="editor" contenteditable="true" tabindex="0"></div>';
    const editor = document.querySelector('#editor');
    if (editor === null) {
      throw new Error('missing editor');
    }
    const harness = createHarness({ insertTextLands: false });
    harnesses.push(harness);
    const result = await callType(harness, {
      ref: harness.registry.assign(editor),
      text: 'Hi',
    });

    expect(result.result).toEqual({ typed: true, verified: true, method: 'keyEvents' });
    expect(editor.textContent).toBe('Hi');
    expect(charEvents(harness.commands).map((command) => command.params?.['text'])).toEqual([
      'H',
      'i',
    ]);
    const insert = harness.commands.find((command) => command.method === 'Input.insertText');
    expect(insert?.params).toMatchObject({ text: 'Hi' });
    // Only `char` may carry text, or each character is typed twice.
    expect(
      harness.commands.filter(
        (command) =>
          command.method === 'Input.dispatchKeyEvent' &&
          command.params?.['type'] !== 'char' &&
          command.params?.['text'] !== undefined,
      ),
    ).toEqual([]);
  });

  it('falls back to execCommand when insertText and key events do not land', async () => {
    document.body.innerHTML = '<div id="editor" contenteditable="true" tabindex="0"></div>';
    const editor = document.querySelector('#editor');
    if (editor === null) {
      throw new Error('missing editor');
    }
    const previous = Object.getOwnPropertyDescriptor(document, 'execCommand');
    Object.defineProperty(document, 'execCommand', {
      configurable: true,
      writable: true,
      value: (command: string, _showUi?: boolean, value?: string): boolean => {
        if (command === 'insertText' && typeof value === 'string') {
          appendToMarked(value);
          return true;
        }
        return false;
      },
    });
    const harness = createHarness({ insertTextLands: false, keyEventsLand: false });
    harnesses.push(harness);
    try {
      const result = await callType(harness, {
        ref: harness.registry.assign(editor),
        text: 'Via command',
      });
      expect(result.result).toEqual({ typed: true, verified: true, method: 'execCommand' });
      expect(editor.textContent).toBe('Via command');
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(document, 'execCommand');
      } else {
        Object.defineProperty(document, 'execCommand', previous);
      }
    }
  });

  it.each([
    ['accepts paragraphs that read back with extra line breaks', 'One\n\n\n\n\nTwo', true],
    ['does not type again when the field changed in another way', 'ONE TWO', false],
  ])('%s', async (_name, shown, verified) => {
    document.body.innerHTML = '<div id="editor" contenteditable="true" tabindex="0"></div>';
    const editor = document.querySelector('#editor')!;
    const harness = createHarness();
    harnesses.push(harness);
    // jsdom has no innerText; the getter stands in for what the editor renders.
    Object.defineProperty(editor, 'innerText', {
      get: () => (editor.textContent === '' ? '' : shown),
    });
    const result = await callType(harness, {
      ref: harness.registry.assign(editor),
      text: 'One\n\nTwo',
    });
    expect(result.result).toMatchObject({ verified, method: 'insertText' });
    expect(editor.textContent).toBe('One\n\nTwo');
    expect(charEvents(harness.commands)).toHaveLength(0);
    if (!verified) expect(JSON.stringify(result.result)).toContain('may appear twice');
  });

  it('types nothing when a dialog pulls focus back from a field behind it', async () => {
    document.body.innerHTML = `
      <main aria-hidden="true"><textarea id="behind" placeholder="What's happening?"></textarea></main>
      <div role="dialog"><textarea id="composer" placeholder="What's happening?"></textarea></div>
    `;
    const behind = document.querySelector<HTMLTextAreaElement>('#behind');
    const composer = document.querySelector<HTMLTextAreaElement>('#composer');
    if (behind === null || composer === null) throw new Error('missing composer');
    // X's focus trap: anything outside the dialog loses focus on the next tick.
    behind.addEventListener('focus', () => setTimeout(() => composer.focus(), 0));
    const harness = createHarness({ landInActive: true });
    harnesses.push(harness);

    const result = await callType(harness, { ref: harness.registry.assign(behind), text: 'Hello' });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(TabPilotErrorCode.INVALID_ARGS);
    expect(result.error?.message).toContain('nothing was typed');
    expect(composer.value).toBe('');
    expect(behind.value).toBe('');
    expect(harness.commands.some((command) => command.method === 'Input.insertText')).toBe(false);
  });

  it('does not type again when focus moves away while typing', async () => {
    document.body.innerHTML = '<textarea id="field"></textarea><textarea id="other"></textarea>';
    const field = document.querySelector<HTMLTextAreaElement>('#field');
    const other = document.querySelector<HTMLTextAreaElement>('#other');
    if (field === null || other === null) throw new Error('missing fields');
    const harness = createHarness({ landInActive: true, stealFocusOnInsert: () => other });
    harnesses.push(harness);

    const result = await callType(harness, { ref: harness.registry.assign(field), text: 'Hello' });

    expect(result.ok).toBe(true);
    expect(result.result).toMatchObject({ typed: true, verified: false, method: 'insertText' });
    expect(String((result.result as Record<string, unknown>)['warning'])).toContain('Focus moved');
    expect(other.value).toBe('Hello');
    expect(field.value).toBe('');
    expect(charEvents(harness.commands)).toHaveLength(0);
  });

  it('returns an error when the field never takes focus', async () => {
    document.body.innerHTML = '<div id="editor" contenteditable="true"></div>';
    const editor = document.querySelector('#editor');
    if (editor === null) {
      throw new Error('missing editor');
    }
    const original = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = () => undefined;
    const harness = createHarness();
    harnesses.push(harness);
    try {
      const result = await callType(harness, {
        ref: harness.registry.assign(editor),
        text: 'Nope',
      });
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe(TabPilotErrorCode.INVALID_ARGS);
      expect(result.error?.message).toMatch(/focus/i);
      expect(result.error?.nextStep).toMatch(/contenteditable/i);
      expect(harness.commands.some((command) => command.method === 'Input.insertText')).toBe(false);
      expect(
        harness.commands.some(
          (command) =>
            command.method === 'Input.dispatchMouseEvent' &&
            command.params?.['type'] === 'mousePressed',
        ),
      ).toBe(true);
    } finally {
      HTMLElement.prototype.focus = original;
    }
  });

  it('types into the already focused element when no ref is given', async () => {
    document.body.innerHTML = '<input id="title">';
    const input = document.querySelector('#title');
    if (!(input instanceof HTMLInputElement)) {
      throw new Error('missing input');
    }
    input.focus();
    const harness = createHarness();
    harnesses.push(harness);
    const result = await callType(harness, { text: 'Hello' });

    expect(result.result).toEqual({ typed: true, verified: true, method: 'insertText' });
    expect(input.value).toBe('Hello');
  });

  it('warns instead of reporting silent success when nothing can be verified', async () => {
    document.body.innerHTML = '<p>No editor</p>';
    const harness = createHarness();
    harnesses.push(harness);
    const result = await callType(harness, { text: 'Hello' });

    expect(result.ok).toBe(true);
    expect(result.result).toMatchObject({
      typed: true,
      verified: false,
      method: 'insertText',
    });
    expect(result.result).toHaveProperty('warning');
    expect(TypeOutputSchema.safeParse({ typed: true, verified: false, method: 'insertText' }).success).toBe(
      false,
    );
    expect(TypeOutputSchema.safeParse(result.result).success).toBe(true);
  });
});

describe('find with a dialog open', () => {
  afterEach(() => document.body.replaceChildren());

  it('puts the field inside the dialog before the hidden one behind it', () => {
    document.body.innerHTML = `
      <main aria-hidden="true"><textarea id="behind" placeholder="What's happening?"></textarea></main>
      <div role="dialog"><textarea id="composer" placeholder="What's happening?"></textarea></div>
    `;
    const registry = new RefRegistry();
    const [first] = findElements(document, "What's happening? text box", { registry });
    expect(first).toBeDefined();
    expect(registry.resolve(first?.ref ?? '')).toBe(document.querySelector('#composer'));
  });
});
