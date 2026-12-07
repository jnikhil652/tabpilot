/**
 * Ref registry — `ref_N` ids minted by the content script for one tab.
 *
 * Refs are held as `WeakRef`s so a detached node can be garbage collected even
 * if an agent keeps a ref around, and the reverse map is a `WeakMap` so
 * repeated `read_page` / `find` calls in the same tab return the *same* ref for
 * an element the page has not replaced. That keeps an agent's ref from one
 * turn valid on the next.
 *
 * See `docs/PROTOCOL.md` §6 (`ref` values are only meaningful for the tab that
 * minted them) and `docs/PLAN.md` §2.
 */

export interface RefRegistryOptions {
  /** Prefix for generated ids. Defaults to `ref_`. */
  prefix?: string;
}

const DEFAULT_PREFIX = 'ref_';

export class RefRegistry {
  readonly #refs = new Map<string, WeakRef<Element>>();
  readonly #byElement = new WeakMap<Element, string>();
  readonly #prefix: string;
  #counter = 0;

  constructor(options: RefRegistryOptions = {}) {
    this.#prefix = options.prefix ?? DEFAULT_PREFIX;
  }

  /** Number of tracked refs, including ones whose node has since been GC'd. */
  get size(): number {
    return this.#refs.size;
  }

  /**
   * Allocate (or reuse) a ref for `el`. The same connected element always gets
   * the same id until `clear()` is called.
   */
  assign(el: Element): string {
    const existing = this.#byElement.get(el);
    if (existing !== undefined) {
      const held = this.#refs.get(existing);
      if (held?.deref() === el) {
        return existing;
      }
      // The element outlived its old ref (registry was cleared): re-mint.
      this.#refs.delete(existing);
    }

    this.#counter += 1;
    const ref = `${this.#prefix}${this.#counter}`;
    this.#refs.set(ref, new WeakRef(el));
    this.#byElement.set(el, ref);
    return ref;
  }

  /**
   * Resolve a ref to a live element. Returns `null` when the ref was never
   * minted, the element was garbage collected, or it is no longer connected to
   * the document (a re-render / navigation invalidated it).
   */
  resolve(ref: string): Element | null {
    const held = this.#refs.get(ref);
    if (held === undefined) {
      return null;
    }
    const el = held.deref();
    if (el === undefined) {
      this.#refs.delete(ref);
      return null;
    }
    if (!el.isConnected) {
      return null;
    }
    return el;
  }

  /** The ref currently assigned to `el`, or `null`. */
  refFor(el: Element): string | null {
    const ref = this.#byElement.get(el);
    if (ref === undefined) {
      return null;
    }
    return this.#refs.get(ref)?.deref() === el ? ref : null;
  }

  /** Drop every ref and restart numbering at `ref_1`. */
  clear(): void {
    this.#refs.clear();
    this.#counter = 0;
  }
}

/** Process-wide registry used by the content script and its debug handle. */
export const refRegistry = new RefRegistry();

declare global {
  interface Window {
    /** Debug handle: inspect live refs from the page console. */
    __tabpilotRefs?: RefRegistry;
  }
}

/** Expose the registry on `window.__tabpilotRefs` for debugging. */
export function attachDebugHandle(
  target: Window | undefined = typeof window === 'undefined' ? undefined : window,
): void {
  if (target !== undefined) {
    // oxlint-disable-next-line no-underscore-dangle -- public debug handle
    target.__tabpilotRefs = refRegistry;
  }
}

attachDebugHandle();
