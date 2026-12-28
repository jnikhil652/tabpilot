/**
 * `ToolDispatcher` — turns one `tool_call` into one `tool_result`.
 *
 * Every browser tool from `docs/PROTOCOL.md` §6 is handled here. The rules that
 * matter for safety and correctness:
 *
 * - Args are validated against `@tabpilot/protocol` before anything runs.
 * - The kill switch short-circuits every call, and switching it on detaches
 *   every debugger.
 * - A tab is only addressable inside the caller's session tab group.
 * - The origin is approved before any page is read or driven.
 * - Page-authored strings are wrapped in `<untrusted-page-content>`.
 * - `batch` runs steps in order and stops at the first failure by default.
 *
 * Input goes through CDP (`Input.dispatch*`) rather than OS-level events, so an
 * agent can drive a background tab without stealing focus.
 */

import { diffLines } from './page-diff';
import {
  BatchInputSchema,
  checkEvalJsSafety,
  isUrlBlocked,
  JournalTargetSchema,
  evaluatePolicy,
  isWriteCall,
  HANDOFF_DEFAULT_TIMEOUT_MS,
  PolicySchema,
  TabPilotErrorCode,
  TOOL_INPUT_SCHEMAS,
  wrapUntrustedContent,
  type BatchableToolName,
  type JournalMeta,
  type Policy,
  type ToolCallMessage,
  type ToolName,
  type ToolResultMessage,
} from '@tabpilot/protocol';

import { originOf, type ApprovalManager } from './approvals.js';
import {
  CdpError,
  computeScreenshotScale,
  InvalidPatternError,
  type CdpManager,
  type ConsoleEntry,
  type DialogInfo,
  type NetworkEntry,
} from './cdp.js';
import {
  NEXT_STEPS,
  ToolError,
  toErrorPayload,
  toToolError,
} from './errors.js';
import { tabNotInSessionError, type TabGroupManager } from './tab-groups.js';
import {
  GifActionLog,
  gifExportFilename,
  readGifRecordOptions,
  type GifAction,
  type GifActionDraft,
} from './gif-log.js';

export const MAX_SCREENSHOT_WIDTH = 1280;
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 20_000;
/** How long a content-script call may wait before the page is declared not answering. */
export const CONTENT_MESSAGE_TIMEOUT_MS = 20_000;
/** How long the one wake retry of a content-script call may wait. */
export const CONTENT_RETRY_TIMEOUT_MS = 10_000;
/** Error shown when a content-script call times out, wake retry included. */
const CONTENT_TIMEOUT_MESSAGE =
  'The page did not answer in 20 s (it may be frozen, discarded or still loading)';
/** How often a background tab may be woken at most, per tab. */
const WAKE_THROTTLE_MS = 5_000;
/** How long to wait for a discarded tab to finish reloading. */
export const DISCARDED_RELOAD_TIMEOUT_MS = 15_000;
/** How long `file_upload` waits for `Page.fileChooserOpened` after clicking. */
export const FILE_CHOOSER_TIMEOUT_MS = 1_500;
const NETWORK_IDLE_QUIET_MS = 500;
/** How long `type` waits to see whether a page takes focus back from its field. */
const TYPE_FOCUS_SETTLE_MS = 60;
const WAIT_POLL_MS = 200;
/** How long a flow step waits for its target while the previous step's page loads. */
const FLOW_TARGET_WAIT_MS = 5_000;
/** Replay screenshots are taken after these; changes get one before. */
const SHOT_AFTER: ReadonlySet<ToolName> = new Set<ToolName>(['navigate', 'wait_for', 'read_page']);
/** Work while a dialog is open. A batch checks each of its steps. */
const DIALOG_SAFE: ReadonlySet<ToolName> = new Set<ToolName>([
  'batch',
  'console',
  'dialog',
  'handoff',
  'tabs_adopt',
  'tabs_close',
  'tabs_context',
  'tabs_create',
]);
/** What these did before the dialog opened. Repeating them would open it again. */
const DIALOG_RESULT: Partial<Record<ToolName, Record<string, unknown>>> = {
  click: { clicked: true },
  eval_js: { value: null },
  flow_step: { performed: true },
  form_input: { set: true },
  key: { pressed: true },
  type: {
    typed: true,
    verified: false,
    method: 'insertText',
    warning: 'a dialog opened before the text could be checked',
  },
};
const MAX_LAST_READS = 30;
const DOWNLOAD_POLL_MS = 200;
const DOWNLOAD_LOOKS = 50;
const HANDOFF_POLL_MS = 1_000;
const CLICK_SETTLE_MS = 50;
/** Give up after about a second, for example on an element that never stops moving. */
const CLICK_SETTLE_LOOKS = 20;
/** Poll for the scroll position to change after a wheel, up to about 300 ms. */
const SCROLL_POLL_MS = 50;
const SCROLL_POLL_LOOKS = 6;
/** Give up waiting for the wheel itself after this long; the scrollBy fallback still runs. */
const SCROLL_WHEEL_TIMEOUT_MS = 1_500;
const SCROLL_NO_MOVE_WARNING =
  'Nothing moved: the page or element under the point is already at the end or does not scroll. ' +
  'Pass --ref of the scrollable list or x/y over it.';

const KEY_MODIFIERS = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;

export interface ToolOutcome {
  result: unknown;
  untrusted: boolean;
  /** For the daemon's action journal; the agent never sees it. */
  journal?: JournalMeta;
}

export interface ToolContext {
  sessionId: string;
  agentName: string;
  policy?: Policy;
  /** Save screenshots for `tabpilot replay`. */
  replay?: boolean;
}

interface FlowPointerGuard {
  expectedOrigin: string;
  role: string;
  name: string;
  place: Record<string, unknown>;
  originAlreadyApproved: boolean;
}

export interface ToolDispatcherOptions {
  cdp: CdpManager;
  tabGroups: TabGroupManager;
  approvals: ApprovalManager;
  /** Injected `chrome` namespace. Resolved from the global when omitted. */
  chromeApi?: unknown;
  /** Default `Date.now`. */
  now?: () => number;
  /** Diagnostics sink. */
  logger?: (message: string) => void;
  /** Wait for `Page.fileChooserOpened` during `file_upload`. */
  fileChooserTimeoutMs?: number;
  /** macOS editing shortcuts need explicit commands. Detected from the user agent when omitted. */
  isMac?: boolean;
}

// ---------------------------------------------------------------------------
// Minimal Chrome surface
// ---------------------------------------------------------------------------

interface TabDetailsLike {
  id?: number;
  url?: string;
  title?: string;
  active?: boolean;
  groupId?: number;
  windowId?: number;
  discarded?: boolean;
  autoDiscardable?: boolean;
}

interface TabsApi {
  sendMessage?(
    tabId: number,
    message: unknown,
    options?: { frameId?: number },
  ): Promise<unknown>;
  get?(tabId: number): Promise<TabDetailsLike>;
  update?(
    tabId: number,
    props: { url?: string; active?: boolean; autoDiscardable?: boolean },
  ): Promise<TabDetailsLike>;
  goBack?(tabId: number): Promise<void>;
  goForward?(tabId: number): Promise<void>;
  reload?(tabId: number, props?: { bypassCache?: boolean }): Promise<void>;
}

interface WebNavigationDetails {
  tabId: number;
  frameId?: number;
  url?: string;
  error?: string;
}

/** A newly opened tab's default page can abort after a flow starts navigating. */
export function isSupersededNewTabEvent(
  details: { tabId: number; frameId?: number; url?: string },
  tabId: number,
  ignoreNewTabEvents: boolean,
): boolean {
  return (
    ignoreNewTabEvents &&
    details.tabId === tabId &&
    (details.frameId ?? 0) === 0 &&
    /^chrome:\/\/(?:newtab|new-tab-page)(?:\/|$)/.test(details.url ?? '')
  );
}

interface WebNavigationApi {
  getAllFrames?(details: { tabId: number }): Promise<{ frameId: number }[] | null>;
  onCompleted?: {
    addListener(listener: (details: WebNavigationDetails) => void): void;
    removeListener?(listener: (details: WebNavigationDetails) => void): void;
  };
  onErrorOccurred?: {
    addListener(listener: (details: WebNavigationDetails) => void): void;
    removeListener?(listener: (details: WebNavigationDetails) => void): void;
  };
}

interface WindowsApi {
  update?(windowId: number, props: { width?: number; height?: number }): Promise<unknown>;
  getLastFocused?(): Promise<{ id?: number }>;
}

interface OffscreenApi {
  hasDocument?(): Promise<boolean>;
  createDocument?(options: {
    url: string;
    reasons: string[];
    justification: string;
  }): Promise<void>;
}

interface DownloadsApi {
  download?(options: { url: string; filename: string; saveAs?: boolean }): Promise<number>;
  search?(query: { id: number }): Promise<{ state?: string; filename?: string; error?: string }[]>;
}

interface RuntimeLike {
  sendMessage?(message: unknown): Promise<unknown>;
}

interface ChromeLike {
  tabs?: TabsApi;
  webNavigation?: WebNavigationApi;
  windows?: WindowsApi;
  offscreen?: OffscreenApi;
  downloads?: DownloadsApi;
  runtime?: RuntimeLike;
}

interface Point {
  x: number;
  y: number;
}

interface ResolvedTarget extends Point {
  width: number;
  height: number;
  role?: string;
  accessibleName?: string;
  isHighRisk: boolean;
  coveredBy?: string;
}

export interface KeyStroke {
  key: string;
  code: string;
  keyCode: number;
  modifiers: number;
  text?: string;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function invalidArgs(message: string, details?: unknown): ToolError {
  return new ToolError(
    TabPilotErrorCode.INVALID_ARGS,
    `invalid arguments — ${message}`,
    NEXT_STEPS.invalidArgs,
    details,
  );
}

function cdpError(message: string): ToolError {
  return new ToolError(
    TabPilotErrorCode.CDP_ERROR,
    `debugger error — ${message}`,
    NEXT_STEPS.retryCdp,
  );
}

function contentTimeoutError(): ToolError {
  return new ToolError(
    TabPilotErrorCode.CDP_ERROR,
    CONTENT_TIMEOUT_MESSAGE,
    'Call navigate with direction reload, then retry',
  );
}

function isContentTimeout(cause: unknown): boolean {
  return cause instanceof ToolError && cause.message === CONTENT_TIMEOUT_MESSAGE;
}

/**
 * Page JS that finds the element a wheel at `point` would scroll: the nearest
 * ancestor (the element at the point itself included) that can scroll on the
 * wheel's axis, else the document scroller. The position read and the
 * `scrollBy` fallback share this snippet so they resolve the same target.
 */
function scrollTargetSnippet(point: Point, horizontal: boolean): string {
  return `
    const horizontal = ${JSON.stringify(horizontal)};
    let el = document.elementFromPoint(${JSON.stringify(point.x)}, ${JSON.stringify(point.y)});
    let target = null;
    while (el !== null && el !== document.documentElement) {
      const style = window.getComputedStyle(el);
      const scrollable = horizontal
        ? (style.overflowX === 'auto' || style.overflowX === 'scroll') && el.scrollWidth > el.clientWidth
        : (style.overflowY === 'auto' || style.overflowY === 'scroll') && el.scrollHeight > el.clientHeight;
      if (scrollable) { target = el; break; }
      el = el.parentElement;
    }
    const scrollTarget =
      target !== null ? target : document.scrollingElement || document.documentElement;
  `;
}

function scrollReadExpression(point: Point, horizontal: boolean): string {
  return `(() => {${scrollTargetSnippet(point, horizontal)}
    return { x: scrollTarget.scrollLeft, y: scrollTarget.scrollTop };
  })()`;
}

function scrollByExpression(
  point: Point,
  horizontal: boolean,
  deltaX: number,
  deltaY: number,
): string {
  return `(() => {${scrollTargetSnippet(point, horizontal)}
    scrollTarget.scrollBy({
      left: ${JSON.stringify(deltaX)},
      top: ${JSON.stringify(deltaY)},
      behavior: 'instant',
    });
    return true;
  })()`;
}

function textLanded(before: string, after: string, text: string): boolean {
  if (text === '') {
    return true;
  }
  // Editors show one line break as several, or as non-breaking spaces.
  const plain = (value: string): string => value.replace(/[\s\u200b\ufeff]+/g, '');
  return after !== before && plain(after).includes(plain(text));
}

function typePoint(response: Record<string, unknown>): Point {
  const x = asNumber(response['x']);
  const y = asNumber(response['y']);
  if (x === undefined || y === undefined) {
    throw new ToolError(
      TabPilotErrorCode.NOT_FOUND,
      'the editable field has no position on the page',
      'Scroll the composer into view and retry',
    );
  }
  return { x, y };
}

interface CharacterStroke {
  key: string;
  code: string;
  keyCode: number;
  text: string;
}

/** One typed character as a CDP key, so a contenteditable that ignores `insertText` still receives it. */
function keyStrokeFor(char: string): CharacterStroke {
  if (char === '\n' || char === '\r') {
    return { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' };
  }
  if (char === '\t') {
    return { key: 'Tab', code: 'Tab', keyCode: 9, text: '\t' };
  }
  if (char === ' ') {
    return { key: ' ', code: 'Space', keyCode: 32, text: ' ' };
  }
  if (/^[a-zA-Z]$/.test(char)) {
    const upper = char.toUpperCase();
    return { key: char, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: char };
  }
  if (/^[0-9]$/.test(char)) {
    return { key: char, code: `Digit${char}`, keyCode: char.charCodeAt(0), text: char };
  }
  return { key: char, code: '', keyCode: char.charCodeAt(0), text: char };
}

const FILE_INPUT_VIAS = new Set(['self', 'descendant', 'label', 'nearby', 'selector']);

function isFileInputVia(
  value: string | undefined,
): value is 'self' | 'descendant' | 'label' | 'nearby' | 'selector' {
  return value !== undefined && FILE_INPUT_VIAS.has(value);
}

function isFileChooserTimeout(cause: unknown): boolean {
  return (
    cause instanceof CdpError &&
    cause.message.includes('timed out waiting for Page.fileChooserOpened')
  );
}

/** Page-world walk that finds the content-script marker, including open shadow roots. */
function fileInputLookupExpression(marker: string): string {
  const selector = `[data-tabpilot-file-target="${marker}"]`;
  return `(() => {
    const selector = ${JSON.stringify(selector)};
    const visit = (root) => {
      if (root == null || typeof root.querySelector !== "function") return null;
      const found = root.querySelector(selector);
      if (found) return found;
      const nodes = root.querySelectorAll("*");
      for (let index = 0; index < nodes.length; index += 1) {
        const shadow = nodes[index] && nodes[index].shadowRoot;
        if (shadow) {
          const inner = visit(shadow);
          if (inner) return inner;
        }
      }
      return null;
    };
    return visit(document);
  })()`;
}

/** `batch` accepts the protocol's `steps`/`tool` and the legacy `calls`/`name`. */
export function normalizeBatchArgs(
  tool: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (tool !== 'batch') {
    return args;
  }
  const rawSteps = args['steps'] ?? args['calls'];
  if (!Array.isArray(rawSteps)) {
    return args;
  }
  const steps = rawSteps.map((step) => {
    if (!isRecord(step)) {
      return step;
    }
    return {
      tool: step['tool'] ?? step['name'],
      args: step['args'] ?? {},
    };
  });
  return { ...args, steps };
}

export function parseKeyChord(chord: string): KeyStroke {
  const parts = chord
    .split('+')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (parts.length === 0) {
    throw invalidArgs(`key chord is empty`);
  }

  const keyPart = parts.at(-1) ?? '';
  let modifiers = 0;
  for (const part of parts.slice(0, -1)) {
    const lower = part.toLowerCase();
    if (lower === 'cmd' || lower === 'command' || lower === 'meta' || lower === 'super') {
      modifiers |= KEY_MODIFIERS.meta;
    } else if (lower === 'ctrl' || lower === 'control') {
      modifiers |= KEY_MODIFIERS.ctrl;
    } else if (lower === 'alt' || lower === 'option' || lower === 'opt') {
      modifiers |= KEY_MODIFIERS.alt;
    } else if (lower === 'shift') {
      modifiers |= KEY_MODIFIERS.shift;
    } else {
      throw invalidArgs(`unknown key modifier: ${part}`);
    }
  }

  const special = specialKey(keyPart);
  if (special !== undefined) {
    return { ...special, modifiers };
  }

  if (keyPart.length === 1) {
    const upper = keyPart.toUpperCase();
    const keyCode = upper.codePointAt(0) ?? 0;
    const withCommand = (modifiers & (KEY_MODIFIERS.meta | KEY_MODIFIERS.ctrl)) !== 0;
    const stroke: KeyStroke = {
      key: keyPart,
      code: /[a-z]/i.test(keyPart) ? `Key${upper}` : `Digit${keyPart}`,
      keyCode: /[0-9]/.test(keyPart) ? (keyCode >= 48 ? keyCode : 0) : keyCode,
      modifiers,
    };
    if (!withCommand) {
      stroke.text = keyPart;
    }
    return stroke;
  }

  return { key: keyPart, code: keyPart, keyCode: 0, modifiers };
}

/**
 * On macOS Chrome runs editing shortcuts (Cmd+A, Cmd+Z, Option+Backspace…)
 * through the native menu, not the page, so a synthetic CDP key event does
 * nothing unless it names the editing command. Other platforms handle these
 * shortcuts in the page and need no command.
 */
const MAC_EDITING_COMMANDS: Record<string, string> = {
  'meta+a': 'selectAll',
  'meta+c': 'copy',
  'meta+x': 'cut',
  'meta+v': 'paste',
  'meta+z': 'undo',
  'meta+shift+z': 'redo',
  'meta+Backspace': 'deleteToBeginningOfLine',
  'meta+Delete': 'deleteToEndOfLine',
  'meta+ArrowLeft': 'moveToBeginningOfLine',
  'meta+shift+ArrowLeft': 'moveToBeginningOfLineAndModifySelection',
  'meta+ArrowRight': 'moveToEndOfLine',
  'meta+shift+ArrowRight': 'moveToEndOfLineAndModifySelection',
  'meta+ArrowUp': 'moveToBeginningOfDocument',
  'meta+shift+ArrowUp': 'moveToBeginningOfDocumentAndModifySelection',
  'meta+ArrowDown': 'moveToEndOfDocument',
  'meta+shift+ArrowDown': 'moveToEndOfDocumentAndModifySelection',
  'alt+Backspace': 'deleteWordBackward',
  'alt+Delete': 'deleteWordForward',
  'alt+ArrowLeft': 'moveWordLeft',
  'alt+shift+ArrowLeft': 'moveWordLeftAndModifySelection',
  'alt+ArrowRight': 'moveWordRight',
  'alt+shift+ArrowRight': 'moveWordRightAndModifySelection',
};

/** The macOS editing command for a key stroke, if it is an editing shortcut. */
export function macEditingCommand(stroke: KeyStroke): string | undefined {
  const parts: string[] = [];
  if ((stroke.modifiers & KEY_MODIFIERS.ctrl) !== 0) {
    return undefined;
  }
  if ((stroke.modifiers & KEY_MODIFIERS.meta) !== 0) parts.push('meta');
  if ((stroke.modifiers & KEY_MODIFIERS.alt) !== 0) parts.push('alt');
  if ((stroke.modifiers & KEY_MODIFIERS.shift) !== 0) parts.push('shift');
  if (parts.length === 0 || (parts.length === 1 && parts[0] === 'shift')) {
    return undefined;
  }
  const key = stroke.key.length === 1 ? stroke.key.toLowerCase() : stroke.key;
  return MAC_EDITING_COMMANDS[[...parts, key].join('+')];
}

function detectMac(): boolean {
  const nav = (globalThis as { navigator?: { userAgent?: string } }).navigator;
  return /Mac OS X|Macintosh/.test(nav?.userAgent ?? '');
}

function specialKey(name: string): Omit<KeyStroke, 'modifiers'> | undefined {
  const map: Record<string, { key: string; code: string; keyCode: number }> = {
    enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    return: { key: 'Enter', code: 'Enter', keyCode: 13 },
    escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
    tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    space: { key: ' ', code: 'Space', keyCode: 32 },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    home: { key: 'Home', code: 'Home', keyCode: 36 },
    end: { key: 'End', code: 'End', keyCode: 35 },
    pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
    pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
    insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  };
  return map[name.toLowerCase()];
}

function mouseButtonMask(button: 'left' | 'right' | 'middle'): number {
  if (button === 'right') {
    return 2;
  }
  if (button === 'middle') {
    return 4;
  }
  return 1;
}

function base64ByteLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

export class ToolDispatcher {
  readonly #chrome: ChromeLike;
  readonly #cdp: CdpManager;
  readonly #tabGroups: TabGroupManager;
  readonly #approvals: ApprovalManager;
  readonly #now: () => number;
  readonly #logger: (message: string) => void;
  readonly #fileChooserTimeoutMs: number;
  readonly #isMac: boolean;
  readonly #recording = new Set<number>();
  readonly #gifLog = new GifActionLog();
  /** Last page each session read in a tab. Lost with the service worker: then a full read follows. */
  readonly #lastReads = new Map<string, { page: string; options: string; tree: string }>();
  /** Tabs the user is working in. */
  readonly #handoffTabs = new Set<number>();
  /** Last lifecycle wake per tab, so busy sessions do not spam CDP. */
  readonly #lastWakeAt = new Map<number, number>();
  #killSwitch = false;

  constructor(options: ToolDispatcherOptions) {
    this.#chrome =
      (options.chromeApi as ChromeLike | undefined) ??
      (globalThis as { chrome?: ChromeLike }).chrome ??
      {};
    this.#cdp = options.cdp;
    this.#tabGroups = options.tabGroups;
    this.#approvals = options.approvals;
    this.#now = options.now ?? Date.now;
    this.#logger =
      options.logger ?? ((message: string): void => void console.warn(`[tabpilot] ${message}`));
    this.#fileChooserTimeoutMs = options.fileChooserTimeoutMs ?? FILE_CHOOSER_TIMEOUT_MS;
    this.#isMac = options.isMac ?? detectMac();
    this.#cdp.onDialog((tabId, dialog) => {
      if (this.#leavesOnItsOwn(tabId, dialog)) void this.#acceptLeave(tabId);
    });
  }

  /**
   * "Leave site?" prompts in TabPilot tabs come from the agent's own
   * navigate, back or close, so they are accepted at once. Not during a
   * handoff: then the user is working in the tab and decides.
   */
  #leavesOnItsOwn(tabId: number, dialog: DialogInfo): boolean {
    return dialog.type === 'beforeunload' && !this.#handoffTabs.has(tabId) && !this.#killSwitch;
  }

  async #acceptLeave(tabId: number): Promise<void> {
    try {
      await this.#cdp.handleDialog(tabId, true);
    } catch (cause) {
      this.#logger(`could not accept the leave-site prompt on tab ${tabId}: ${messageOf(cause)}`);
    }
  }

  get killSwitchActive(): boolean {
    return this.#killSwitch;
  }

  /** Latch or clear the kill switch. Latching detaches every debugger. */
  async setKillSwitch(active: boolean): Promise<void> {
    this.#killSwitch = active;
    if (active) {
      await this.#cdp.detachAll();
    }
  }

  /** Entry point for every incoming `tool_call`. Never throws. */
  async dispatch(call: ToolCallMessage): Promise<ToolResultMessage> {
    const startedAt = this.#now();
    if (this.#killSwitch) {
      await this.#cdp.detachAll();
      return this.#errorResult(
        call.id,
        new ToolError(
          TabPilotErrorCode.KILL_SWITCH_ACTIVE,
          'kill switch is on — resume from the side panel',
          NEXT_STEPS.resume,
        ),
        startedAt,
      );
    }

    const tool = asString(call.tool);
    if (tool === undefined) {
      return this.#errorResult(call.id, invalidArgs('tool name is missing'), startedAt);
    }

    const schema = TOOL_INPUT_SCHEMAS[tool as ToolName];
    if (schema === undefined) {
      return this.#errorResult(
        call.id,
        invalidArgs(`unknown tool name: ${tool}`),
        startedAt,
      );
    }

    const rawArgs = isRecord(call.args) ? call.args : {};
    const args = normalizeBatchArgs(tool, rawArgs);
    const parsed = schema.safeParse(args);
    if (!parsed.success) {
      return this.#errorResult(
        call.id,
        invalidArgs(`args do not match the ${tool} input schema`, {
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        }),
        startedAt,
      );
    }

    try {
      const outcome = await this.execute(tool as ToolName, args, {
        sessionId: call.sessionId,
        agentName: call.agentName ?? 'unknown-agent',
        ...(call.policy === undefined ? {} : { policy: PolicySchema.parse(call.policy) }),
        ...(call.replay === true ? { replay: true } : {}),
      });
      const journal = {
        ...(await this.#describe(asNumber(args['tabId']), undefined)),
        ...outcome.journal,
      };
      return {
        type: 'tool_result',
        id: call.id,
        ok: true,
        result: outcome.result,
        _meta: {
          untrusted: outcome.untrusted,
          ...(Object.keys(journal).length === 0 ? {} : { journal }),
          durationMs: Math.max(0, this.#now() - startedAt),
        },
      };
    } catch (cause) {
      return this.#errorResult(call.id, cause, startedAt);
    }
  }

  /** Run one validated tool. Throws `ToolError` on failure. */
  async execute(
    tool: ToolName,
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolOutcome> {
    if (this.#killSwitch) {
      throw new ToolError(
        TabPilotErrorCode.KILL_SWITCH_ACTIVE,
        'kill switch is on — resume from the side panel',
        NEXT_STEPS.resume,
      );
    }

    if (DIALOG_SAFE.has(tool)) return this.#perform(tool, args, context, undefined);
    const tabId =
      asNumber(args['tabId']) ??
      (await this.#tabGroups.tabsContext(context.sessionId)).tabs.find((tab) => tab.active)?.tabId;
    if (tabId === undefined) return this.#perform(tool, args, context, undefined);

    // A dialog freezes the page, so anything sent to it would hang.
    const open = this.#cdp.getDialog(tabId);
    if (open.open) throw dialogError(open);
    let stop = (): void => undefined;
    const opened = new Promise<DialogInfo>((resolve) => {
      stop = this.#cdp.onDialog((id, dialog) => {
        if (id === tabId && !this.#leavesOnItsOwn(id, dialog)) resolve(dialog);
      });
    });
    const work = this.#perform(tool, args, context, tabId);
    try {
      const first = await Promise.race([
        work.then((outcome) => ({ outcome })),
        opened.then((dialog) => ({ dialog })),
      ]);
      if ('outcome' in first) return first.outcome;
      work.catch(() => undefined); // It ends once the dialog is answered.
      const done = DIALOG_RESULT[tool];
      if (done === undefined) throw dialogError(first.dialog);
      const url = (await this.#tab(tabId)).url;
      return {
        result: {
          ...done,
          ...(tool === 'flow_step' ? { action: args['action'] } : {}),
          dialog: {
            type: first.dialog.type,
            message: wrapUntrustedContent(first.dialog.message ?? ''),
          },
          nextStep: 'The page waits for this dialog: call dialog with accept or dismiss',
        },
        untrusted: true,
        ...(url === undefined ? {} : { journal: { url } }),
      };
    } finally {
      stop();
    }
  }

  async #perform(
    tool: ToolName,
    args: Record<string, unknown>,
    context: ToolContext,
    tabId: number | undefined,
  ): Promise<ToolOutcome> {
    await this.#enforcePolicy(tool, args, context, tabId);

    const replay =
      tabId !== undefined && (context.replay === true || this.#approvals.replayShots);
    if (!replay) return this.#run(tool, args, context);
    // Before a change, to show what it acted on; after a page load or a read.
    const before = isWriteCall(tool, args) ? await this.#replayShot(tabId) : undefined;
    const outcome = await this.#run(tool, args, context);
    const shot = before ?? (SHOT_AFTER.has(tool) ? await this.#replayShot(tabId) : undefined);
    return shot === undefined
      ? outcome
      : { ...outcome, journal: { ...outcome.journal, shot } };
  }

  /** Undefined when the agent should get the whole page. */
  #changesSinceLastRead(
    context: ToolContext,
    tabId: number,
    args: Record<string, unknown>,
    tree: string,
    tab: { url?: string | undefined },
  ): string | undefined {
    const key = `${context.sessionId}:${tabId}`;
    const options = JSON.stringify([args['ref'], args['interactiveOnly'], args['depth'], args['maxChars']]);
    const page = (tab.url ?? '').split('#')[0]!;
    const last = this.#lastReads.get(key);
    this.#lastReads.delete(key);
    this.#lastReads.set(key, { page, options, tree });
    if (this.#lastReads.size > MAX_LAST_READS)
      this.#lastReads.delete(this.#lastReads.keys().next().value!);
    if (args['since'] !== 'last' || last?.page !== page || last.options !== options) return undefined;
    const changes = diffLines(last.tree, tree);
    return changes !== undefined && changes.length < tree.length ? changes : undefined;
  }

  /** Best effort, and never on a page with a password field. */
  async #replayShot(tabId: number): Promise<string | undefined> {
    try {
      const frames = (await this.#chrome.webNavigation?.getAllFrames?.({ tabId })) ?? [
        { frameId: 0 },
      ];
      const send = this.#tabs().sendMessage;
      const answers = await Promise.all(
        frames.map(async ({ frameId }) => {
          try {
            return asRecord(
              await send?.call(this.#chrome.tabs, tabId, { type: 'has_password' }, { frameId }),
            );
          } catch {
            return undefined; // A frame that cannot run scripts.
          }
        }),
      );
      if (answers[0]?.['ok'] !== true || answers.some((a) => a?.['found'] === true))
        return undefined;
      const capture = asRecord(
        await this.#cdp.captureScreenshot(tabId, {
          format: 'jpeg',
          quality: 50,
        }),
      );
      return asString(capture?.['data']);
    } catch {
      return undefined;
    }
  }

  async #run(
    tool: ToolName,
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolOutcome> {
    switch (tool) {
      case 'tabs_context':
        return { result: await this.#tabGroups.tabsContext(context.sessionId), untrusted: false };

      case 'tabs_create': {
        const url = asString(args['url']);
        const created = await this.#tabGroups.tabsCreate(context.sessionId, url, args['active'] === true, {
          agentName: context.agentName,
        });
        return { result: created, untrusted: false };
      }

      case 'tabs_close': {
        const tabId = this.#requiredTabId(args);
        return {
          result: await this.#tabGroups.tabsClose(context.sessionId, tabId, {
            // `attach` is a no-op when already attached and enables Page.
            ensureDebuggerAttached: async (id) => {
              await this.#cdp.attach(id);
            },
            canAcceptLeavePrompt: (id) => !this.#handoffTabs.has(id) && !this.#killSwitch,
            acceptLeavePrompt: async (id) => {
              await this.#acceptLeave(id);
            },
          }),
          untrusted: false,
        };
      }

      case 'tabs_adopt':
        return this.#adopt(args, context);

      case 'navigate':
        return this.#navigate(args, context);

      case 'screenshot':
        return this.#screenshot(args, context);

      case 'click':
      case 'hover':
      case 'drag':
        return this.#pointer(tool, args, context);

      case 'type':
        return this.#type(args, context);

      case 'key':
        return this.#key(args, context);

      case 'scroll':
        return this.#scroll(args, context);

      case 'read_page': {
        const tabId = await this.#openTab(args, context);
        await this.#gateOrigin(context, tabId, 'read_page');
        const response = await this.#content(tabId, 'read_page', args);
        const full = String(response['tree'] ?? '');
        const changes = this.#changesSinceLastRead(context, tabId, args, full, await this.#tab(tabId));
        return {
          result: {
            ...(changes === undefined ? {} : { diff: true }),
            tree:
              changes === ''
                ? '(nothing changed since the last read)'
                : wrapUntrustedContent(changes ?? full),
            truncated: response['truncated'] === true,
            refCount: asNumber(response['refCount']) ?? 0,
          },
          untrusted: true,
        };
      }

      case 'find': {
        const tabId = await this.#openTab(args, context);
        await this.#gateOrigin(context, tabId, 'find');
        const response = await this.#content(tabId, 'find', args);
        const rawMatches = Array.isArray(response['matches']) ? response['matches'] : [];
        const matches = rawMatches
          .map((entry) => asRecord(entry))
          .filter((entry): entry is Record<string, unknown> => entry !== undefined)
          .map((entry) => ({
            ref: String(entry['ref'] ?? ''),
            role: String(entry['role'] ?? ''),
            name: wrapUntrustedContent(String(entry['name'] ?? '')),
            score: asNumber(entry['score']) ?? 0,
          }));
        return { result: { matches }, untrusted: true };
      }

      case 'get_page_text': {
        const tabId = await this.#openTab(args, context);
        await this.#gateOrigin(context, tabId, 'get_page_text');
        const response = await this.#content(tabId, 'get_page_text', args);
        const result: Record<string, unknown> = {
          text: wrapUntrustedContent(String(response['text'] ?? '')),
        };
        const next = response['nextCursor'] ?? response['next'];
        if (next !== undefined) {
          result['next'] = String(next);
        }
        return { result, untrusted: true };
      }

      case 'form_input': {
        const tabId = await this.#openTab(args, context);
        await this.#gateOrigin(context, tabId, 'form_input');
        const journal = await this.#describe(tabId, asString(args['ref']));
        const response = await this.#content(tabId, 'form_input', args);
        return {
          result: { set: true, ...(response['redacted'] === true ? { redacted: true } : {}) },
          untrusted: false,
          journal,
        };
      }

      case 'eval_js':
        return this.#evalJs(args, context);

      case 'console': {
        const tabId = await this.#openTab(args, context);
        await this.#gateOrigin(context, tabId, 'console');
        const messages = this.#cdp.getConsole(tabId, {
          ...(asString(args['pattern']) === undefined
            ? {}
            : { pattern: asString(args['pattern']) }),
          ...(asNumber(args['limit']) === undefined ? {} : { limit: asNumber(args['limit']) }),
        });
        return { result: { messages: this.#wrapConsole(messages) }, untrusted: true };
      }

      case 'network': {
        const tabId = await this.#openTab(args, context);
        await this.#gateOrigin(context, tabId, 'network');
        const requests = await this.#cdp.getNetwork(tabId, {
          ...(asString(args['pattern']) === undefined
            ? {}
            : { pattern: asString(args['pattern']) }),
          ...(args['includeBody'] === true ? { includeBody: true } : {}),
          ...(asNumber(args['limit']) === undefined ? {} : { limit: asNumber(args['limit']) }),
        });
        return { result: { requests: this.#wrapNetwork(requests) }, untrusted: true };
      }

      case 'wait_for':
        return this.#waitFor(args, context);

      case 'handoff':
        return this.#handoff(args, context);

      case 'file_upload':
        return this.#fileUpload(args, context);

      case 'upload_image':
        return this.#uploadImage(args, context);

      case 'resize_window':
        return this.#resizeWindow(args, context);

      case 'gif_record':
        return this.#gifRecord(args, context);

      case 'dialog':
        return this.#dialog(args, context);

      case 'flow_step':
        return this.#flowStep(args, context);

      case 'batch':
        return this.#batch(args, context);

      case 'list_browsers':
      case 'select_browser':
      case 'switch_browser':
      case 'fetch_handle':
        throw invalidArgs(`${tool} is handled by the TabPilot daemon, not the extension`);

      default:
        throw invalidArgs(`unknown tool name: ${String(tool)}`);
    }
  }

  // -- navigation -----------------------------------------------------------

  async #navigate(
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    const url = asString(args['url']);
    const direction = asString(args['direction']);
    const wait = asString(args['wait']);
    const expectedOrigin = asString(args['expectedOrigin']);
    const timeoutMs = asNumber(args['timeoutMs']) ?? DEFAULT_NAVIGATION_TIMEOUT_MS;

    if (url === undefined && direction === undefined) {
      throw invalidArgs('navigate needs url or direction');
    }

    if (url !== undefined) {
      if (expectedOrigin !== undefined) {
        if (originOf(url) !== expectedOrigin) {
          throw invalidArgs('flow navigation must stay on the expected origin');
        }
        await this.#assertTabOrigin(tabId, expectedOrigin);
      }
      await this.#approvals.checkOriginAccess(context.sessionId, context.agentName, url, 'navigate');
      if (expectedOrigin !== undefined) await this.#assertTabOrigin(tabId, expectedOrigin);
    } else {
      await this.#gateOrigin(context, tabId, 'navigate', expectedOrigin);
    }

    await this.#waitForNavigation(
      tabId,
      async () => {
        const tabsApi = this.#tabs();
        if (url !== undefined) {
          if (tabsApi.update === undefined) {
            throw cdpError('chrome.tabs.update is unavailable');
          }
          await tabsApi.update(tabId, { url });
          return;
        }
        if (direction === 'back') {
          await tabsApi.goBack?.(tabId);
        } else if (direction === 'forward') {
          await tabsApi.goForward?.(tabId);
        } else if (direction === 'reload') {
          await tabsApi.reload?.(tabId);
        } else {
          throw invalidArgs(`unknown navigate direction: ${String(direction)}`);
        }
      },
      timeoutMs,
      url !== undefined &&
        (expectedOrigin !== undefined ||
          (args['ignoreInitialNewTabAbort'] === true && /^https?:\/\//i.test(url))),
    );

    if (wait === 'networkidle') {
      await this.#waitForNetworkIdle(tabId, timeoutMs);
    }

    const tab = await this.#tab(tabId);
    await this.#recordGif(tabId, { kind: 'navigate', url: tab.url ?? url ?? '' });
    return {
      result: { tabId, url: tab.url ?? '', title: tab.title ?? '' },
      untrusted: false,
    };
  }

  async #waitForNavigation(
    tabId: number,
    action: () => Promise<void>,
    timeoutMs: number,
    ignoreNewTabEvents = false,
  ): Promise<void> {
    const webNavigation = this.#chrome.webNavigation;
    const onCompleted = webNavigation?.onCompleted;
    if (webNavigation === undefined || onCompleted === undefined) {
      await action();
      await this.#sleep(Math.min(500, timeoutMs));
      return;
    }
    const navigation = webNavigation;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const complete = (error?: ToolError): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        onCompleted.removeListener?.(listener);
        navigation.onErrorOccurred?.removeListener?.(errorListener);
        if (error === undefined) {
          resolve();
        } else {
          reject(error);
        }
      };

      const listener = (details: WebNavigationDetails): void => {
        if (details.tabId === tabId && (details.frameId ?? 0) === 0) {
          if (isSupersededNewTabEvent(details, tabId, ignoreNewTabEvents)) return;
          complete();
        }
      };
      const errorListener = (details: WebNavigationDetails): void => {
        if (details.tabId === tabId && (details.frameId ?? 0) === 0) {
          if (isSupersededNewTabEvent(details, tabId, ignoreNewTabEvents)) return;
          complete(cdpError(`navigation failed — ${details.error ?? 'unknown network error'}`));
        }
      };

      const timer = setTimeout(() => {
        complete(cdpError(`navigation timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();

      onCompleted.addListener(listener);
      navigation.onErrorOccurred?.addListener(errorListener);

      void action().catch((cause: unknown) => {
        complete(toToolError(cause));
      });
    });
  }

  async #waitForNetworkIdle(tabId: number, timeoutMs: number): Promise<void> {
    const deadline = this.#now() + timeoutMs;
    for (;;) {
      const last = this.#cdp.lastNetworkActivityAt(tabId);
      if (last === 0 || this.#now() - last >= NETWORK_IDLE_QUIET_MS) {
        return;
      }
      if (this.#now() >= deadline) {
        throw cdpError(`network did not go idle within ${timeoutMs} ms`);
      }
      // Polling is sequential: the next sample depends on the previous wait.
      // oxlint-disable-next-line no-await-in-loop
      await this.#sleep(WAIT_POLL_MS);
    }
  }

  // -- screenshot -----------------------------------------------------------

  async #screenshot(
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    await this.#gateOrigin(context, tabId, 'screenshot');

    const metrics = asRecord(await this.#cdp.sendCommand(tabId, 'Page.getLayoutMetrics', {}));
    const viewport = asRecord(metrics?.['cssVisualViewport']);
    const content = asRecord(metrics?.['cssContentSize']);
    const pageX = asNumber(viewport?.['pageX']) ?? 0;
    const pageY = asNumber(viewport?.['pageY']) ?? 0;
    const viewWidth = asNumber(viewport?.['clientWidth']) ?? asNumber(content?.['width']) ?? 1280;
    const viewHeight = asNumber(viewport?.['clientHeight']) ?? asNumber(content?.['height']) ?? 720;

    let clip = { x: pageX, y: pageY, width: viewWidth, height: viewHeight };
    const region = asRecord(args['region']);
    if (region !== undefined) {
      const ref = asString(region['ref']);
      if (ref !== undefined) {
        const target = await this.#resolveRef(tabId, ref);
        clip = {
          x: pageX + target.x - target.width / 2,
          y: pageY + target.y - target.height / 2,
          width: Math.max(1, target.width),
          height: Math.max(1, target.height),
        };
      } else {
        clip = {
          x: asNumber(region['x']) ?? pageX,
          y: asNumber(region['y']) ?? pageY,
          width: Math.max(1, asNumber(region['width']) ?? viewWidth),
          height: Math.max(1, asNumber(region['height']) ?? viewHeight),
        };
      }
    }

    const scaled = computeScreenshotScale(clip.width, clip.height, MAX_SCREENSHOT_WIDTH);
    const deviceScaleFactor = await this.#devicePixelRatio(tabId);
    const captureScale = scaled.width / clip.width / deviceScaleFactor;

    const capture = asRecord(
      await this.#cdp.captureScreenshot(tabId, {
        format: 'jpeg',
        quality: 70,
        fromSurface: true,
        captureBeyondViewport: false,
        clip: {
          x: clip.x,
          y: clip.y,
          width: clip.width,
          height: clip.height,
          scale: captureScale,
        },
      }),
    );
    const data = asString(capture?.['data']);
    if (data === undefined) {
      throw cdpError('Page.captureScreenshot returned no image data');
    }

    const resized = await this.#resizeScreenshot(data, scaled.width, scaled.height);
    const scaleFactor = clip.width / resized.width;
    return {
      result: {
        handle: `shot_${this.#now().toString(36)}_${tabId}`,
        mimeType: 'image/jpeg',
        width: resized.width,
        height: resized.height,
        scale: scaleFactor,
        scaleFactor,
        byteLength: base64ByteLength(resized.data),
        dataBase64: resized.data,
      },
      untrusted: true,
    };
  }

  async #devicePixelRatio(tabId: number): Promise<number> {
    try {
      const response = asRecord(
        await this.#cdp.sendCommand(tabId, 'Runtime.evaluate', {
          expression: 'window.devicePixelRatio || 1',
          returnByValue: true,
        }),
      );
      const result = asRecord(response?.['result']);
      const value = asNumber(result?.['value']);
      return value !== undefined && value > 0 ? value : 1;
    } catch {
      return 1;
    }
  }

  async #resizeScreenshot(
    data: string,
    width: number,
    height: number,
  ): Promise<{ data: string; width: number; height: number }> {
    if (width <= MAX_SCREENSHOT_WIDTH) {
      return { data, width, height };
    }
    try {
      const response = asRecord(
        await this.#offscreenMessage({
          type: 'image_resize',
          dataBase64: data,
          maxWidth: MAX_SCREENSHOT_WIDTH,
        }),
      );
      const resized = asString(response?.['dataBase64']);
      const outWidth = asNumber(response?.['width']);
      const outHeight = asNumber(response?.['height']);
      if (
        response?.['ok'] === true &&
        resized !== undefined &&
        outWidth !== undefined &&
        outHeight !== undefined
      ) {
        return { data: resized, width: outWidth, height: outHeight };
      }
    } catch (cause) {
      this.#logger(`offscreen resize unavailable: ${messageOf(cause)}`);
    }
    return { data, width, height };
  }

  // -- pointer input --------------------------------------------------------

  async #pointer(
    tool: 'click' | 'hover' | 'drag',
    args: Record<string, unknown>,
    context: ToolContext,
    flowGuard?: FlowPointerGuard,
  ): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    let url: string;
    if (flowGuard?.originAlreadyApproved === true) {
      await this.#assertTabOrigin(tabId, flowGuard.expectedOrigin);
      url = (await this.#tab(tabId)).url ?? '';
    } else {
      url = await this.#gateOrigin(context, tabId, tool, flowGuard?.expectedOrigin);
    }

    if (tool === 'drag') {
      const from = await this.#targetFrom(tabId, {
        ref: asString(args['fromRef']),
        point: asRecord(args['from']),
      });
      const to = await this.#targetFrom(tabId, {
        ref: asString(args['toRef']),
        point: asRecord(args['to']),
      });
      await this.#moveOverlay(tabId, context.agentName, from);
      await this.#mouse(tabId, 'mouseMoved', from);
      await this.#mouse(tabId, 'mousePressed', from, { button: 'left' });
      const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
      await this.#mouse(tabId, 'mouseMoved', middle, { button: 'left', buttons: 1 });
      await this.#mouse(tabId, 'mouseMoved', to, { button: 'left', buttons: 1 });
      await this.#mouse(tabId, 'mouseReleased', to, { button: 'left' });
      await this.#pulseOverlay(tabId, to);
      await this.#recordGif(tabId, { kind: 'drag', x: to.x, y: to.y });
      return { result: { dragged: true }, untrusted: false };
    }

    let targetRef = asString(args['ref']);
    let target = await this.#targetFrom(tabId, {
      ref: targetRef,
      point: { x: args['x'], y: args['y'] },
    });

    if (flowGuard !== undefined) await this.#assertTabOrigin(tabId, flowGuard.expectedOrigin);

    if (tool === 'click' && target.isHighRisk) {
      await this.#approvals.requestHighRiskConfirmation({
        sessionId: context.sessionId,
        agentName: context.agentName,
        origin: originOf(url) ?? url,
        tool: 'click',
        description: `Click "${target.accessibleName ?? 'this element'}" on ${originOf(url) ?? url}?`,
        actionText: target.accessibleName ?? '',
        tabId,
      });
      if (flowGuard !== undefined) {
        await this.#assertTabOrigin(tabId, flowGuard.expectedOrigin);
        const fresh = await this.#content(tabId, 'find_exact', {
          role: flowGuard.role,
          name: flowGuard.name,
          ...flowGuard.place,
        });
        if (fresh['count'] !== 1 || !Array.isArray(fresh['matches'])) {
          throw invalidArgs('flow target changed during high-risk approval');
        }
        const match = asRecord(fresh['matches'][0]);
        const ref = asString(match?.['ref']);
        if (ref === undefined) throw invalidArgs('flow target changed during high-risk approval');
        target = await this.#targetFrom(tabId, { ref });
        targetRef = ref;
      }
    }
    if (tool === 'click' && targetRef !== undefined) {
      const approvedName = target.accessibleName;
      target = await this.#settleTarget(tabId, targetRef, target);
      if (target.isHighRisk && target.accessibleName !== approvedName) {
        throw invalidArgs('the element changed before the click — read the page again');
      }
      if (target.coveredBy !== undefined && flowGuard !== undefined) {
        throw invalidArgs(`flow target is covered by ${target.coveredBy}`);
      }
    }

    await this.#moveOverlay(tabId, context.agentName, target);

    if (tool === 'hover') {
      await this.#mouse(tabId, 'mouseMoved', target);
      await this.#recordGif(tabId, {
        kind: 'hover',
        x: target.x,
        y: target.y,
        name: target.accessibleName,
      });
      return { result: { hovered: true }, untrusted: false };
    }

    const button = (asString(args['button']) ?? 'left') as 'left' | 'right' | 'middle';
    const clickCount = asNumber(args['clickCount']) ?? 1;
    // Before the click: it may navigate away.
    const journal = await this.#describe(tabId, asString(args['ref']));
    if (flowGuard !== undefined) await this.#assertTabOrigin(tabId, flowGuard.expectedOrigin);
    await this.#mouse(tabId, 'mouseMoved', target);
    await this.#mouse(tabId, 'mousePressed', target, { button, clickCount });
    await this.#mouse(tabId, 'mouseReleased', target, { button, clickCount });
    await this.#pulseOverlay(tabId, target);
    await this.#recordGif(tabId, {
      kind: 'click',
      x: target.x,
      y: target.y,
      name: target.accessibleName,
    });
    return {
      result: {
        clicked: true,
        ...(target.coveredBy === undefined
          ? {}
          : {
              warning: `Another element was on top and probably got the click: ${wrapUntrustedContent(target.coveredBy)}`,
            }),
      },
      untrusted: target.coveredBy !== undefined,
      journal,
    };
  }

  async #targetFrom(
    tabId: number,
    input: { ref?: string; point?: Record<string, unknown> },
  ): Promise<ResolvedTarget> {
    if (input.ref !== undefined) {
      return this.#resolveRef(tabId, input.ref);
    }
    const x = asNumber(input.point?.['x']);
    const y = asNumber(input.point?.['y']);
    if (x === undefined || y === undefined) {
      throw invalidArgs('a ref or both x and y are required');
    }
    return { x, y, width: 0, height: 0, isHighRisk: false };
  }

  /** Best effort: a missing description must never stop the action. */
  async #describe(tabId: number | undefined, ref: string | undefined): Promise<JournalMeta> {
    const meta: JournalMeta = {};
    if (tabId === undefined) return meta;
    try {
      const url = (await this.#tab(tabId)).url;
      if (url !== undefined) meta.url = url;
      if (ref !== undefined) {
        const parsed = JournalTargetSchema.safeParse(
          await this.#content(tabId, 'describe_target', { ref }),
        );
        if (parsed.success) meta.target = parsed.data;
      }
    } catch {
      // Journal only.
    }
    return meta;
  }

  async #resolveRef(tabId: number, ref: string): Promise<ResolvedTarget> {
    const response = await this.#content(tabId, 'resolve_ref', { ref });
    const x = asNumber(response['x']);
    const y = asNumber(response['y']);
    if (x === undefined || y === undefined) {
      throw invalidArgs(`ref ${ref} did not resolve to a point`);
    }
    return {
      x,
      y,
      width: asNumber(response['width']) ?? 0,
      height: asNumber(response['height']) ?? 0,
      ...(asString(response['role']) === undefined
        ? {}
        : { role: asString(response['role']) }),
      ...(asString(response['accessibleName']) === undefined
        ? {}
        : { accessibleName: asString(response['accessibleName']) }),
      isHighRisk: response['isHighRisk'] === true,
      ...(asString(response['coveredBy']) === undefined
        ? {}
        : { coveredBy: asString(response['coveredBy']) }),
    };
  }

  /**
   * Pages shift while they load. Clicking where the element was a moment ago can
   * hit something else, so wait until two looks agree.
   */
  async #settleTarget(tabId: number, ref: string, first: ResolvedTarget): Promise<ResolvedTarget> {
    let last = first;
    for (let look = 0; look < CLICK_SETTLE_LOOKS; look += 1) {
      await this.#sleep(CLICK_SETTLE_MS);
      const next = await this.#resolveRef(tabId, ref);
      const still = Math.abs(next.x - last.x) < 1 && Math.abs(next.y - last.y) < 1;
      last = next;
      if (still && next.coveredBy === undefined) break;
    }
    return last;
  }

  async #mouse(
    tabId: number,
    type: string,
    point: Point,
    options: {
      button?: 'left' | 'right' | 'middle';
      buttons?: number;
      clickCount?: number;
    } = {},
  ): Promise<void> {
    const button = options.button ?? (type === 'mouseMoved' ? 'none' : 'left');
    const params: Record<string, unknown> = {
      type,
      x: point.x,
      y: point.y,
      button,
      buttons: options.buttons ?? (type === 'mousePressed' ? mouseButtonMask(button === 'none' ? 'left' : button) : 0),
      clickCount: options.clickCount ?? 1,
    };
    await this.#cdp.sendCommand(tabId, 'Input.dispatchMouseEvent', params);
  }

  async #moveOverlay(tabId: number, agentName: string, point: Point): Promise<void> {
    await this.#overlay(tabId, 'overlay_show', { agentName, color: 'blue' });
    await this.#overlay(tabId, 'overlay_move', { x: point.x, y: point.y });
  }

  async #pulseOverlay(tabId: number, point: Point): Promise<void> {
    await this.#overlay(tabId, 'overlay_click', { x: point.x, y: point.y });
  }

  async #overlay(tabId: number, type: string, args: Record<string, unknown>): Promise<void> {
    try {
      await this.#content(tabId, type, args);
    } catch {
      // The visible indicator is best effort; the real action already happened.
    }
  }

  // -- typing ---------------------------------------------------------------

  async #type(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    await this.#gateOrigin(context, tabId, 'type');

    const ref = asString(args['ref']);
    const text = String(args['text'] ?? '');
    const journal = await this.#describe(tabId, ref);
    const prepared = await this.#content(tabId, 'prepare_type', ref === undefined ? {} : { ref });
    const marker = asString(prepared['marker']);

    try {
      if (ref !== undefined) {
        if (prepared['editable'] !== true || marker === undefined) {
          this.#throwTypeTargetError(ref, asString(prepared['reason']));
        }
        const focused = await this.#ensureTypeFocus(tabId, marker, prepared);
        if (!focused) {
          throw new ToolError(
            TabPilotErrorCode.INVALID_ARGS,
            'could not focus the text field, so typing would be dropped',
            'Click the composer so the caret is inside it, or pass a ref on the contenteditable itself, then retry',
          );
        }
        // An open dialog can pull focus back a moment later, and the text would
        // then land in its field instead. Type nothing unless focus stays.
        if (!(await this.#focusHolds(tabId, marker))) {
          throw new ToolError(
            TabPilotErrorCode.INVALID_ARGS,
            'another element keeps taking focus from this field (for example an open dialog), so nothing was typed',
            'Call find again and use the field inside the open dialog, then retry',
          );
        }
      }

      const canVerify = marker !== undefined && prepared['editable'] === true;
      const before = asString(prepared['text']) ?? '';
      let method: 'insertText' | 'keyEvents' | 'execCommand' = 'insertText';
      await this.#cdp.sendCommand(tabId, 'Input.insertText', { text });

      let verified = false;
      let changed = false;
      let focusLost = false;
      if (canVerify) {
        // Type again only into an untouched field that still has focus. If
        // focus moved, the text most likely went into whatever took it, and
        // typing again would put it there twice.
        let state = await this.#typedText(tabId, marker, before, text);
        let after = state.text;
        verified = textLanded(before, after, text);
        focusLost = !verified && after === before && !state.focused;
        if (!verified && after === before && !focusLost) {
          const refocused = await this.#content(tabId, 'focus_type_target', { marker });
          if (refocused['focused'] === true) {
            method = 'keyEvents';
            await this.#typeCharacters(tabId, text);
            state = await this.#typedText(tabId, marker, before, text);
            after = state.text;
            verified = textLanded(before, after, text);
            focusLost = !verified && after === before && !state.focused;
          } else {
            focusLost = true;
          }
        }
        changed = after !== before;
        if (!verified && !changed && !focusLost) {
          const refocused = await this.#content(tabId, 'focus_type_target', { marker });
          if (refocused['focused'] === true) {
            method = 'execCommand';
            const execed = await this.#content(tabId, 'exec_type', { marker, text });
            after = asString(execed['text']) ?? '';
            changed = after !== before;
            verified = textLanded(before, after, text);
          } else {
            focusLost = true;
          }
        }
      }

      if (args['submit'] === true) {
        await this.#pressKey(tabId, 'Enter');
      }

      const password = prepared['password'] === true;
      await this.#recordGif(tabId, {
        kind: 'type',
        x: asNumber(prepared['x']) ?? 0,
        y: asNumber(prepared['y']) ?? 0,
        password,
        ...(password ? {} : { text }),
      });

      const result: Record<string, unknown> = {
        typed: true,
        verified: canVerify ? verified : false,
        method,
      };
      if (result['verified'] !== true) {
        result['warning'] = focusLost
          ? 'Focus moved to another element while typing, so the text may be in a different field. Read the page before typing again, or it may appear twice.'
          : changed
          ? 'The field changed but does not match the typed text. Read it before typing again, or the text may appear twice.'
          : canVerify
          ? 'The field does not contain the typed text. Focus the composer and retry.'
          : 'No editable element is focused, so the typed text could not be verified.';
      }
      return { result, untrusted: false, journal };
    } finally {
      if (marker !== undefined) {
        try {
          await this.#content(tabId, 'clear_type_target', { marker });
        } catch {
          // The marker only exists so this call can find the editor again.
        }
      }
    }
  }

  #throwTypeTargetError(ref: string, reason: string | undefined): never {
    if (reason === 'missing') {
      throw new ToolError(
        TabPilotErrorCode.NOT_FOUND,
        `ref not found: ${ref}`,
        'Call read_page or find again — the ref may be stale',
      );
    }
    throw new ToolError(
      TabPilotErrorCode.NOT_FOUND,
      `ref ${ref} has no editable field`,
      'Pass a ref on the input, textarea, or contenteditable, or on a wrapper that contains one',
    );
  }

  /**
   * `element.focus()`, then a real click at the centre when that did not stick.
   * The whole sequence is tried twice before giving up.
   */
  async #ensureTypeFocus(
    tabId: number,
    marker: string,
    initial: Record<string, unknown>,
  ): Promise<boolean> {
    if (await this.#focusTypeAttempt(tabId, marker, initial)) {
      return true;
    }
    const again = await this.#content(tabId, 'focus_type_target', { marker });
    return this.#focusTypeAttempt(tabId, marker, again);
  }

  async #focusTypeAttempt(
    tabId: number,
    marker: string,
    state: Record<string, unknown>,
  ): Promise<boolean> {
    if (state['focused'] === true) {
      return true;
    }
    const point = typePoint(state);
    await this.#mouse(tabId, 'mouseMoved', point);
    await this.#mouse(tabId, 'mousePressed', point);
    await this.#mouse(tabId, 'mouseReleased', point);
    const afterClick = await this.#content(tabId, 'focus_type_target', { marker });
    return afterClick['focused'] === true;
  }

  /** The field's text and focus once `text` shows up, or after a short wait. */
  async #typedText(
    tabId: number,
    marker: string,
    before: string,
    text: string,
  ): Promise<{ text: string; focused: boolean }> {
    let state = await this.#readTypeState(tabId, marker);
    for (let i = 0; i < 6 && !textLanded(before, state.text, text); i += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, 50));
      // oxlint-disable-next-line no-await-in-loop
      state = await this.#readTypeState(tabId, marker);
    }
    return state;
  }

  async #readTypeState(tabId: number, marker: string): Promise<{ text: string; focused: boolean }> {
    const response = await this.#content(tabId, 'read_type_target', { marker });
    return { text: asString(response['text']) ?? '', focused: response['focused'] === true };
  }

  /**
   * Whether the field still has focus a moment after it got it. Pages with a
   * focus trap move it back on the next tick. Refocus once before giving up.
   */
  async #focusHolds(tabId: number, marker: string): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await new Promise((resolve) => setTimeout(resolve, TYPE_FOCUS_SETTLE_MS));
      // oxlint-disable-next-line no-await-in-loop
      if ((await this.#readTypeState(tabId, marker)).focused) return true;
      // oxlint-disable-next-line no-await-in-loop
      await this.#content(tabId, 'focus_type_target', { marker });
    }
    return false;
  }

  async #typeCharacters(tabId: number, text: string): Promise<void> {
    for (const char of text) {
      const stroke = keyStrokeFor(char);
      const base: Record<string, unknown> = {
        key: stroke.key,
        code: stroke.code,
        windowsVirtualKeyCode: stroke.keyCode,
        nativeVirtualKeyCode: stroke.keyCode,
        modifiers: 0,
      };
      await this.#cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', {
        // A keyDown with text types the character by itself, and `char` would type it again.
        type: 'rawKeyDown',
        ...base,
      });
      await this.#cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'char',
        ...base,
        text: stroke.text,
        unmodifiedText: stroke.text,
      });
      await this.#cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        ...base,
      });
    }
  }

  async #key(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    await this.#gateOrigin(context, tabId, 'key');
    const chord = asString(args['key']);
    if (chord === undefined) {
      throw invalidArgs('key is required');
    }
    await this.#pressKey(tabId, chord);
    await this.#recordGif(tabId, { kind: 'key', key: chord });
    return { result: { pressed: true }, untrusted: false };
  }

  async #pressKey(tabId: number, chord: string): Promise<void> {
    const stroke = parseKeyChord(chord);
    const base: Record<string, unknown> = {
      key: stroke.key,
      code: stroke.code,
      windowsVirtualKeyCode: stroke.keyCode,
      nativeVirtualKeyCode: stroke.keyCode,
      modifiers: stroke.modifiers,
    };
    const down: Record<string, unknown> = { type: 'keyDown', ...base };
    if (stroke.text !== undefined) {
      down['text'] = stroke.text;
      down['unmodifiedText'] = stroke.text;
    }
    const command = this.#isMac ? macEditingCommand(stroke) : undefined;
    if (command !== undefined) {
      down['commands'] = [command];
    }
    await this.#cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', down);
    await this.#cdp.sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  // -- scrolling ------------------------------------------------------------

  async #scroll(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    await this.#gateOrigin(context, tabId, 'scroll');

    const ref = asString(args['ref']);
    let point: Point;
    if (ref !== undefined) {
      const target = await this.#resolveRef(tabId, ref);
      point = { x: target.x, y: target.y };
    } else {
      const x = asNumber(args['x']);
      const y = asNumber(args['y']);
      // A wheel at (0, 0) usually lands on a fixed header or sidebar that does
      // not scroll, so default to the centre of the viewport.
      point =
        x === undefined && y === undefined
          ? await this.#viewportCentre(tabId)
          : { x: x ?? 0, y: y ?? 0 };
    }

    const amount = asNumber(args['amount']) ?? 500;
    const direction = asString(args['direction']) ?? 'down';
    const deltaX = direction === 'left' ? -amount : direction === 'right' ? amount : 0;
    const deltaY = direction === 'up' ? -amount : direction === 'down' ? amount : 0;
    const horizontal = deltaX !== 0;

    const before = await this.#readScrollPosition(tabId, point, horizontal);

    // The wheel is best-effort: some Chrome builds fail `mouseWheel` with
    // "Detached while handling command." even though clicks on the same tab
    // work. Race it against a short timer, log any failure, and let the
    // measure-then-scrollBy path below report what actually moved.
    let wheelFailed = false;
    let wheelCause: unknown = null;
    const wheel = this.#cdp.sendCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: point.x,
      y: point.y,
      deltaX,
      deltaY,
      button: 'none',
      buttons: 0,
    });
    wheel.catch(() => undefined); // A late rejection must not surface as unhandled.
    let wheelTimer: ReturnType<typeof setTimeout> | undefined;
    const wheelTimedOut = new Promise<never>((_resolve, reject) => {
      wheelTimer = setTimeout(() => {
        reject(
          new CdpError(
            `Input.dispatchMouseEvent failed — timed out after ${SCROLL_WHEEL_TIMEOUT_MS} ms`,
          ),
        );
      }, SCROLL_WHEEL_TIMEOUT_MS);
    });
    try {
      await Promise.race([wheel, wheelTimedOut]);
    } catch (cause) {
      wheelFailed = true;
      wheelCause = cause;
      this.#logger(`scroll wheel failed on tab ${tabId}: ${messageOf(cause)}`);
    } finally {
      if (wheelTimer !== undefined) {
        clearTimeout(wheelTimer);
      }
    }
    await this.#recordGif(tabId, {
      kind: 'scroll',
      direction,
      x: point.x,
      y: point.y,
    });

    // With no position read and no wheel answer there is nothing to measure
    // against, so surface the wheel's own error as before.
    if (before === null && wheelFailed) {
      throw wheelCause;
    }

    // Until the position can be read, assume the wheel landed; the checks
    // below replace that assumption with the measured movement.
    let moved = { x: deltaX, y: deltaY };
    if (before !== null) {
      let after = await this.#awaitScrollMove(tabId, point, horizontal, before);
      if (after.x === before.x && after.y === before.y) {
        // The wheel point missed the scroll container (or the page ate the
        // wheel). Scroll the resolved target directly, then measure again.
        await this.#scrollByFallback(tabId, point, horizontal, deltaX, deltaY);
        after = await this.#awaitScrollMove(tabId, point, horizontal, before);
      }
      moved = { x: after.x - before.x, y: after.y - before.y };
    }

    if (moved.x === 0 && moved.y === 0) {
      return {
        result: { scrolled: false, moved, warning: SCROLL_NO_MOVE_WARNING },
        untrusted: false,
      };
    }
    return { result: { scrolled: true, moved }, untrusted: false };
  }

  /**
   * The scroll position of the element a wheel at `point` would scroll, or
   * null when the page does not answer (for example while it navigates).
   */
  async #readScrollPosition(
    tabId: number,
    point: Point,
    horizontal: boolean,
  ): Promise<Point | null> {
    try {
      const response = asRecord(
        await this.#cdp.sendCommand(tabId, 'Runtime.evaluate', {
          expression: scrollReadExpression(point, horizontal),
          returnByValue: true,
        }),
      );
      if (asRecord(response?.['exceptionDetails']) !== undefined) return null;
      const value = asRecord(asRecord(response?.['result'])?.['value']);
      const x = asNumber(value?.['x']);
      const y = asNumber(value?.['y']);
      return x === undefined || y === undefined ? null : { x, y };
    } catch {
      return null;
    }
  }

  /** Polls briefly for the scroll position to leave `before`; returns the last read. */
  async #awaitScrollMove(
    tabId: number,
    point: Point,
    horizontal: boolean,
    before: Point,
  ): Promise<Point> {
    let current = before;
    for (let look = 0; look <= SCROLL_POLL_LOOKS; look += 1) {
      if (look > 0) {
        // oxlint-disable-next-line no-await-in-loop
        await this.#sleep(SCROLL_POLL_MS);
      }
      // oxlint-disable-next-line no-await-in-loop
      const next = await this.#readScrollPosition(tabId, point, horizontal);
      if (next === null) break;
      current = next;
      if (next.x !== before.x || next.y !== before.y) break;
    }
    return current;
  }

  /** Scrolls the resolved target directly; a failure just leaves the position unchanged. */
  async #scrollByFallback(
    tabId: number,
    point: Point,
    horizontal: boolean,
    deltaX: number,
    deltaY: number,
  ): Promise<void> {
    try {
      const response = asRecord(
        await this.#cdp.sendCommand(tabId, 'Runtime.evaluate', {
          expression: scrollByExpression(point, horizontal, deltaX, deltaY),
          returnByValue: true,
        }),
      );
      if (asRecord(response?.['exceptionDetails']) !== undefined) {
        this.#logger(`scrollBy fallback failed on tab ${tabId}`);
      }
    } catch (cause) {
      this.#logger(`scrollBy fallback failed on tab ${tabId}: ${messageOf(cause)}`);
    }
  }

  // -- eval_js --------------------------------------------------------------

  async #evalJs(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    const url = await this.#gateOrigin(context, tabId, 'eval_js');
    const expression = asString(args['expression']);
    if (expression === undefined) {
      throw invalidArgs('expression is required');
    }

    if (!(await this.#approvals.isEvalJsAllowed(url))) {
      throw new ToolError(
        TabPilotErrorCode.SITE_NOT_APPROVED,
        'eval_js is turned off for this site — enable it in the side panel and retry',
        'Enable eval_js for this site in the side panel',
        { origin: originOf(url) ?? url },
      );
    }

    const safety = checkEvalJsSafety(expression, isUrlBlocked(url).blocked);
    if (!safety.allowed) {
      throw invalidArgs(safety.reason ?? 'this expression is not allowed', {
        reason: safety.reason,
      });
    }

    const response = asRecord(
      await this.#cdp.sendCommand(tabId, 'Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: false,
      }),
    );
    const exception = asRecord(response?.['exceptionDetails']);
    if (exception !== undefined) {
      const text = asString(exception['text']) ?? 'evaluation failed';
      const detail = asRecord(exception['exception']);
      const description = detail === undefined ? undefined : asString(detail['description']);
      throw invalidArgs(description === undefined ? text : `${text}: ${description}`);
    }

    const result = asRecord(response?.['result']);
    const value = result?.['value'];
    if (typeof value === 'string') {
      return { result: { value: wrapUntrustedContent(value) }, untrusted: true };
    }
    return { result: { value }, untrusted: false };
  }

  // -- wait_for -------------------------------------------------------------

  /** Runs before every tool, and before each step of a batch. */
  async #enforcePolicy(
    tool: ToolName,
    args: Record<string, unknown>,
    context: ToolContext,
    resolvedTabId: number | undefined,
  ): Promise<void> {
    await this.#approvals.init();
    // Agents usually leave out the tab id; the call then acts on the session's
    // current tab, so the rules must be checked against that tab too.
    let tabId = asNumber(args['tabId']) ?? resolvedTabId;
    if (tabId !== undefined && this.#handoffTabs.has(tabId)) {
      throw new ToolError(
        TabPilotErrorCode.HANDOFF_ACTIVE,
        'the user is working in this tab — wait for the handoff to finish',
        'Wait for the handoff call to return',
      );
    }
    if (tool === 'batch') return; // Its steps are checked one by one.
    const policy: Policy = {
      ...context.policy,
      ...(this.#approvals.readOnly ? { readOnly: true } : {}),
    };
    if (policy.readOnly !== true && (policy.rules ?? []).length === 0) return;
    if (tabId === undefined && tool !== 'tabs_create' && tool !== 'tabs_context') {
      const { tabs } = await this.#tabGroups.tabsContext(context.sessionId);
      tabId = (tabs.find((tab) => tab.active) ?? tabs[0])?.tabId;
    }

    const refuse = (reason: string): never => {
      throw new ToolError(
        TabPilotErrorCode.POLICY_DENIED,
        reason,
        'Tell the user what was refused; only they should change this setting',
      );
    };
    const goingTo =
      tool === 'navigate' || tool === 'tabs_create' ? asString(args['url']) : undefined;
    if (goingTo !== undefined) {
      const { deny } = evaluatePolicy(policy, { tool, args, url: goingTo });
      if (deny !== undefined) refuse(deny);
    }
    const url = tabId === undefined ? undefined : (await this.#tab(tabId)).url;
    const ref = asString(args['ref']);
    const named =
      tool === 'click' && tabId !== undefined && ref !== undefined
        ? (await this.#describe(tabId, ref)).target?.name
        : undefined;
    const decision = evaluatePolicy(policy, {
      tool,
      args,
      ...(url === undefined ? {} : { url }),
      ...(named === undefined || named === '' ? {} : { targetName: named }),
    });
    // Leaving or closing a blocked page is always fine.
    const leaving = tool === 'tabs_close' || goingTo !== undefined;
    if (leaving) return; // The destination was checked above.
    if (decision.deny !== undefined) refuse(decision.deny);
    if (tabId === undefined || url === undefined) return;
    for (const account of decision.accounts) {
      // oxlint-disable-next-line no-await-in-loop
      const seen = await this.#content(tabId, 'has_text', { text: account });
      if (seen['found'] !== true)
        refuse(`"${account}" is not on this page, so it may be the wrong account`);
    }
    if (decision.ask !== undefined) {
      await this.#approvals.requestRuleConfirmation({
        sessionId: context.sessionId,
        agentName: context.agentName,
        origin: originOf(url) ?? url,
        tool,
        description: `${context.agentName}: ${decision.ask}. Your rule asks every time.`,
        tabId,
      });
      if (originOf((await this.#tab(tabId)).url ?? '') !== originOf(url))
        refuse('the page changed while waiting for your answer');
    }
  }

  async #handoff(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    const url = await this.#gateOrigin(context, tabId, 'handoff');
    const condition = { text: asString(args['text']), url: asString(args['url']) };
    let approvalId: string | undefined;
    let waiting = true;
    let resumedBy: 'user' | 'condition' = 'user';
    this.#handoffTabs.add(tabId);
    const watch = async (): Promise<void> => {
      if (condition.text === undefined && condition.url === undefined) return;
      while (waiting) {
        await this.#sleep(HANDOFF_POLL_MS);
        if (!waiting || approvalId === undefined) continue;
        try {
          const now = (await this.#tab(tabId)).url ?? '';
          const textSeen =
            condition.text === undefined ||
            (await this.#content(tabId, 'has_text', { text: condition.text }))['found'] === true;
          const urlSeen = condition.url === undefined || matchesUrl(condition.url, now);
          if (textSeen && urlSeen && waiting) {
            resumedBy = 'condition';
            await this.#approvals.resolveApproval(approvalId, 'allow_once');
            return;
          }
        } catch {
          // The page is loading while the user works in it.
        }
      }
    };
    try {
      const done = this.#approvals.requestHandoff(
        {
          sessionId: context.sessionId,
          agentName: context.agentName,
          origin: originOf(url) ?? url,
          tool: 'handoff',
          description: `${context.agentName} needs you: ${String(args['reason'])}`,
          tabId,
        },
        asNumber(args['timeoutMs']) ?? HANDOFF_DEFAULT_TIMEOUT_MS,
        (id) => {
          approvalId = id;
        },
      );
      void watch();
      await done;
    } finally {
      waiting = false;
      this.#handoffTabs.delete(tabId);
    }
    return {
      result: { resumedBy, url: (await this.#tab(tabId)).url ?? '' },
      untrusted: false,
    };
  }

  async #waitFor(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    const expectedOrigin = asString(args['expectedOrigin']);
    await this.#gateOrigin(context, tabId, 'wait_for', expectedOrigin);

    const timeoutMs = asNumber(args['timeoutMs']) ?? DEFAULT_WAIT_TIMEOUT_MS;
    const deadline = this.#now() + timeoutMs;
    const text = asString(args['text']);
    const selector = asString(args['selector']);
    const ref = asString(args['ref']);
    const urlPattern = asString(args['url']);
    const networkIdle = args['networkIdle'] === true;

    if (
      text === undefined &&
      selector === undefined &&
      ref === undefined &&
      urlPattern === undefined &&
      !networkIdle
    ) {
      throw invalidArgs('wait_for needs text, selector, ref, url or networkIdle');
    }

    for (;;) {
      if (expectedOrigin !== undefined) {
        // Fail closed if a redirect happens during the wait; do not keep reading
        // a page from an origin that was never approved for this flow step.
        // oxlint-disable-next-line no-await-in-loop
        await this.#assertTabOrigin(tabId, expectedOrigin);
      }
      // oxlint-disable-next-line no-await-in-loop -- poll until the condition matches
      const matched = await this.#waitCondition(tabId, {
        text,
        selector,
        ref,
        urlPattern,
        networkIdle,
      });
      if (matched) {
        // oxlint-disable-next-line no-await-in-loop
        const tab = await this.#tab(tabId);
        if (expectedOrigin !== undefined && originOf(tab.url ?? '') !== expectedOrigin) {
          throw invalidArgs('tab is no longer at the expected flow origin');
        }
        return {
          result: { matched: true, url: tab.url ?? '' },
          untrusted: false,
        };
      }
      if (this.#now() >= deadline) {
        throw cdpError(`wait_for timed out after ${timeoutMs} ms`);
      }
      // oxlint-disable-next-line no-await-in-loop
      await this.#sleep(WAIT_POLL_MS);
    }
  }

  async #waitCondition(
    tabId: number,
    condition: {
      text?: string;
      selector?: string;
      ref?: string;
      urlPattern?: string;
      networkIdle: boolean;
    },
  ): Promise<boolean> {
    if (condition.text !== undefined) {
      const response = await this.#content(tabId, 'read_page', {
        interactiveOnly: false,
        maxChars: 200_000,
      });
      if (String(response['tree'] ?? '').includes(condition.text)) {
        return true;
      }
    }

    if (condition.selector !== undefined) {
      const response = asRecord(
        await this.#cdp.sendCommand(tabId, 'Runtime.evaluate', {
          expression: `document.querySelector(${JSON.stringify(condition.selector)}) !== null`,
          returnByValue: true,
        }),
      );
      if (asRecord(response?.['result'])?.['value'] === true) {
        return true;
      }
    }

    if (condition.ref !== undefined) {
      try {
        await this.#resolveRef(tabId, condition.ref);
        return true;
      } catch {
        // The ref is not on the page yet.
      }
    }

    if (condition.urlPattern !== undefined) {
      const tab = await this.#tab(tabId);
      if (matchesUrl(condition.urlPattern, tab.url ?? '')) {
        return true;
      }
    }

    if (condition.networkIdle) {
      const last = this.#cdp.lastNetworkActivityAt(tabId);
      if (last === 0 || this.#now() - last >= NETWORK_IDLE_QUIET_MS) {
        return true;
      }
    }

    return false;
  }

  // -- file_upload / upload_image ------------------------------------------

  async #fileUpload(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    await this.#gateOrigin(context, tabId, 'file_upload');

    const ref = asString(args['ref']);
    const selector = asString(args['selector']);
    if (ref === undefined && selector === undefined) {
      throw invalidArgs('ref or selector is required');
    }
    const paths = Array.isArray(args['paths'])
      ? args['paths'].filter((path): path is string => typeof path === 'string')
      : [];
    if (paths.length === 0) {
      throw invalidArgs('paths is required');
    }

    const resolved = await this.#content(tabId, 'resolve_file_input', {
      ...(ref === undefined ? {} : { ref }),
      ...(selector === undefined ? {} : { selector }),
    });

    if (resolved['found'] === true) {
      const marker = asString(resolved['marker']);
      const via = asString(resolved['via']);
      try {
        if (marker === undefined || !isFileInputVia(via)) {
          throw invalidArgs('file input resolution failed');
        }
        const node = await this.#fileInputNode(tabId, marker);
        await this.#cdp.sendCommand(tabId, 'DOM.setFileInputFiles', { files: paths, ...node });
        return { result: { uploaded: true, via }, untrusted: false };
      } finally {
        await this.#clearFileInputMarker(tabId, marker);
      }
    }

    if (selector !== undefined) {
      throw invalidArgs(`selector ${selector} did not match a file input`);
    }
    if (ref === undefined) {
      throw invalidArgs('ref or selector is required');
    }

    await this.#uploadViaFileChooser(tabId, ref, paths);
    return { result: { uploaded: true, via: 'file-chooser' }, untrusted: false };
  }

  async #fileInputNode(
    tabId: number,
    marker: string,
  ): Promise<{ backendNodeId: number } | { nodeId: number }> {
    const evaluated = asRecord(
      await this.#cdp.sendCommand(tabId, 'Runtime.evaluate', {
        expression: fileInputLookupExpression(marker),
        returnByValue: false,
      }),
    );
    const objectId = asString(asRecord(evaluated?.['result'])?.['objectId']);
    if (objectId === undefined) {
      throw invalidArgs('file input could not be resolved to a DOM node');
    }

    try {
      const described = asRecord(
        await this.#cdp.sendCommand(tabId, 'DOM.describeNode', { objectId, pierce: true }),
      );
      const backendNodeId = asNumber(asRecord(described?.['node'])?.['backendNodeId']);
      if (backendNodeId !== undefined) {
        return { backendNodeId };
      }

      const requested = asRecord(
        await this.#cdp.sendCommand(tabId, 'DOM.requestNode', { objectId }),
      );
      const nodeId = asNumber(requested?.['nodeId']);
      if (nodeId === undefined) {
        throw invalidArgs('file input could not be resolved to a DOM node');
      }
      return { nodeId };
    } finally {
      try {
        await this.#cdp.sendCommand(tabId, 'Runtime.releaseObject', { objectId });
      } catch (cause) {
        this.#logger(`Runtime.releaseObject failed: ${messageOf(cause)}`);
      }
    }
  }

  /**
   * No file input was associated with the ref. Intercept the native chooser,
   * click the ref, and set files on the backend node Chrome reports. Intercept
   * is always turned back off.
   */
  async #uploadViaFileChooser(tabId: number, ref: string, paths: string[]): Promise<void> {
    let intercepting = false;
    try {
      await this.#cdp.sendCommand(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
      intercepting = true;
      const wait = await this.#cdp.waitForEvent(
        tabId,
        'Page.fileChooserOpened',
        this.#fileChooserTimeoutMs,
      );
      try {
        const target = await this.#resolveRef(tabId, ref);
        await this.#mouse(tabId, 'mouseMoved', target);
        await this.#mouse(tabId, 'mousePressed', target);
        await this.#mouse(tabId, 'mouseReleased', target);
        const params = await wait.promise;
        const backendNodeId = asNumber(params['backendNodeId']);
        if (backendNodeId === undefined) {
          throw invalidArgs(`ref ${ref} opened a file chooser without a file input`);
        }
        await this.#cdp.sendCommand(tabId, 'DOM.setFileInputFiles', {
          files: paths,
          backendNodeId,
        });
      } catch (cause) {
        wait.cancel();
        if (isFileChooserTimeout(cause)) {
          throw invalidArgs(
            `no file input found for ref ${ref} and no file chooser opened`,
          );
        }
        throw cause;
      }
    } finally {
      if (intercepting) {
        try {
          await this.#cdp.sendCommand(tabId, 'Page.setInterceptFileChooserDialog', {
            enabled: false,
          });
        } catch (cause) {
          this.#logger(
            `Page.setInterceptFileChooserDialog disable failed: ${messageOf(cause)}`,
          );
        }
      }
    }
  }

  async #clearFileInputMarker(tabId: number, marker: string | undefined): Promise<void> {
    if (marker === undefined) {
      return;
    }
    try {
      await this.#content(tabId, 'clear_file_input', { marker });
    } catch (cause) {
      this.#logger(`clearing file input marker failed: ${messageOf(cause)}`);
    }
  }

  async #uploadImage(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    await this.#gateOrigin(context, tabId, 'upload_image');

    const path = asString(args['path']);
    if (path === undefined) {
      throw invalidArgs(
        'upload_image needs a local path; image handles are resolved by the daemon',
      );
    }

    const ref = asString(args['ref']);
    let point: Point;
    if (ref !== undefined) {
      const target = await this.#resolveRef(tabId, ref);
      point = { x: target.x, y: target.y };
    } else {
      const x = asNumber(args['x']);
      const y = asNumber(args['y']);
      point =
        x !== undefined && y !== undefined
          ? { x, y }
          : await this.#viewportCentre(tabId);
    }

    const data = {
      items: [],
      files: [path],
      dragOperationsMask: 1,
    };
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      // Order matters: the page sees enter, then over, then drop.
      // oxlint-disable-next-line no-await-in-loop
      await this.#cdp.sendCommand(tabId, 'Input.dispatchDragEvent', {
        type,
        x: point.x,
        y: point.y,
        data,
      });
    }
    return { result: { uploaded: true }, untrusted: false };
  }

  async #viewportCentre(tabId: number): Promise<Point> {
    const metrics = asRecord(await this.#cdp.sendCommand(tabId, 'Page.getLayoutMetrics', {}));
    const viewport = asRecord(metrics?.['cssVisualViewport']);
    return {
      x: (asNumber(viewport?.['clientWidth']) ?? 1280) / 2,
      y: (asNumber(viewport?.['clientHeight']) ?? 720) / 2,
    };
  }

  // -- window / gif / dialog ------------------------------------------------

  async #resizeWindow(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const width = asNumber(args['width']);
    const height = asNumber(args['height']);
    if (width === undefined || height === undefined) {
      throw invalidArgs('width and height are required');
    }

    let windowId = asNumber(args['windowId']);
    if (windowId === undefined) {
      const tabs = await this.#tabGroups.tabsContext(context.sessionId);
      const active = tabs.tabs.find((tab) => tab.active) ?? tabs.tabs[0];
      const tabId =
        asNumber(args['tabId']) ?? active?.tabId ?? (await this.#openTab(args, context));
      windowId = (await this.#tab(tabId)).windowId;
    }

    const windows = this.#chrome.windows;
    if (windows?.update === undefined) {
      throw cdpError('chrome.windows.update is unavailable');
    }
    await windows.update(windowId ?? -2, { width, height });
    return { result: { width, height }, untrusted: false };
  }

  async #gifRecord(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    await this.#gateOrigin(context, tabId, 'gif_record');
    const action = asString(args['action']);
    if (action !== 'start' && action !== 'stop' && action !== 'export') {
      throw invalidArgs('gif_record action must be start, stop or export');
    }
    const options = readGifRecordOptions(args);
    if (!options.ok) {
      throw invalidArgs(options.message);
    }

    if (action === 'stop') {
      await this.#pushGifFrame(tabId);
    }

    const message: Record<string, unknown> = {
      type: 'gif_record',
      action,
      tabId,
    };
    // Start stores the resolved defaults. Later calls change a field only when the caller set it.
    const sendDefaults = action === 'start';
    if (sendDefaults || typeof args['showClicks'] === 'boolean') {
      message['showClicks'] = options.options.showClicks;
    }
    if (sendDefaults || typeof args['showLabels'] === 'boolean') {
      message['showLabels'] = options.options.showLabels;
    }
    if (sendDefaults || args['quality'] !== undefined) {
      message['quality'] = options.options.quality;
    }
    if (sendDefaults || args['maxWidth'] !== undefined) {
      message['maxWidth'] = options.options.maxWidth;
    }
    if (options.options.fps !== undefined) {
      message['fps'] = options.options.fps;
    }
    if (options.options.delayMs !== undefined) {
      message['delayMs'] = options.options.delayMs;
    }
    if (action === 'export') {
      message['actions'] = this.#gifLog.list(tabId).map((entry) => ({ ...entry }));
    }

    const response = asRecord(await this.#offscreenMessage(message));
    if (response?.['ok'] !== true) {
      throw new ToolError(
        TabPilotErrorCode.INTERNAL_ERROR,
        `gif_record failed — ${String(response?.['error'] ?? 'offscreen document is unavailable')}`,
        'Reload the extension and retry',
      );
    }

    if (action === 'start') {
      this.#gifLog.begin(tabId);
      this.#recording.add(tabId);
      await this.#pushGifFrame(tabId);
    } else {
      this.#recording.delete(tabId);
    }

    const result: Record<string, unknown> = {
      recording: this.#recording.has(tabId),
    };

    if (action === 'export') {
      const data = asString(response['dataBase64']);
      const downloads = this.#chrome.downloads;
      if (data !== undefined && downloads?.download !== undefined) {
        const filename = gifExportFilename(options.options.filename, this.#now());
        try {
          const id = await downloads.download({
            url: `data:image/gif;base64,${data}`,
            filename,
            saveAs: false,
          });
          // Resolves when the download starts, so wait until the file is there.
          result['path'] = filename;
          for (let look = 0; look < DOWNLOAD_LOOKS && downloads.search !== undefined; look += 1) {
            const [item] = await downloads.search({ id });
            if (item?.state === 'complete') {
              result['path'] = item.filename ?? filename;
              break;
            }
            if (item?.state === 'interrupted' || look === DOWNLOAD_LOOKS - 1) {
              delete result['path'];
              throw new Error(item?.error ?? 'the file was not saved in time');
            }
            await this.#sleep(DOWNLOAD_POLL_MS);
          }
        } catch (cause) {
          this.#logger(`gif download failed: ${messageOf(cause)}`);
        }
      }
    }

    return { result, untrusted: true };
  }

  async #recordGif(tabId: number, draft: GifActionDraft): Promise<void> {
    if (!this.#recording.has(tabId)) {
      return;
    }
    const action = this.#gifLog.record(tabId, draft, this.#now());
    if (action === undefined) {
      return;
    }
    await this.#pushGifFrame(tabId, action);
  }

  /** Best-effort viewport frame. A failed capture does not fail the tool that triggered it. */
  async #captureGifFrame(tabId: number): Promise<
    | {
        dataBase64: string;
        cssWidth: number;
        cssHeight: number;
      }
    | undefined
  > {
    try {
      const metrics = asRecord(await this.#cdp.sendCommand(tabId, 'Page.getLayoutMetrics', {}));
      const viewport = asRecord(metrics?.['cssVisualViewport']);
      const content = asRecord(metrics?.['cssContentSize']);
      const pageX = asNumber(viewport?.['pageX']) ?? 0;
      const pageY = asNumber(viewport?.['pageY']) ?? 0;
      const cssWidth = asNumber(viewport?.['clientWidth']) ?? asNumber(content?.['width']) ?? 1280;
      const cssHeight = asNumber(viewport?.['clientHeight']) ?? asNumber(content?.['height']) ?? 720;
      const capture = asRecord(
        await this.#cdp.captureScreenshot(tabId, {
          format: 'jpeg',
          quality: 70,
          fromSurface: true,
          captureBeyondViewport: false,
          clip: {
            x: pageX,
            y: pageY,
            width: cssWidth,
            height: cssHeight,
            scale: 1,
          },
        }),
      );
      const data = asString(capture?.['data']);
      if (data === undefined || data === '') {
        return undefined;
      }
      return { dataBase64: data, cssWidth, cssHeight };
    } catch (cause) {
      this.#logger(`gif frame skipped: ${messageOf(cause)}`);
      return undefined;
    }
  }

  async #pushGifFrame(tabId: number, action?: GifAction): Promise<void> {
    if (!this.#recording.has(tabId) && action === undefined) {
      return;
    }
    const frame = await this.#captureGifFrame(tabId);
    if (frame === undefined && action === undefined) {
      return;
    }
    try {
      const response = asRecord(
        await this.#offscreenMessage({
          type: 'gif_record',
          action: 'addFrame',
          tabId,
          ...(action === undefined ? {} : { gifAction: action }),
          ...frame,
        }),
      );
      if (response?.['ok'] !== true) {
        this.#logger(`gif frame skipped: ${String(response?.['error'] ?? 'offscreen did not accept the frame')}`);
      }
    } catch (cause) {
      this.#logger(`gif frame skipped: ${messageOf(cause)}`);
    }
  }

  async #flowStep(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    const expectedOrigin = asString(args['expectedOrigin']);
    const action = asString(args['action']);
    const role = asString(args['role']);
    const name = asString(args['name']);
    const pattern = asString(args['pattern']);
    const reads = action === 'check' || action === 'extract';
    if (
      expectedOrigin === undefined ||
      (action !== 'click' && action !== 'fill' && !reads) ||
      (action === 'extract' && pattern !== undefined
        ? role !== undefined || name !== undefined
        : role === undefined || name === undefined)
    ) {
      throw invalidArgs(
        'flow_step requires action, expectedOrigin, role, and name; extract can take a pattern instead',
      );
    }
    let canonicalOrigin: string;
    try {
      const originUrl = new URL(expectedOrigin);
      canonicalOrigin = originUrl.origin;
      if (
        (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') ||
        originUrl.href !== `${canonicalOrigin}/`
      ) {
        throw new Error('not an origin');
      }
    } catch {
      throw invalidArgs('flow_step expectedOrigin must be a bare HTTP(S) origin');
    }

    await this.#gateOrigin(
      context,
      tabId,
      action === 'click' ? 'click' : reads ? 'find' : 'form_input',
      canonicalOrigin,
    );
    if (pattern !== undefined) {
      const found = await this.#pollFlowPage(tabId, canonicalOrigin, 'extract', { pattern });
      if (found['count'] !== 1) throw invalidArgs('flow pattern was not found on the page');
      return {
        result: { performed: true, action, value: found['value'] },
        untrusted: true,
      };
    }
    if (role === undefined || name === undefined) throw invalidArgs('role and name are required');
    const nth = asNumber(args['nth']);
    const row = asString(args['row']);
    if (name === '' && nth === undefined) throw invalidArgs('a target without a name needs nth');
    const place = {
      ...(nth === undefined ? {} : { nth }),
      ...(row === undefined ? {} : { row }),
    };
    const exact = await this.#pollFlowPage(
      tabId,
      canonicalOrigin,
      'find_exact',
      { role, name, ...place },
      action === 'check' && args['wait'] !== true ? 0 : FLOW_TARGET_WAIT_MS,
    );
    if (action === 'check') {
      const hints =
        exact['count'] === 1
          ? {}
          : await this.#content(tabId, 'suggest_targets', { role, name });
      return {
        result: {
          performed: true,
          action,
          count: exact['count'],
          ...(Array.isArray(hints['suggestions']) ? { suggestions: hints['suggestions'] } : {}),
        },
        untrusted: true,
      };
    }
    if (exact['count'] !== 1 || !Array.isArray(exact['matches'])) {
      const count = typeof exact['count'] === 'number' ? exact['count'] : 0;
      throw invalidArgs(`flow target must match exactly once; found ${count}`);
    }
    const match = asRecord(exact['matches'][0]);
    const ref = asString(match?.['ref']);
    if (ref === undefined) throw invalidArgs('flow target did not resolve to a fresh page reference');
    await this.#assertTabOrigin(tabId, canonicalOrigin);

    if (action === 'extract') {
      const read = await this.#content(tabId, 'extract', { ref, as: args['as'] });
      return { result: { performed: true, action, value: read['value'] }, untrusted: true };
    }
    if (action === 'click') {
      await this.#pointer('click', { tabId, ref }, context, {
        expectedOrigin: canonicalOrigin,
        role,
        name,
        place,
        originAlreadyApproved: true,
      });
    } else {
      await this.#assertTabOrigin(tabId, canonicalOrigin);
      await this.#content(tabId, 'form_input', { ref, value: args['text'] });
    }
    return { result: { performed: true, action }, untrusted: false };
  }

  /**
   * The step before may have opened a new page, so a missing target is looked up
   * again for a short time. Nothing has been clicked or typed yet, so this
   * cannot repeat an action. Two or more matches stop at once.
   */
  async #pollFlowPage(
    tabId: number,
    origin: string,
    type: 'find_exact' | 'extract',
    args: Record<string, unknown>,
    waitMs = FLOW_TARGET_WAIT_MS,
  ): Promise<Record<string, unknown>> {
    const deadline = this.#now() + waitMs;
    for (;;) {
      let found: Record<string, unknown> | undefined;
      let failure: unknown;
      try {
        found = await this.#content(tabId, type, args);
      } catch (cause) {
        failure = cause; // The content script is away while a page loads.
      }
      if (found !== undefined && found['count'] !== 0) return found;
      if (this.#now() >= deadline) {
        if (found !== undefined) return found;
        throw failure;
      }
      await this.#sleep(WAIT_POLL_MS);
      if (this.#killSwitch) {
        throw new ToolError(
          TabPilotErrorCode.KILL_SWITCH_ACTIVE,
          'kill switch is on — resume from the side panel',
          NEXT_STEPS.resume,
        );
      }
      await this.#assertTabOrigin(tabId, origin);
    }
  }

  async #dialog(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    await this.#gateOrigin(context, tabId, 'dialog');
    const action = asString(args['action']);
    if (action !== 'read' && action !== 'accept' && action !== 'dismiss') {
      throw invalidArgs('dialog action must be read, accept or dismiss');
    }

    let dialog = this.#cdp.getDialog(tabId);
    if (action !== 'read') {
      if (!dialog.open) {
        throw new ToolError(
          TabPilotErrorCode.DIALOG_OPEN,
          'no JavaScript dialog is open — call dialog with read',
          NEXT_STEPS.dialog,
        );
      }
      const promptText = asString(args['promptText']);
      dialog = await this.#cdp.handleDialog(tabId, action === 'accept', promptText);
    }

    const result: Record<string, unknown> = { open: dialog.open };
    if (dialog.type !== undefined) {
      result['type'] = dialog.type;
    }
    if (dialog.message !== undefined) {
      result['message'] = wrapUntrustedContent(dialog.message);
    }
    return { result, untrusted: dialog.message !== undefined };
  }

  async #adopt(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = asNumber(args['tabId']);
    const url = asString(args['url']);
    const title = asString(args['title']);
    const resolution = await this.#tabGroups.resolveAdopt({
      ...(tabId === undefined ? {} : { tabId }),
      ...(args['active'] === true ? { active: true } : {}),
      ...(url === undefined ? {} : { url }),
      ...(title === undefined ? {} : { title }),
    });

    if (resolution.kind === 'ambiguous') {
      return {
        result: {
          adopted: false,
          message: 'several tabs match — call tabs_adopt again with one tabId',
          candidates: resolution.candidates.map((candidate) => ({
            tabId: candidate.tabId,
            title: wrapUntrustedContent(candidate.title),
            url: wrapUntrustedContent(candidate.url),
          })),
        },
        untrusted: true,
      };
    }

    const tab = resolution.tab;
    await this.#approvals.requestAdoptApproval({
      sessionId: context.sessionId,
      agentName: context.agentName,
      tabId: tab.tabId,
      url: tab.url,
    });
    return {
      result: await this.#tabGroups.tabsAdopt(context.sessionId, tab.tabId, true, {
        agentName: context.agentName,
      }),
      untrusted: false,
    };
  }

  // -- batch ----------------------------------------------------------------

  async #batch(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const parsed = BatchInputSchema.parse(args);
    const stopOnError = parsed.stopOnError !== false;
    const results: unknown[] = [];
    const journalSteps: NonNullable<JournalMeta['steps']> = [];
    const journal: JournalMeta = { steps: journalSteps };

    for (let index = 0; index < parsed.steps.length; index += 1) {
      const step = parsed.steps[index];
      if (step === undefined) {
        break;
      }
      try {
        // Steps run in order and may stop at the first error.
        // oxlint-disable-next-line no-await-in-loop
        const outcome = await this.execute(
          step.tool as BatchableToolName,
          step.args,
          context,
        );
        results.push(outcome.result);
        const { url, target, shot } = outcome.journal ?? {};
        journalSteps.push({
          ok: true,
          ...(url === undefined ? {} : { url }),
          ...(target === undefined ? {} : { target }),
          ...(shot === undefined ? {} : { shot }),
        });
      } catch (cause) {
        results.push(toErrorPayload(cause));
        journalSteps.push({ ok: false });
        if (stopOnError) {
          return { result: { results, stoppedAt: index }, untrusted: false, journal };
        }
      }
    }

    return { result: { results }, untrusted: false, journal };
  }

  // -- result helpers -------------------------------------------------------

  #wrapConsole(entries: ConsoleEntry[]): Record<string, unknown>[] {
    return entries.map((entry) => ({
      level: entry.level,
      text: wrapUntrustedContent(entry.text),
      ts: entry.ts,
      ...(entry.url === undefined ? {} : { url: entry.url }),
    }));
  }

  #wrapNetwork(entries: NetworkEntry[]): Record<string, unknown>[] {
    return entries.map((entry) => ({
      url: entry.url,
      method: entry.method,
      status: entry.status,
      type: entry.type,
      timingMs: entry.timingMs,
      ...(entry.failed === true ? { failed: true } : {}),
      ...(entry.errorText === undefined ? {} : { errorText: entry.errorText }),
      ...(entry.body === undefined ? {} : { body: wrapUntrustedContent(entry.body) }),
    }));
  }

  #errorResult(id: string, cause: unknown, startedAt: number): ToolResultMessage {
    const error = cause instanceof InvalidPatternError
      ? new ToolError(
          TabPilotErrorCode.INVALID_ARGS,
          `invalid arguments — ${cause.message}`,
          NEXT_STEPS.invalidArgs,
        )
      : cause instanceof CdpError
        ? new ToolError(
            cause.code ?? TabPilotErrorCode.CDP_ERROR,
            `debugger error — ${cause.message}`,
            NEXT_STEPS.retryCdp,
          )
        : toToolError(cause);

    return {
      type: 'tool_result',
      id,
      ok: false,
      error: error.toPayload(),
      _meta: {
        untrusted: false,
        durationMs: Math.max(0, this.#now() - startedAt),
      },
    };
  }

  // -- chrome helpers -------------------------------------------------------

  #tabs(): TabsApi {
    return this.#chrome.tabs ?? {};
  }

  async #tab(tabId: number): Promise<TabDetailsLike> {
    const get = this.#tabs().get;
    if (get === undefined) {
      throw cdpError('chrome.tabs.get is unavailable');
    }
    try {
      return await get.call(this.#chrome.tabs, tabId);
    } catch {
      throw new ToolError(
        TabPilotErrorCode.TAB_NOT_IN_SESSION,
        `tab ${tabId} no longer exists — call tabs_context`,
        NEXT_STEPS.tabsContext,
        { tabId },
      );
    }
  }

  #requiredTabId(args: Record<string, unknown>): number {
    const tabId = asNumber(args['tabId']);
    if (tabId === undefined) {
      throw invalidArgs('tabId is required');
    }
    return tabId;
  }

  async #openTab(args: Record<string, unknown>, context: ToolContext): Promise<number> {
    const requested = asNumber(args['tabId']);
    let tabId: number;
    if (requested !== undefined) {
      await this.#tabGroups.assertTabInSession(context.sessionId, requested);
      this.#tabGroups.setCurrentTab(context.sessionId, requested);
      tabId = requested;
    } else {
      const { tabs } = await this.#tabGroups.tabsContext(context.sessionId);
      const active = tabs.find((tab) => tab.active) ?? tabs[0];
      if (active === undefined) {
        throw tabNotInSessionError();
      }
      tabId = active.tabId;
    }
    await this.#wakeTab(tabId);
    return tabId;
  }

  /**
   * Make a tab runnable before the caller works in it. A discarded tab has
   * no content script, so reload it and wait for the load. A background tab
   * Chrome may have frozen (memory saver), so ask CDP to mark it active
   * again — a frozen page loads but never runs. Best effort when the read
   * itself fails: the caller's own tab read or the content timeout will
   * surface a real problem.
   */
  async #wakeTab(tabId: number): Promise<void> {
    const tabsApi = this.#tabs();
    const get = tabsApi.get;
    if (typeof get !== 'function') {
      return;
    }
    let tab: TabDetailsLike;
    try {
      tab = await get.call(tabsApi, tabId);
    } catch {
      return;
    }
    const reload = tabsApi.reload;
    if (tab.discarded === true && typeof reload === 'function') {
      await this.#waitForNavigation(
        tabId,
        async () => {
          await reload.call(tabsApi, tabId);
        },
        DISCARDED_RELOAD_TIMEOUT_MS,
      );
    }
    // The active tab is already running; only background tabs can be frozen.
    if (tab.active === true) {
      return;
    }
    const now = this.#now();
    const last = this.#lastWakeAt.get(tabId);
    if (last !== undefined && now - last < WAKE_THROTTLE_MS) {
      return;
    }
    this.#lastWakeAt.set(tabId, now);
    await this.#sendWake(tabId);
  }

  /**
   * Ask Chrome to mark a frozen page active again. Best effort: internal
   * pages reject it and an active page does not need it, so failures are
   * only logged.
   */
  async #sendWake(tabId: number): Promise<void> {
    try {
      await this.#cdp.attach(tabId);
      await this.#cdp.sendCommand(tabId, 'Page.setWebLifecycleState', { state: 'active' });
    } catch (cause) {
      this.#logger(`waking tab ${tabId} failed: ${messageOf(cause)}`);
    }
  }

  /**
   * Wake a tab whose content call just timed out, for the one retry. The
   * active tab gets no CDP call; when its state cannot be read, wake anyway.
   */
  async #wakeForRetry(tabId: number): Promise<void> {
    const tabsApi = this.#tabs();
    const get = tabsApi.get;
    if (typeof get === 'function') {
      try {
        const tab = await get.call(tabsApi, tabId);
        if (tab.active === true) {
          return;
        }
      } catch {
        // Fall through and wake: the timeout already says it is stuck.
      }
    }
    this.#lastWakeAt.set(tabId, this.#now());
    await this.#sendWake(tabId);
  }

  async #gateOrigin(
    context: ToolContext,
    tabId: number,
    tool: ToolName,
    expectedOrigin?: string,
  ): Promise<string> {
    const tab = await this.#tab(tabId);
    const url = tab.url ?? '';
    const initialOrigin = originOf(url);
    if (expectedOrigin !== undefined && initialOrigin !== expectedOrigin) {
      throw invalidArgs('tab is not at the expected flow origin');
    }
    await this.#approvals.checkOriginAccess(context.sessionId, context.agentName, url, tool);
    const currentTab = await this.#tab(tabId);
    const currentUrl = currentTab.url ?? '';
    if (originOf(currentUrl) !== initialOrigin) {
      throw invalidArgs('tab origin changed while waiting for site approval');
    }
    if (expectedOrigin !== undefined && originOf(currentUrl) !== expectedOrigin) {
      throw invalidArgs('tab is no longer at the expected flow origin');
    }
    return currentUrl;
  }

  async #assertTabOrigin(tabId: number, expectedOrigin: string): Promise<void> {
    const tab = await this.#tab(tabId);
    if (originOf(tab.url ?? '') !== expectedOrigin) {
      throw invalidArgs('tab is no longer at the expected flow origin');
    }
  }

  async #content(
    tabId: number,
    type: string,
    args: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const sendMessage = this.#tabs().sendMessage;
    if (sendMessage === undefined) {
      throw cdpError('chrome.tabs.sendMessage is unavailable');
    }
    let response: unknown;
    try {
      response = await this.#contentOnce(tabId, type, args, CONTENT_MESSAGE_TIMEOUT_MS);
    } catch (cause) {
      if (!isContentTimeout(cause)) {
        throw cdpError(`content script is not reachable in tab ${tabId} — ${messageOf(cause)}`);
      }
      // A frozen page never answers until Chrome marks it active again, so
      // wake it and ask once more before giving up.
      await this.#wakeForRetry(tabId);
      try {
        response = await this.#contentOnce(tabId, type, args, CONTENT_RETRY_TIMEOUT_MS);
      } catch (retryCause) {
        if (isContentTimeout(retryCause)) {
          throw retryCause;
        }
        throw cdpError(
          `content script is not reachable in tab ${tabId} — ${messageOf(retryCause)}`,
        );
      }
    }
    const record = asRecord(response);
    if (record === undefined) {
      throw cdpError(`content script returned no response for ${type}`);
    }
    if (record['ok'] !== true) {
      throw invalidArgs(String(record['error'] ?? `${type} failed in the page`));
    }
    return record;
  }

  /** One content-script ask, raced against `timeoutMs` (see `#content`). */
  async #contentOnce(
    tabId: number,
    type: string,
    args: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const sendMessage = this.#tabs().sendMessage;
    if (sendMessage === undefined) {
      throw cdpError('chrome.tabs.sendMessage is unavailable');
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A discarded or frozen page never answers, so race the message
    // against a timer instead of hanging until the daemon gives up.
    const pending = (async (): Promise<unknown> =>
      sendMessage.call(this.#chrome.tabs, tabId, { type, args }, { frameId: 0 }))();
    // A late rejection after the timeout must not surface as unhandled.
    pending.catch(() => undefined);
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(contentTimeoutError());
          }, timeoutMs);
          (timer as unknown as { unref?: () => void }).unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  async #offscreenMessage(message: Record<string, unknown>): Promise<Record<string, unknown>> {
    const runtime = this.#chrome.runtime;
    if (runtime?.sendMessage === undefined) {
      throw new ToolError(
        TabPilotErrorCode.INTERNAL_ERROR,
        'offscreen document is unavailable — reload the extension',
        'Reload the extension and retry',
      );
    }

    const offscreen = this.#chrome.offscreen;
    if (offscreen?.createDocument !== undefined && offscreen.hasDocument !== undefined) {
      const existing = await offscreen.hasDocument();
      if (!existing) {
        await offscreen.createDocument({
          url: 'offscreen.html',
          reasons: ['BLOBS'],
          justification: 'Resize screenshots and encode GIF recordings',
        });
      }
    }

    const response = asRecord(
      await runtime.sendMessage({ target: 'offscreen', ...message }),
    );
    if (response === undefined) {
      throw new ToolError(
        TabPilotErrorCode.INTERNAL_ERROR,
        'offscreen document did not answer — reload the extension',
        'Reload the extension and retry',
      );
    }
    return response;
  }

  #sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      (timer as unknown as { unref?: () => void }).unref?.();
    });
  }
}

/** `url` condition for `wait_for`: a regex when valid, otherwise a substring. */
function dialogError(dialog: DialogInfo): ToolError {
  return new ToolError(
    TabPilotErrorCode.DIALOG_OPEN,
    `the page shows a ${dialog.type ?? 'JavaScript'} dialog and waits for an answer`,
    'Call dialog with read, then accept or dismiss',
  );
}

export function matchesUrl(pattern: string, url: string): boolean {
  try {
    return new RegExp(pattern, 'i').test(url);
  } catch {
    return url.toLowerCase().includes(pattern.toLowerCase());
  }
}
