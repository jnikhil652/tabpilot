/**
 * Recording by hand: one tab at a time, started and stopped by the user in the
 * side panel. Actions go to the local daemon, which keeps them with the runs.
 */

import { JournalTargetSchema, type RecordedActionPayload } from '@tabpilot/protocol';

const STORAGE_KEY = 'tabpilot.recording';

export interface RecordingState {
  id: string;
  tabId: number;
  count: number;
}

interface NavigationDetails {
  tabId: number;
  frameId: number;
  url: string;
  transitionType?: string;
  transitionQualifiers?: string[];
}
interface Listenable<T extends unknown[]> {
  addListener(listener: (...args: T) => void): void;
}
interface ChromeLike {
  storage?: {
    session?: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(key: string): Promise<void>;
    };
  };
  tabs?: {
    get?(tabId: number): Promise<{ url?: string }>;
    sendMessage?(tabId: number, message: unknown): Promise<unknown>;
    onRemoved?: Listenable<[number]>;
  };
  webNavigation?: {
    onCommitted?: Listenable<[NavigationDetails]>;
    onDOMContentLoaded?: Listenable<[NavigationDetails]>;
  };
  action?: {
    setBadgeText?(details: { text: string }): Promise<void>;
    setBadgeBackgroundColor?(details: { color: string }): Promise<void>;
  };
}

/** Address bar, bookmark and reload. Links and forms follow from a recorded click. */
const BY_HAND = new Set(['typed', 'generated', 'auto_bookmark', 'keyword', 'reload']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class RecordingManager {
  readonly #chrome: ChromeLike;
  readonly #emit: (action: RecordedActionPayload) => void;
  readonly #onChange: (state: RecordingState | undefined) => void;
  readonly #now: () => Date;
  #state: RecordingState | undefined;
  readonly #loaded: Promise<void>;

  constructor(options: {
    chromeApi: unknown;
    emit: (action: RecordedActionPayload) => void;
    onChange: (state: RecordingState | undefined) => void;
    now?: () => Date;
  }) {
    this.#chrome = (options.chromeApi as ChromeLike | undefined) ?? {};
    this.#emit = options.emit;
    this.#onChange = options.onChange;
    this.#now = options.now ?? ((): Date => new Date());
    this.#loaded = this.#restore();

    this.#chrome.tabs?.onRemoved?.addListener((tabId) => {
      void this.#whenRecording(tabId, () => this.stop());
    });
    this.#chrome.webNavigation?.onCommitted?.addListener((details) => {
      void this.#whenRecording(details.tabId, () => this.#navigated(details));
    });
    this.#chrome.webNavigation?.onDOMContentLoaded?.addListener((details) => {
      void this.#whenRecording(details.tabId, () => this.#tell('record_start'));
    });
  }

  async current(): Promise<RecordingState | undefined> {
    await this.#loaded;
    return this.#state;
  }

  async start(tabId: number): Promise<RecordingState> {
    await this.#loaded;
    if (this.#state !== undefined) throw new Error('a recording is already running');
    const stamp = this.#now().toISOString().replace(/\D/g, '').slice(0, 14);
    this.#state = { id: `rec_${stamp.slice(0, 8)}_${stamp.slice(8)}`, tabId, count: 0 };
    try {
      await this.#tell('record_start', true);
    } catch {
      this.#state = undefined;
      throw new Error('reload the page, then start recording');
    }
    await this.#save();
    return this.#state;
  }

  async stop(): Promise<RecordingState | undefined> {
    await this.#loaded;
    const ended = this.#state;
    if (ended === undefined) return undefined;
    await this.#tell('record_stop');
    try {
      const url = (await this.#chrome.tabs?.get?.(ended.tabId))?.url;
      if (url !== undefined)
        this.#emit({ recordingId: ended.id, tool: 'recording_end', url, args: {} });
    } catch {
      // The tab was closed.
    }
    this.#state = undefined;
    await this.#save();
    return ended;
  }

  /** One action from the content script. Other tabs are ignored. */
  async record(tabId: number | undefined, message: Record<string, unknown>): Promise<void> {
    const { tool, url } = message;
    if (tabId === undefined || typeof url !== 'string') return;
    if (tool !== 'click' && tool !== 'form_input' && tool !== 'key') return;
    const target = JournalTargetSchema.safeParse(message['target']);
    await this.#whenRecording(tabId, () =>
      this.#add({ tool, url, args: {}, ...(target.success ? { target: target.data } : {}) }),
    );
  }

  async #add(action: Omit<RecordedActionPayload, 'recordingId'>): Promise<void> {
    if (this.#state === undefined) return;
    this.#state = { ...this.#state, count: this.#state.count + 1 };
    this.#emit({ recordingId: this.#state.id, ...action });
    await this.#save();
  }

  async #navigated(details: NavigationDetails): Promise<void> {
    if (details.frameId !== 0) return;
    if (details.transitionQualifiers?.includes('forward_back') === true) {
      await this.#add({ tool: 'navigate', args: { direction: 'back' } });
    } else if (BY_HAND.has(details.transitionType ?? '')) {
      await this.#add({ tool: 'navigate', args: { url: details.url } });
    }
  }

  async #whenRecording(tabId: number, run: () => Promise<unknown>): Promise<void> {
    await this.#loaded;
    if (this.#state?.tabId === tabId) await run();
  }

  async #tell(type: 'record_start' | 'record_stop', strict = false): Promise<void> {
    if (this.#state === undefined) return;
    try {
      const reply = await this.#chrome.tabs?.sendMessage?.(this.#state.tabId, { type });
      if (strict && (!isRecord(reply) || reply['ok'] !== true)) throw new Error('no reply');
    } catch (cause) {
      if (strict) throw cause; // Otherwise the page is loading or gone.
    }
  }

  async #restore(): Promise<void> {
    try {
      const saved = (await this.#chrome.storage?.session?.get(STORAGE_KEY))?.[STORAGE_KEY];
      if (
        isRecord(saved) &&
        typeof saved['id'] === 'string' &&
        typeof saved['tabId'] === 'number' &&
        typeof saved['count'] === 'number'
      )
        this.#state = { id: saved['id'], tabId: saved['tabId'], count: saved['count'] };
    } catch {
      // No recording to restore.
    }
  }

  /** Chrome can stop this worker at any time, so the state lives in storage. */
  async #save(): Promise<void> {
    const state = this.#state;
    this.#onChange(state);
    try {
      if (state === undefined) await this.#chrome.storage?.session?.remove(STORAGE_KEY);
      else await this.#chrome.storage?.session?.set({ [STORAGE_KEY]: state });
      await this.#chrome.action?.setBadgeBackgroundColor?.({ color: '#b3261e' });
      await this.#chrome.action?.setBadgeText?.({ text: state === undefined ? '' : 'REC' });
    } catch {
      // The badge is only a hint; the page shows its own.
    }
  }
}
