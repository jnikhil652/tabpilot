/**
 * Stable, per-profile browser identity.
 *
 * Every extension profile owns an immutable `browserId` in
 * `chrome.storage.local`. The id is generated once, on first run, in the form
 * `br_profile_<uuid>`, and never derived from the browser, the OS user or the
 * optional display alias. Renaming the alias, restarting the service worker or
 * reconnecting the native port leaves it untouched.
 *
 * The alias is user-facing only. It is trimmed and validated with
 * `BrowserAliasSchema` from `@tabpilot/protocol`; an empty value means "clear".
 * `chrome.storage.local` is already scoped to one browser profile, so two
 * profiles may deliberately share an alias — the daemon refuses to guess when
 * a selector matches more than one connected profile.
 *
 * Reads are serialized through one cached promise, and writes go through a
 * small queue, so concurrent `load()` / `setAlias()` calls always observe and
 * keep the same id.
 */

import { BrowserAliasSchema } from '@tabpilot/protocol';

export const BROWSER_ID_STORAGE_KEY = 'tabpilot.browserId';
export const BROWSER_ALIAS_STORAGE_KEY = 'tabpilot.browserAlias';
export const BROWSER_ID_PREFIX = 'br_profile_';

const BROWSER_ID_PATTERN =
  /^br_profile_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface BrowserIdentityStorage {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove?(keys: string | string[]): Promise<void>;
}

export interface BrowserIdentity {
  browserId: string;
  browserAlias?: string;
}

export interface BrowserIdentitySnapshot {
  /** True once storage has been read (or an in-memory fallback was chosen). */
  loaded: boolean;
  browserId?: string;
  browserAlias?: string;
  /** Last storage failure, reported through the panel state instead of thrown. */
  error?: string;
}

export interface BrowserIdentityStoreOptions {
  storage?: BrowserIdentityStorage;
  logger?: (message: string) => void;
}

/** A storage or validation failure the caller may show to the user. */
export class BrowserIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BrowserIdentityError';
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function fallbackUuid(): string {
  const bytes = new Uint8Array(16);
  const cryptoApi = globalThis.crypto as
    | { getRandomValues?: (array: Uint8Array) => Uint8Array }
    | undefined;
  if (cryptoApi?.getRandomValues !== undefined) {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A new random id in the documented `br_profile_<uuid>` shape. */
export function generateBrowserId(): string {
  const cryptoApi = globalThis.crypto as { randomUUID?: () => string } | undefined;
  const uuid = cryptoApi?.randomUUID?.() ?? fallbackUuid();
  return `${BROWSER_ID_PREFIX}${uuid}`;
}

export function isBrowserId(value: unknown): value is string {
  return typeof value === 'string' && BROWSER_ID_PATTERN.test(value);
}

function parseStoredAlias(value: unknown): string | undefined {
  const parsed = BrowserAliasSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export class BrowserIdentityStore {
  readonly #storage?: BrowserIdentityStorage;
  readonly #logger: (message: string) => void;

  #loadPromise?: Promise<BrowserIdentity>;
  #identity?: BrowserIdentity;
  #error?: string;
  #writes: Promise<unknown> = Promise.resolve();

  constructor(options: BrowserIdentityStoreOptions = {}) {
    this.#storage = options.storage;
    this.#logger =
      options.logger ?? ((message: string): void => void console.warn(`[tabpilot] ${message}`));
  }

  /**
   * Read the identity once. Concurrent callers share the same promise, so the
   * id is generated and written exactly once per service-worker lifetime.
   */
  load(): Promise<BrowserIdentity> {
    this.#loadPromise ??= this.#loadOnce();
    return this.#loadPromise;
  }

  get current(): BrowserIdentity | undefined {
    return this.#identity === undefined ? undefined : { ...this.#identity };
  }

  snapshot(): BrowserIdentitySnapshot {
    const identity = this.#identity;
    return {
      loaded: identity !== undefined,
      ...(identity === undefined ? {} : { browserId: identity.browserId }),
      ...(identity?.browserAlias === undefined ? {} : { browserAlias: identity.browserAlias }),
      ...(this.#error === undefined ? {} : { error: this.#error }),
    };
  }

  /**
   * Set or clear the alias after the id is loaded. An empty string or `null`
   * clears it. The immutable id never changes.
   */
  setAlias(value: string | null | undefined): Promise<BrowserIdentity> {
    return this.#enqueue(async (): Promise<BrowserIdentity> => {
      const identity = await this.load();
      const normalized = typeof value === 'string' ? value.trim() : '';
      let alias: string | undefined;
      if (normalized !== '') {
        const parsed = BrowserAliasSchema.safeParse(normalized);
        if (!parsed.success) {
          throw new BrowserIdentityError(
            parsed.error.issues[0]?.message ??
              'browser alias must be 1–64 letters, digits, hyphens or underscores',
          );
        }
        alias = parsed.data;
      }

      const storage = this.#storage;
      if (storage === undefined) {
        throw new BrowserIdentityError(
          'extension storage is unavailable; the browser alias cannot be saved',
        );
      }

      try {
        if (alias === undefined) {
          if (storage.remove !== undefined) {
            await storage.remove(BROWSER_ALIAS_STORAGE_KEY);
          } else {
            await storage.set({ [BROWSER_ALIAS_STORAGE_KEY]: null });
          }
        } else {
          await storage.set({ [BROWSER_ALIAS_STORAGE_KEY]: alias });
        }
        if (this.#error?.startsWith('cannot save the browser alias') === true) {
          this.#error = undefined;
        }
      } catch (cause) {
        this.#error = `cannot save the browser alias: ${messageOf(cause)}`;
        this.#logger(this.#error);
        throw new BrowserIdentityError(this.#error);
      }

      this.#identity = {
        browserId: identity.browserId,
        ...(alias === undefined ? {} : { browserAlias: alias }),
      };
      return { ...this.#identity };
    });
  }

  async #loadOnce(): Promise<BrowserIdentity> {
    if (this.#storage === undefined) {
      this.#error = 'extension storage is unavailable; the browser id is in-memory only';
      this.#logger(this.#error);
      this.#identity = { browserId: generateBrowserId() };
      return { ...this.#identity };
    }

    try {
      const raw = await this.#storage.get([
        BROWSER_ID_STORAGE_KEY,
        BROWSER_ALIAS_STORAGE_KEY,
      ]);
      let browserId = isBrowserId(raw[BROWSER_ID_STORAGE_KEY])
        ? raw[BROWSER_ID_STORAGE_KEY]
        : undefined;
      if (browserId === undefined) {
        browserId = generateBrowserId();
        await this.#storage.set({ [BROWSER_ID_STORAGE_KEY]: browserId });
      }
      const browserAlias = parseStoredAlias(raw[BROWSER_ALIAS_STORAGE_KEY]);
      this.#identity = {
        browserId,
        ...(browserAlias === undefined ? {} : { browserAlias }),
      };
      return { ...this.#identity };
    } catch (cause) {
      // Keep the extension usable: a random in-memory id is still not the
      // shared "default identity", and the failure is visible in the panel.
      this.#error = `cannot read the browser profile identity: ${messageOf(cause)}`;
      this.#logger(this.#error);
      this.#identity = { browserId: generateBrowserId() };
      return { ...this.#identity };
    }
  }

  #enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.#writes.then(work, work);
    this.#writes = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
