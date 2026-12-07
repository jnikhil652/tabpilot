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

import {
  BatchInputSchema,
  checkEvalJsSafety,
  isUrlBlocked,
  TabPilotErrorCode,
  TOOL_INPUT_SCHEMAS,
  wrapUntrustedContent,
  type BatchableToolName,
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
  type NetworkEntry,
} from './cdp.js';
import {
  NEXT_STEPS,
  ToolError,
  toErrorPayload,
  toToolError,
} from './errors.js';
import { tabNotInSessionError, type TabGroupManager } from './tab-groups.js';

export const MAX_SCREENSHOT_WIDTH = 1280;
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 20_000;
const NETWORK_IDLE_QUIET_MS = 500;
const WAIT_POLL_MS = 200;

const KEY_MODIFIERS = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;

export interface ToolOutcome {
  result: unknown;
  untrusted: boolean;
}

export interface ToolContext {
  sessionId: string;
  agentName: string;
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
}

interface TabsApi {
  sendMessage?(
    tabId: number,
    message: unknown,
    options?: { frameId?: number },
  ): Promise<unknown>;
  get?(tabId: number): Promise<TabDetailsLike>;
  update?(tabId: number, props: { url?: string }): Promise<TabDetailsLike>;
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

interface WebNavigationApi {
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
  readonly #recording = new Set<number>();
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
      });
      return {
        type: 'tool_result',
        id: call.id,
        ok: true,
        result: outcome.result,
        _meta: {
          untrusted: outcome.untrusted,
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

    switch (tool) {
      case 'tabs_context':
        return { result: await this.#tabGroups.tabsContext(context.sessionId), untrusted: false };

      case 'tabs_create': {
        const url = asString(args['url']);
        const created = await this.#tabGroups.tabsCreate(context.sessionId, url, true, {
          agentName: context.agentName,
        });
        return { result: created, untrusted: false };
      }

      case 'tabs_close': {
        const tabId = this.#requiredTabId(args);
        return {
          result: await this.#tabGroups.tabsClose(context.sessionId, tabId),
          untrusted: false,
        };
      }

      case 'tabs_adopt': {
        const tabId = this.#requiredTabId(args);
        const tab = await this.#tab(tabId);
        await this.#approvals.requestAdoptApproval({
          sessionId: context.sessionId,
          agentName: context.agentName,
          tabId,
          url: tab.url ?? '',
        });
        return {
          result: await this.#tabGroups.tabsAdopt(context.sessionId, tabId, true, {
            agentName: context.agentName,
          }),
          untrusted: false,
        };
      }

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
        const tree = wrapUntrustedContent(String(response['tree'] ?? ''));
        return {
          result: {
            tree,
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
        const response = await this.#content(tabId, 'form_input', args);
        return {
          result: { set: true, ...(response['redacted'] === true ? { redacted: true } : {}) },
          untrusted: false,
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

      case 'batch':
        return this.#batch(args, context);

      case 'list_browsers':
      case 'select_browser':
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
    const timeoutMs = asNumber(args['timeoutMs']) ?? DEFAULT_NAVIGATION_TIMEOUT_MS;

    if (url === undefined && direction === undefined) {
      throw invalidArgs('navigate needs url or direction');
    }

    if (url !== undefined) {
      await this.#approvals.checkOriginAccess(context.sessionId, context.agentName, url, 'navigate');
    } else {
      await this.#gateOrigin(context, tabId, 'navigate');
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
    );

    if (wait === 'networkidle') {
      await this.#waitForNetworkIdle(tabId, timeoutMs);
    }

    const tab = await this.#tab(tabId);
    return {
      result: { tabId, url: tab.url ?? '', title: tab.title ?? '' },
      untrusted: false,
    };
  }

  async #waitForNavigation(
    tabId: number,
    action: () => Promise<void>,
    timeoutMs: number,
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
          complete();
        }
      };
      const errorListener = (details: WebNavigationDetails): void => {
        if (details.tabId === tabId && (details.frameId ?? 0) === 0) {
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
      await this.#cdp.sendCommand(tabId, 'Page.captureScreenshot', {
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
  ): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    const url = await this.#gateOrigin(context, tabId, tool);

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
      return { result: { dragged: true }, untrusted: false };
    }

    const target = await this.#targetFrom(tabId, {
      ref: asString(args['ref']),
      point: { x: args['x'], y: args['y'] },
    });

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
    }

    await this.#moveOverlay(tabId, context.agentName, target);

    if (tool === 'hover') {
      await this.#mouse(tabId, 'mouseMoved', target);
      return { result: { hovered: true }, untrusted: false };
    }

    const button = (asString(args['button']) ?? 'left') as 'left' | 'right' | 'middle';
    const clickCount = asNumber(args['clickCount']) ?? 1;
    await this.#mouse(tabId, 'mouseMoved', target);
    await this.#mouse(tabId, 'mousePressed', target, { button, clickCount });
    await this.#mouse(tabId, 'mouseReleased', target, { button, clickCount });
    await this.#pulseOverlay(tabId, target);
    return { result: { clicked: true }, untrusted: false };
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
    };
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
    if (ref !== undefined) {
      const target = await this.#resolveRef(tabId, ref);
      await this.#mouse(tabId, 'mouseMoved', target);
      await this.#mouse(tabId, 'mousePressed', target);
      await this.#mouse(tabId, 'mouseReleased', target);
    }

    const text = String(args['text'] ?? '');
    await this.#cdp.sendCommand(tabId, 'Input.insertText', { text });
    if (args['submit'] === true) {
      await this.#pressKey(tabId, 'Enter');
    }
    return { result: { typed: true }, untrusted: false };
  }

  async #key(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    await this.#gateOrigin(context, tabId, 'key');
    const chord = asString(args['key']);
    if (chord === undefined) {
      throw invalidArgs('key is required');
    }
    await this.#pressKey(tabId, chord);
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
      point = {
        x: asNumber(args['x']) ?? 0,
        y: asNumber(args['y']) ?? 0,
      };
    }

    const amount = asNumber(args['amount']) ?? 500;
    const direction = asString(args['direction']) ?? 'down';
    const deltaX = direction === 'left' ? -amount : direction === 'right' ? amount : 0;
    const deltaY = direction === 'up' ? -amount : direction === 'down' ? amount : 0;

    await this.#cdp.sendCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: point.x,
      y: point.y,
      deltaX,
      deltaY,
      button: 'none',
      buttons: 0,
    });
    return { result: { scrolled: true }, untrusted: false };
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

  async #waitFor(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const tabId = await this.#openTab(args, context);
    await this.#gateOrigin(context, tabId, 'wait_for');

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
    if (ref === undefined) {
      throw invalidArgs('ref is required');
    }
    const paths = Array.isArray(args['paths'])
      ? args['paths'].filter((path): path is string => typeof path === 'string')
      : [];
    if (paths.length === 0) {
      throw invalidArgs('paths is required');
    }

    const target = await this.#resolveRef(tabId, ref);
    await this.#cdp.sendCommand(tabId, 'DOM.getDocument', { depth: -1, pierce: true });
    const location = asRecord(
      await this.#cdp.sendCommand(tabId, 'DOM.getNodeForLocation', {
        x: Math.round(target.x),
        y: Math.round(target.y),
        includeUserAgentShadowDOM: false,
      }),
    );
    const nodeId = asNumber(location?.['nodeId']);
    if (nodeId === undefined) {
      throw invalidArgs(`ref ${ref} does not point at a file input`);
    }

    await this.#cdp.sendCommand(tabId, 'DOM.setFileInputFiles', { files: paths, nodeId });
    return { result: { uploaded: true }, untrusted: false };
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

    const response = asRecord(
      await this.#offscreenMessage({ type: 'gif_record', action, tabId }),
    );
    if (response?.['ok'] !== true) {
      throw new ToolError(
        TabPilotErrorCode.INTERNAL_ERROR,
        `gif_record failed — ${String(response?.['error'] ?? 'offscreen document is unavailable')}`,
        'Reload the extension and retry',
      );
    }

    if (action === 'start') {
      this.#recording.add(tabId);
    } else if (action === 'stop') {
      this.#recording.delete(tabId);
    }

    const result: Record<string, unknown> = {
      recording: this.#recording.has(tabId),
    };

    if (action === 'export') {
      const data = asString(response['dataBase64']);
      const downloads = this.#chrome.downloads;
      if (data !== undefined && downloads?.download !== undefined) {
        const filename = `tabpilot/recording-${this.#now()}.gif`;
        try {
          await downloads.download({
            url: `data:image/gif;base64,${data}`,
            filename,
            saveAs: false,
          });
          result['path'] = filename;
        } catch (cause) {
          this.#logger(`gif download failed: ${messageOf(cause)}`);
        }
      }
    }

    return { result, untrusted: true };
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

  // -- batch ----------------------------------------------------------------

  async #batch(args: Record<string, unknown>, context: ToolContext): Promise<ToolOutcome> {
    const parsed = BatchInputSchema.parse(args);
    const stopOnError = parsed.stopOnError !== false;
    const results: unknown[] = [];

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
      } catch (cause) {
        results.push(toErrorPayload(cause));
        if (stopOnError) {
          return { result: { results, stoppedAt: index }, untrusted: false };
        }
      }
    }

    return { result: { results }, untrusted: false };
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
    if (requested !== undefined) {
      await this.#tabGroups.assertTabInSession(context.sessionId, requested);
      return requested;
    }

    const { tabs } = await this.#tabGroups.tabsContext(context.sessionId);
    const active = tabs.find((tab) => tab.active) ?? tabs[0];
    if (active === undefined) {
      throw tabNotInSessionError();
    }
    return active.tabId;
  }

  async #gateOrigin(context: ToolContext, tabId: number, tool: ToolName): Promise<string> {
    const tab = await this.#tab(tabId);
    const url = tab.url ?? '';
    await this.#approvals.checkOriginAccess(context.sessionId, context.agentName, url, tool);
    return url;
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
      response = await sendMessage.call(this.#chrome.tabs, tabId, { type, args }, { frameId: 0 });
    } catch (cause) {
      throw cdpError(`content script is not reachable in tab ${tabId} — ${messageOf(cause)}`);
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
export function matchesUrl(pattern: string, url: string): boolean {
  try {
    return new RegExp(pattern, 'i').test(url);
  } catch {
    return url.toLowerCase().includes(pattern.toLowerCase());
  }
}
