/**
 * Records what the user does by hand in one tab, so it can become a saved flow.
 *
 * Only which element was used is reported. Values are never read. Synthetic
 * events are ignored, so a page cannot add steps of its own.
 */

import type { JournalTarget } from '@tabpilot/protocol';

import { getAccessibleName, getRole } from './a11y-tree';
import { findExactElements, GENERIC_ROLE } from './find';
import { refRegistry, type RefRegistry } from './refs';

export interface RecordedAction {
  tool: 'click' | 'form_input' | 'key';
  url: string;
  /** Missing when the element cannot be found again, for example in a frame. */
  target?: JournalTarget;
}

const CLICKABLE =
  'a[href], button, summary, input, select, textarea, label, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"]';
const CLICK_INPUTS = new Set(['button', 'submit', 'reset', 'image', 'checkbox', 'radio']);

/** Same limit as a saved flow target. */
const MAX_TARGET_NAME = 160;

/** Roles that name one control or cell. Others are containers around it. */
const POINTER_ROLES = new Set([
  'columnheader', 'rowheader', 'cell', 'gridcell', 'listitem', 'treeitem', 'heading', 'img', 'group',
]);

export function describeElement(el: Element, registry: RefRegistry = refRegistry): JournalTarget {
  const name = getAccessibleName(el);
  const usable = name.length <= MAX_TARGET_NAME;
  const role = getRole(el) ?? (name !== '' && usable ? GENERIC_ROLE : '');
  const href = el.tagName === 'A' ? (el as HTMLAnchorElement).href : '';
  const matches =
    role === '' || !usable ? [] : findExactElements(el.ownerDocument, role, name, registry);
  const place = matches.findIndex((match) => {
    const found = registry.resolve(match.ref);
    return found === el || (role === GENERIC_ROLE && found !== null && el.contains(found));
  });
  const unique = name !== '' && matches.length === 1;
  return {
    role,
    // Longer names are the text of a whole container, which no flow can target.
    name: usable ? name : `${name.slice(0, MAX_TARGET_NAME - 1)}…`,
    unique,
    ...(unique || place < 0 ? {} : { nth: place + 1 }),
    ...(/^https?:/.test(href) ? { href } : {}),
  };
}

/** What to call a clicked element that is not a standard control. */
export function pointerTarget(source: Element, isPointer: (el: Element) => boolean): Element {
  // The cursor is inherited, so every ancestor up to the clickable one has it.
  for (let el: Element | null = source; el !== null && isPointer(el); el = el.parentElement) {
    if (POINTER_ROLES.has(getRole(el) ?? '') && getAccessibleName(el) !== '') return el;
  }
  for (let el: Element | null = source; el !== null && isPointer(el); el = el.parentElement) {
    if (getAccessibleName(el) !== '') return el;
  }
  return source;
}

export class Recorder {
  readonly #doc: Document;
  readonly #report: (action: RecordedAction) => void;
  #stop: AbortController | undefined;
  #badge: HTMLElement | undefined;
  #edited = new WeakSet<Element>();

  constructor(doc: Document, report: (action: RecordedAction) => void) {
    this.#doc = doc;
    this.#report = report;
  }

  /** Safe to call again: each page load asks for it. */
  start(): void {
    if (this.#stop === undefined) {
      this.#stop = new AbortController();
      const options = { capture: true, passive: true, signal: this.#stop.signal };
      const view = this.#doc.defaultView ?? window;
      // On the window, so a page that stops its own events cannot hide an action.
      view.addEventListener('click', (event) => this.#onClick(event), options);
      view.addEventListener('change', (event) => this.#onChange(event), options);
      view.addEventListener('input', (event) => this.#onInput(event), options);
      view.addEventListener('submit', (event) => this.#onSubmit(event), options);
    }
    this.#showBadge();
  }

  stop(): void {
    this.#stop?.abort();
    this.#stop = undefined;
    this.#badge?.remove();
    this.#badge = undefined;
    this.#edited = new WeakSet();
  }

  #send(tool: RecordedAction['tool'], el?: Element): void {
    const view = this.#doc.defaultView ?? window;
    // Flows act on the top page only, so an element in a frame has no target.
    const usable = el !== undefined && view === view.top && el.getRootNode() === this.#doc;
    this.#report({
      tool,
      url: this.#doc.location.href,
      ...(usable ? { target: describeElement(el) } : {}),
    });
  }

  #source(event: Event): Element | undefined {
    const first = event.composedPath()[0];
    return event.isTrusted && first instanceof Element ? first : undefined;
  }

  #onClick(event: Event): void {
    const source = this.#source(event);
    if (source === undefined) return;
    const el = source.closest(CLICKABLE);
    if (el === null) {
      // A clickable element without a role. Ordinary page clicks are ignored.
      const view = this.#doc.defaultView ?? window;
      const isPointer = (node: Element): boolean => view.getComputedStyle(node).cursor === 'pointer';
      if (isPointer(source)) this.#send('click', pointerTarget(source, isPointer));
      return;
    }
    if (el instanceof HTMLLabelElement) return; // The browser also clicks its control.
    if (el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) return;
    if (el instanceof HTMLInputElement && !CLICK_INPUTS.has(el.type)) return;
    this.#send('click', el);
  }

  #onChange(event: Event): void {
    const el = this.#source(event);
    if (el instanceof HTMLInputElement) {
      if (CLICK_INPUTS.has(el.type)) return; // Already recorded as a click.
      if (el.type === 'file') this.#send('form_input');
      else this.#send('form_input', el);
    } else if (el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) {
      this.#send('form_input', el);
    }
  }

  /** Rich text editors send no `change` event. One entry per editor is enough. */
  #onInput(event: Event): void {
    const editor = this.#source(event)?.closest('[contenteditable=""], [contenteditable="true"]');
    if (editor === null || editor === undefined || this.#edited.has(editor)) return;
    this.#edited.add(editor);
    this.#send('form_input', editor);
  }

  /** Enter in a form without a submit button leaves no click to record. */
  #onSubmit(event: Event): void {
    if (event.isTrusted && (event as SubmitEvent).submitter === null) this.#send('key');
  }

  #showBadge(): void {
    const view = this.#doc.defaultView ?? window;
    if (view !== view.top || this.#badge?.isConnected === true) return;
    if (this.#doc.documentElement === null) return;
    const host = this.#doc.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText =
      'all:initial;position:fixed;bottom:16px;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none';
    const label = this.#doc.createElement('div');
    label.textContent = '● TabPilot is recording this tab';
    label.style.cssText =
      'font:600 13px system-ui,sans-serif;color:#fff;background:#b3261e;padding:6px 12px;border-radius:999px;box-shadow:0 2px 8px rgba(0,0,0,.3)';
    host.attachShadow({ mode: 'closed' }).append(label);
    this.#doc.documentElement.append(host);
    this.#badge = host;
  }
}
