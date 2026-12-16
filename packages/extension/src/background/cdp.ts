/**
 * `CdpManager` — the only module that talks to `chrome.debugger`.
 *
 * It keeps three promises to the rest of the extension:
 *
 * 1. **Attach lazily.** `sendCommand` attaches on first use, enables the domains
 *    the tools need (`Page`, `Runtime`, `Network`, `DOM`) and turns on
 *    `Target.setAutoAttach` with `flatten: true`, so cross-origin iframes show
 *    up as child sessions instead of being invisible.
 * 2. **Detach when idle.** Chrome shows a permanent "TabPilot started debugging
 *    this browser" bar while the debugger is attached, so the manager detaches
 *    after 30 s without a command. Buffers survive the detach.
 * 3. **Keep the evidence.** Console and network ring buffers per tab, plus the
 *    open JavaScript dialog, so `console`, `network` and `dialog` tools can
 *    answer without re-running the page.
 *
 * All Chrome access is behind a structural interface (cast from `unknown`), so
 * the module imports cleanly in Node/Vitest with a small fake.
 */

import type { TabPilotErrorCode } from '@tabpilot/protocol';

/** Largest response body `network includeBody` will return per request. */
export const MAX_RESPONSE_BODY_BYTES = 64 * 1024;

export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_BUFFER_ENTRIES = 200;

export class CdpError extends Error {
  /** Optional protocol code so the dispatcher can map errors precisely. */
  readonly code?: TabPilotErrorCode;

  constructor(message: string, code?: TabPilotErrorCode) {
    super(message);
    this.name = 'CdpError';
    this.code = code;
  }
}

/** Thrown when a `pattern` argument is not a valid regular expression. */
export class InvalidPatternError extends Error {
  constructor(pattern: string) {
    super(`invalid regex pattern: ${pattern}`);
    this.name = 'InvalidPatternError';
  }
}

export interface ConsoleEntry {
  level: string;
  text: string;
  ts: number;
  url?: string;
}

export interface NetworkEntry {
  requestId: string;
  url: string;
  method: string;
  status: number;
  type: string;
  timingMs: number;
  startedAt: number;
  failed?: boolean;
  errorText?: string;
  body?: string;
}

export interface DialogInfo {
  open: boolean;
  type?: string;
  message?: string;
  defaultPrompt?: string;
}

export interface ConsoleQuery {
  pattern?: string;
  level?: string;
  limit?: number;
}

export interface NetworkQuery {
  pattern?: string;
  includeBody?: boolean;
  limit?: number;
}

export interface ScreenshotScale {
  width: number;
  height: number;
  scaleFactor: number;
}

export interface CdpManagerOptions {
  /** Injected `chrome` namespace. Resolved from the global when omitted. */
  chromeApi?: unknown;
  /** Default 30000 ms. `0` disables idle detaching. */
  idleTimeoutMs?: number;
  /** Ring-buffer cap per tab. Default 200. */
  maxBufferEntries?: number;
  /** Default 64 KiB. */
  maxResponseBodyBytes?: number;
  /** Default `Date.now`. */
  now?: () => number;
  /** Diagnostics sink. */
  logger?: (message: string) => void;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Scale a screenshot so it fits `maxWidth` CSS pixels without ever upscaling.
 *
 * `scaleFactor` converts screenshot pixels back to CSS pixels:
 * `cssX = screenshotX * scaleFactor`. A 1920-wide page captured at 1280 wide
 * gives 1.5; a 800-wide page is left alone and gives 1; a 1280-wide page is
 * exact and also gives 1; a 2560-wide retina capture gives 2.
 */
export function computeScreenshotScale(
  naturalWidth: number,
  naturalHeight: number,
  maxWidth = 1280,
): ScreenshotScale {
  const width = Math.max(1, Math.round(naturalWidth));
  const height = Math.max(1, Math.round(naturalHeight));
  const limit = maxWidth > 0 ? maxWidth : width;

  if (width <= limit) {
    return { width, height, scaleFactor: 1 };
  }

  const outputWidth = limit;
  const outputHeight = Math.max(1, Math.round((height / width) * outputWidth));
  return {
    width: outputWidth,
    height: outputHeight,
    scaleFactor: width / outputWidth,
  };
}

/** Compile a user-supplied regex filter; throws `InvalidPatternError`. */
export function compilePattern(pattern: string | undefined): RegExp | undefined {
  if (pattern === undefined || pattern === '') {
    return undefined;
  }
  try {
    return new RegExp(pattern, 'i');
  } catch {
    throw new InvalidPatternError(pattern);
  }
}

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

function remoteObjectText(value: unknown): string {
  const object = asRecord(value);
  if (object === undefined) {
    return String(value);
  }
  const type = asString(object['type']);
  if (type === 'undefined') {
    return 'undefined';
  }
  if (type === 'string') {
    return asString(object['value']) ?? '';
  }
  const remoteValue = object['value'];
  if (remoteValue !== undefined) {
    try {
      return JSON.stringify(remoteValue);
    } catch {
      return String(remoteValue);
    }
  }
  const unserializable = asString(object['unserializableValue']);
  if (unserializable !== undefined) {
    return unserializable;
  }
  const description = asString(object['description']);
  if (description !== undefined) {
    return description;
  }
  const preview = asRecord(object['preview']);
  if (preview !== undefined) {
    const props = preview['properties'];
    if (Array.isArray(props)) {
      const pairs = props
        .map((entry) => asRecord(entry))
        .filter((entry): entry is Record<string, unknown> => entry !== undefined)
        .map((entry) => `${asString(entry['name']) ?? '?'}: ${String(entry['value'] ?? '')}`);
      return `{${pairs.join(', ')}}`;
    }
  }
  return type ?? 'unknown';
}

function truncate(text: string, max = 8000): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

// ---------------------------------------------------------------------------
// Minimal Chrome surface
// ---------------------------------------------------------------------------

interface DebuggeeLike {
  tabId?: number;
}

interface DebuggerApi {
  attach?(target: DebuggeeLike, requiredVersion?: string): Promise<void>;
  detach?(target: DebuggeeLike): Promise<void>;
  sendCommand?(
    target: DebuggeeLike,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown>;
  onEvent?: {
    addListener(listener: (source: DebuggeeLike, method: string, params?: object) => void): void;
    removeListener?(listener: (source: DebuggeeLike, method: string, params?: object) => void): void;
  };
  onDetach?: {
    addListener(listener: (source: DebuggeeLike, reason: string) => void): void;
    removeListener?(listener: (source: DebuggeeLike, reason: string) => void): void;
  };
}

interface ChromeLike {
  debugger?: DebuggerApi;
}

interface TabState {
  tabId: number;
  attached: boolean;
  lastActivity: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  console: ConsoleEntry[];
  network: NetworkEntry[];
  networkById: Map<string, NetworkEntry>;
  dialog?: DialogInfo;
  lastNetworkActivityAt: number;
}

interface CdpEventWaiter {
  tabId: number;
  method: string;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
  resolve: (params: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

/** A one-shot wait for a CDP event on one tab. `cancel` settles the promise. */
export interface CdpEventWait {
  promise: Promise<Record<string, unknown>>;
  cancel: () => void;
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

const CAPTURE_RETRY_MS = [1000, 4000];

export class CdpManager {
  readonly #chrome: ChromeLike;
  readonly #idleTimeoutMs: number;
  readonly #maxEntries: number;
  readonly #maxBodyBytes: number;
  readonly #now: () => number;
  readonly #logger: (message: string) => void;
  readonly #tabs = new Map<number, TabState>();
  readonly #attachPromises = new Map<number, Promise<void>>();
  readonly #eventWaiters = new Set<CdpEventWaiter>();
  readonly #dialogListeners = new Set<(tabId: number, dialog: DialogInfo) => void>();
  #listenersAttached = false;

  constructor(options: CdpManagerOptions = {}) {
    this.#chrome =
      (options.chromeApi as ChromeLike | undefined) ??
      (globalThis as { chrome?: ChromeLike }).chrome ??
      {};
    this.#idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.#maxEntries = options.maxBufferEntries ?? DEFAULT_BUFFER_ENTRIES;
    this.#maxBodyBytes = options.maxResponseBodyBytes ?? MAX_RESPONSE_BODY_BYTES;
    this.#now = options.now ?? Date.now;
    this.#logger =
      options.logger ?? ((message: string): void => void console.warn(`[tabpilot] ${message}`));
  }

  isAttached(tabId: number): boolean {
    return this.#tabs.get(tabId)?.attached ?? false;
  }

  attachedTabIds(): number[] {
    return [...this.#tabs.values()].filter((state) => state.attached).map((state) => state.tabId);
  }

  /** Attach, enable domains, and start the idle timer. Idempotent. */
  async attach(tabId: number): Promise<void> {
    const state = this.#state(tabId);
    if (state.attached) {
      this.#touch(state);
      return;
    }

    const existing = this.#attachPromises.get(tabId);
    if (existing !== undefined) {
      await existing;
      return;
    }

    const promise = this.#doAttach(tabId);
    this.#attachPromises.set(tabId, promise);
    try {
      await promise;
    } finally {
      this.#attachPromises.delete(tabId);
    }
  }

  async detach(tabId: number): Promise<void> {
    const state = this.#tabs.get(tabId);
    if (state === undefined) {
      return;
    }
    this.#clearIdleTimer(state);
    if (!state.attached) {
      return;
    }
    state.attached = false;
    const debuggerApi = this.#debugger();
    try {
      await debuggerApi?.detach?.({ tabId });
    } catch (cause) {
      this.#logger(`detach(${tabId}) failed: ${messageOf(cause)}`);
    }
  }

  /** Kill switch: detach every tab, keep the buffers. */
  async detachAll(): Promise<void> {
    const attached = this.attachedTabIds();
    await Promise.allSettled(attached.map((tabId) => this.detach(tabId)));
  }

  /** Send a CDP command, attaching first and resetting the idle timer. */
  async sendCommand(
    tabId: number,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    await this.attach(tabId);
    const state = this.#state(tabId);
    this.#touch(state);
    try {
      return await this.#rawSend(tabId, method, params);
    } catch (cause) {
      throw new CdpError(`${method} failed — ${messageOf(cause)}`);
    }
  }

  /**
   * Chrome never answers a capture that arrives while it swaps pages, so ask
   * again and take the first answer. A slow capture can still win.
   */
  async captureScreenshot(tabId: number, params: Record<string, unknown>): Promise<unknown> {
    const timers: ReturnType<typeof setTimeout>[] = [];
    const ask = (): Promise<unknown> =>
      this.sendCommand(tabId, 'Page.captureScreenshot', params);
    try {
      return await new Promise<unknown>((resolve, reject) => {
        ask().then(resolve, reject);
        for (const wait of CAPTURE_RETRY_MS) {
          timers.push(setTimeout(() => void ask().then(resolve, reject), wait));
        }
      });
    } finally {
      timers.forEach(clearTimeout);
    }
  }

  // -- console / network ----------------------------------------------------

  getConsole(tabId: number, query: ConsoleQuery = {}): ConsoleEntry[] {
    const state = this.#tabs.get(tabId);
    if (state === undefined) {
      return [];
    }
    const pattern = compilePattern(query.pattern);
    const level = query.level?.toLowerCase();
    const limit = query.limit ?? this.#maxEntries;

    const matches = state.console.filter((entry) => {
      if (level !== undefined && !levelMatches(entry.level, level)) {
        return false;
      }
      return pattern === undefined || pattern.test(entry.text);
    });
    return matches.slice(Math.max(0, matches.length - limit));
  }

  async getNetwork(tabId: number, query: NetworkQuery = {}): Promise<NetworkEntry[]> {
    const state = this.#tabs.get(tabId);
    if (state === undefined) {
      return [];
    }
    const pattern = compilePattern(query.pattern);
    const limit = query.limit ?? this.#maxEntries;
    const matches = state.network.filter(
      (entry) => pattern === undefined || pattern.test(entry.url),
    );
    const selected = matches.slice(Math.max(0, matches.length - limit));

    if (query.includeBody !== true) {
      return selected.map((entry) => Object.assign({}, entry));
    }

    return Promise.all(
      selected.map(async (entry) => {
        const copy: NetworkEntry = Object.assign({}, entry);
        try {
          const body = await this.sendCommand(tabId, 'Network.getResponseBody', {
            requestId: entry.requestId,
          });
          const record = asRecord(body);
          if (record !== undefined) {
            const text = asString(record['body']);
            if (text !== undefined) {
              copy.body = text.length > this.#maxBodyBytes ? text.slice(0, this.#maxBodyBytes) : text;
            }
          }
        } catch {
          // The response was evicted from Chrome's cache; the entry is still useful.
        }
        return copy;
      }),
    );
  }

  /** Timestamp of the last network event for a tab (`0` when none). */
  lastNetworkActivityAt(tabId: number): number {
    return this.#tabs.get(tabId)?.lastNetworkActivityAt ?? 0;
  }

  /**
   * Resolve on the next `method` event for `tabId`. Attaches first so the
   * debugger listener is installed. Call `cancel` when the caller moves on
   * before the event arrives.
   */
  async waitForEvent(tabId: number, method: string, timeoutMs: number): Promise<CdpEventWait> {
    await this.attach(tabId);

    let resolveWait!: (params: Record<string, unknown>) => void;
    let rejectWait!: (error: Error) => void;
    const promise = new Promise<Record<string, unknown>>((resolve, reject) => {
      resolveWait = resolve;
      rejectWait = reject;
    });
    // `cancel` rejects without a listener when the caller has already failed
    // another way. This handler keeps that rejection from going unhandled;
    // `await promise` still observes it.
    promise.catch(() => undefined);

    const waiter: CdpEventWaiter = {
      tabId,
      method,
      settled: false,
      timer: 0 as unknown as ReturnType<typeof setTimeout>,
      resolve: resolveWait,
      reject: rejectWait,
    };
    waiter.timer = setTimeout(() => {
      this.#settleWaiter(waiter, () => {
        rejectWait(new CdpError(`timed out waiting for ${method}`));
      });
    }, timeoutMs);
    (waiter.timer as unknown as { unref?: () => void }).unref?.();
    this.#eventWaiters.add(waiter);

    return {
      promise,
      cancel: () => {
        this.#settleWaiter(waiter, () => {
          rejectWait(new CdpError(`cancelled wait for ${method}`));
        });
      },
    };
  }

  // -- dialogs --------------------------------------------------------------

  getDialog(tabId: number): DialogInfo {
    const dialog = this.#tabs.get(tabId)?.dialog;
    return dialog === undefined ? { open: false } : { ...dialog };
  }

  /** Call `listener` whenever a page opens a dialog. Returns how to stop. */
  onDialog(listener: (tabId: number, dialog: DialogInfo) => void): () => void {
    this.#dialogListeners.add(listener);
    return () => void this.#dialogListeners.delete(listener);
  }

  async handleDialog(tabId: number, accept: boolean, promptText?: string): Promise<DialogInfo> {
    const params: Record<string, unknown> = { accept };
    if (promptText !== undefined && promptText !== '') {
      params['promptText'] = promptText;
    }
    const handled = this.#tabs.get(tabId)?.dialog;
    await this.sendCommand(tabId, 'Page.handleJavaScriptDialog', params);
    const state = this.#tabs.get(tabId);
    // The page may have opened another dialog straight away; keep that one.
    if (state !== undefined && state.dialog === handled) {
      state.dialog = { open: false };
    }
    return { open: false };
  }

  /** Stop all timers (service-worker teardown and tests). */
  dispose(): void {
    for (const state of this.#tabs.values()) {
      this.#clearIdleTimer(state);
    }
    for (const waiter of this.#eventWaiters) {
      this.#settleWaiter(waiter, () => {
        waiter.reject(new CdpError(`cancelled wait for ${waiter.method}`));
      });
    }
  }

  // -- internals ------------------------------------------------------------

  #debugger(): DebuggerApi | undefined {
    return this.#chrome.debugger;
  }

  #state(tabId: number): TabState {
    let state = this.#tabs.get(tabId);
    if (state === undefined) {
      state = {
        tabId,
        attached: false,
        lastActivity: this.#now(),
        console: [],
        network: [],
        networkById: new Map<string, NetworkEntry>(),
        lastNetworkActivityAt: 0,
      };
      this.#tabs.set(tabId, state);
    }
    return state;
  }

  async #doAttach(tabId: number): Promise<void> {
    const debuggerApi = this.#debugger();
    if (debuggerApi?.attach === undefined || debuggerApi.sendCommand === undefined) {
      throw new CdpError('chrome.debugger is unavailable — reload the extension');
    }

    try {
      await debuggerApi.attach({ tabId }, '1.3');
    } catch (cause) {
      const message = messageOf(cause);
      // Chrome reports a second attach from a previous service-worker life.
      if (!/already attached/i.test(message)) {
        throw new CdpError(`attach(${tabId}) failed — ${message}`);
      }
    }

    const state = this.#state(tabId);
    state.attached = true;
    this.#ensureListeners();

    await Promise.all(
      ['Page.enable', 'Runtime.enable', 'Network.enable', 'DOM.enable'].map((method) =>
        this.#rawSend(tabId, method, {}).catch((cause: unknown) => {
          this.#logger(`${method} failed on tab ${tabId}: ${messageOf(cause)}`);
        }),
      ),
    );

    // Chrome holds back mouse input in a tab it is not drawing: clicks took
    // seconds and scrolling never finished. This keeps background tabs usable.
    await this.#rawSend(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(
      (cause: unknown) => this.#logger(`focus emulation failed on tab ${tabId}: ${messageOf(cause)}`),
    );

    // Cross-origin iframes: auto-attach child targets as flat sessions so
    // their console/network events arrive on the parent target id.
    try {
      await this.#rawSend(tabId, 'Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
    } catch (cause) {
      this.#logger(`Target.setAutoAttach failed on tab ${tabId}: ${messageOf(cause)}`);
    }

    this.#touch(state);
  }

  async #rawSend(
    tabId: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const debuggerApi = this.#debugger();
    if (debuggerApi?.sendCommand === undefined) {
      throw new CdpError('chrome.debugger is unavailable — reload the extension');
    }
    return debuggerApi.sendCommand({ tabId }, method, params);
  }

  #ensureListeners(): void {
    if (this.#listenersAttached) {
      return;
    }
    const debuggerApi = this.#debugger();
    if (debuggerApi?.onEvent === undefined) {
      return;
    }
    this.#listenersAttached = true;

    debuggerApi.onEvent.addListener((source, method, params) => {
      const tabId = source.tabId;
      if (typeof tabId !== 'number') {
        return;
      }
      this.#handleEvent(tabId, method, asRecord(params));
    });

    debuggerApi.onDetach?.addListener((source, reason) => {
      const tabId = source.tabId;
      if (typeof tabId !== 'number') {
        return;
      }
      const state = this.#tabs.get(tabId);
      if (state !== undefined) {
        state.attached = false;
        this.#clearIdleTimer(state);
      }
      if (reason !== 'target_closed') {
        this.#logger(`debugger detached from tab ${tabId}: ${reason}`);
      }
    });
  }

  #handleEvent(tabId: number, method: string, params: Record<string, unknown> | undefined): void {
    if (params === undefined) {
      this.#notifyWaiters(tabId, method, {});
      return;
    }
    const state = this.#state(tabId);
    state.lastActivity = this.#now();

    switch (method) {
      case 'Runtime.consoleAPICalled': {
        this.#pushConsole(state, params);
        break;
      }
      case 'Runtime.exceptionThrown': {
        this.#pushException(state, params);
        break;
      }
      case 'Network.requestWillBeSent': {
        this.#onRequest(state, params);
        break;
      }
      case 'Network.responseReceived': {
        this.#onResponse(state, params);
        break;
      }
      case 'Network.loadingFailed': {
        this.#onLoadingFailed(state, params);
        break;
      }
      case 'Page.javascriptDialogOpening': {
        state.dialog = {
          open: true,
          type: asString(params['type']) ?? 'alert',
          message: asString(params['message']) ?? '',
          defaultPrompt: asString(params['defaultPrompt']),
        };
        for (const listener of this.#dialogListeners) listener(tabId, { ...state.dialog });
        break;
      }
      case 'Page.javascriptDialogClosed': {
        state.dialog = { open: false };
        break;
      }
      default:
        break;
    }

    this.#notifyWaiters(tabId, method, params);
  }

  #notifyWaiters(tabId: number, method: string, params: Record<string, unknown>): void {
    for (const waiter of this.#eventWaiters) {
      if (waiter.tabId === tabId && waiter.method === method) {
        this.#settleWaiter(waiter, () => {
          waiter.resolve(params);
        });
      }
    }
  }

  #settleWaiter(waiter: CdpEventWaiter, settle: () => void): void {
    if (waiter.settled) {
      return;
    }
    waiter.settled = true;
    clearTimeout(waiter.timer);
    this.#eventWaiters.delete(waiter);
    settle();
  }

  #pushConsole(state: TabState, params: Record<string, unknown>): void {
    const level = asString(params['type']) ?? 'log';
    const args = params['args'];
    const text = Array.isArray(args) ? args.map((arg) => remoteObjectText(arg)).join(' ') : '';
    const timestamp = asNumber(params['timestamp']);
    const entry: ConsoleEntry = {
      level,
      text: truncate(text),
      ts: timestamp === undefined ? this.#now() : Math.round(timestamp),
    };
    const url = asString(params['url']);
    if (url !== undefined) {
      entry.url = url;
    }
    this.#pushRing(state.console, entry);
  }

  #pushException(state: TabState, params: Record<string, unknown>): void {
    const details = asRecord(params['exceptionDetails']);
    if (details === undefined) {
      return;
    }
    const text = asString(details['text']) ?? 'Uncaught exception';
    const exception = asRecord(details['exception']);
    const description = exception === undefined ? undefined : asString(exception['description']);
    const timestamp = asNumber(params['timestamp']);
    const entry: ConsoleEntry = {
      level: 'error',
      text: truncate(description === undefined ? text : `${text}: ${description}`),
      ts: timestamp === undefined ? this.#now() : Math.round(timestamp),
    };
    const url = asString(details['url']);
    if (url !== undefined) {
      entry.url = url;
    }
    this.#pushRing(state.console, entry);
  }

  #onRequest(state: TabState, params: Record<string, unknown>): void {
    const requestId = asString(params['requestId']);
    const request = asRecord(params['request']);
    if (requestId === undefined || request === undefined) {
      return;
    }
    const entry: NetworkEntry = {
      requestId,
      url: asString(request['url']) ?? '',
      method: asString(request['method']) ?? 'GET',
      status: 0,
      type: asString(params['type']) ?? 'Other',
      timingMs: 0,
      startedAt: this.#now(),
    };
    this.#pushNetwork(state, entry);
  }

  #onResponse(state: TabState, params: Record<string, unknown>): void {
    const requestId = asString(params['requestId']);
    const response = asRecord(params['response']);
    if (requestId === undefined || response === undefined) {
      return;
    }
    const entry = state.networkById.get(requestId);
    if (entry === undefined) {
      return;
    }
    entry.status = asNumber(response['status']) ?? 0;
    entry.type = asString(params['type']) ?? entry.type;
    entry.timingMs = Math.max(0, this.#now() - entry.startedAt);
    state.lastNetworkActivityAt = this.#now();
  }

  #onLoadingFailed(state: TabState, params: Record<string, unknown>): void {
    const requestId = asString(params['requestId']);
    if (requestId === undefined) {
      return;
    }
    const entry = state.networkById.get(requestId);
    if (entry === undefined) {
      return;
    }
    entry.failed = true;
    entry.errorText = asString(params['errorText']);
    entry.timingMs = Math.max(0, this.#now() - entry.startedAt);
    state.lastNetworkActivityAt = this.#now();
  }

  #pushNetwork(state: TabState, entry: NetworkEntry): void {
    const index = state.network.findIndex((item) => item.requestId === entry.requestId);
    if (index !== -1) {
      state.network[index] = entry;
      state.networkById.set(entry.requestId, entry);
      return;
    }

    state.networkById.set(entry.requestId, entry);
    state.network.push(entry);
    while (state.network.length > this.#maxEntries) {
      const evicted = state.network.shift();
      if (evicted !== undefined && state.networkById.get(evicted.requestId) === evicted) {
        state.networkById.delete(evicted.requestId);
      }
    }
    state.lastNetworkActivityAt = entry.startedAt;
  }

  #pushRing<T>(buffer: T[], entry: T): void {
    buffer.push(entry);
    while (buffer.length > this.#maxEntries) {
      buffer.shift();
    }
  }

  #touch(state: TabState): void {
    state.lastActivity = this.#now();
    if (!state.attached) {
      return;
    }
    this.#clearIdleTimer(state);
    if (this.#idleTimeoutMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      state.idleTimer = undefined;
      // Without the debugger nobody could answer the dialog any more.
      if (state.dialog?.open === true) this.#touch(state);
      else void this.detach(state.tabId);
    }, this.#idleTimeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    state.idleTimer = timer;
  }

  #clearIdleTimer(state: TabState): void {
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }
  }
}

function levelMatches(entryLevel: string, wanted: string): boolean {
  const actual = entryLevel.toLowerCase();
  if (actual === wanted) {
    return true;
  }
  if (wanted === 'warn') {
    return actual === 'warning';
  }
  if (wanted === 'warning') {
    return actual === 'warn';
  }
  return false;
}
