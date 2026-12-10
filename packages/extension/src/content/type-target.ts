/**
 * Resolve the element `type` should write into.
 *
 * A ref often lands on a wrapper (YouTube's Posts composer is the usual case).
 * The editable node may be that element, the deepest editor inside it — including
 * one in an open shadow root — or, when no ref was given, whatever currently
 * holds the caret.
 */

export const TYPE_TARGET_ATTR = 'data-tabpilot-type-target';

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

export interface TypeTargetGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TypeTargetState extends TypeTargetGeometry {
  editable: boolean;
  focused: boolean;
  text: string;
  /** True when the editor is `<input type="password">`. Callers must not log `text`. */
  password: boolean;
  marker?: string;
  /** Why `editable` is false: the ref is stale, it isn't an editor, or nothing is focused. */
  reason?: 'missing' | 'not-editable' | 'unfocused';
}

let markerSequence = 0;

function isElement(value: Node | null): value is Element {
  return value !== null && value.nodeType === Node.ELEMENT_NODE;
}

/** `input` / `textarea` / `contenteditable` — a wrapper that is only `role=textbox` is not. */
export function isDirectEditor(el: Element): boolean {
  if (isDisabled(el)) {
    return false;
  }
  const tag = el.tagName;
  if (tag === 'TEXTAREA') {
    return !el.hasAttribute('readonly');
  }
  if (tag === 'INPUT') {
    if (el.hasAttribute('readonly')) {
      return false;
    }
    const type = (el.getAttribute('type') ?? 'text').trim().toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  return contentEditableValue(el) !== null;
}

/** Direct editor, or a `role=textbox` that may wrap one. */
export function isEditableTarget(el: Element): boolean {
  return isDirectEditor(el) || role(el) === 'textbox';
}

/**
 * The element itself when it is an input, textarea, or contenteditable.
 * Otherwise the deepest editable descendant, piercing open shadow roots.
 * A bare `role=textbox` with no editor inside is used as-is.
 */
export function resolveEditable(start: Element): Element | null {
  if (isDirectEditor(start)) {
    return start;
  }
  const descendant = deepestEditable(start);
  if (descendant !== null) {
    return descendant;
  }
  return isEditableTarget(start) ? start : null;
}

/** `document.activeElement`, following `shadowRoot.activeElement` to the innermost node. */
export function deepActiveElement(doc: Document): Element | null {
  let active: Element | null = doc.activeElement;
  const seen = new Set<Element>();
  while (active !== null && !seen.has(active)) {
    seen.add(active);
    const inner = active.shadowRoot?.activeElement ?? null;
    if (!isElement(inner) || inner === active) {
      break;
    }
    active = inner;
  }
  return active;
}

/** True when `active` is `target` or a descendant, including across open shadow roots. */
export function activeIsWithin(target: Element, active: Element | null): boolean {
  let current: Node | null = active;
  const seen = new Set<Node>();
  while (current !== null && !seen.has(current)) {
    if (current === target) {
      return true;
    }
    seen.add(current);
    if (current instanceof ShadowRoot) {
      current = current.host;
    } else {
      current = current.parentNode;
    }
  }
  return false;
}

export function readEditableText(el: Element): string {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    return el.value;
  }
  const html = el as HTMLElement;
  const text = el.textContent ?? '';
  if (typeof html.innerText === 'string' && (html.innerText !== '' || text === '')) {
    return html.innerText;
  }
  return text;
}

export function findTypeTarget(root: ParentNode, marker: string): Element | null {
  for (const el of root.querySelectorAll('*')) {
    if (el.getAttribute(TYPE_TARGET_ATTR) === marker) {
      return el;
    }
    if (el.shadowRoot !== null) {
      const inner = findTypeTarget(el.shadowRoot, marker);
      if (inner !== null) {
        return inner;
      }
    }
  }
  return null;
}

export function clearTypeTarget(root: ParentNode, marker: string): void {
  findTypeTarget(root, marker)?.removeAttribute(TYPE_TARGET_ATTR);
}

/**
 * Scroll, focus, and put the caret at the end of a ref's editor.
 * With no ref, describe the editor that already has the caret and leave it there.
 */
export function prepareTypeTarget(
  doc: Document,
  ref: string | undefined,
  resolve: (ref: string) => Element | null,
): TypeTargetState {
  const trimmed = ref?.trim();
  if (trimmed === undefined || trimmed === '') {
    const editor = editableFromFocus(doc);
    if (editor === null) {
      return emptyState('unfocused');
    }
    return describe(editor, doc, { focus: false, caret: false });
  }

  const start = resolve(trimmed);
  if (start === null) {
    return emptyState('missing');
  }
  const target = resolveEditable(start);
  if (target === null) {
    return emptyState('not-editable');
  }
  return describe(target, doc, { focus: true, caret: true });
}

/** Focus a marked editor again and put the caret at the end. */
export function focusTypeTarget(doc: Document, marker: string): TypeTargetState {
  const target = requireMarked(doc, marker);
  return describe(target, doc, { focus: true, caret: true });
}

export function readTypeTarget(doc: Document, marker: string): { text: string; focused: boolean } {
  const target = requireMarked(doc, marker);
  return {
    text: readEditableText(target),
    focused: activeIsWithin(target, deepActiveElement(doc)),
  };
}

/** Last-resort insert: `execCommand('insertText')`, then input and change events. */
export function execTypeText(doc: Document, marker: string, text: string): { text: string } {
  const target = requireMarked(doc, marker);
  focusElement(target);
  placeCaretAtEnd(target);
  try {
    doc.execCommand('insertText', false, text);
  } catch {
    // The command is missing in some documents; the events below still fire.
  }
  dispatchTypingEvents(target, text);
  return { text: readEditableText(target) };
}

function requireMarked(doc: Document, marker: string): Element {
  const target = findTypeTarget(doc, marker);
  if (target === null) {
    throw new Error('type target is gone');
  }
  return target;
}

function describe(
  target: Element,
  doc: Document,
  action: { focus: boolean; caret: boolean },
): TypeTargetState {
  scrollIntoView(target);
  if (action.focus) {
    focusElement(target);
  }
  if (action.caret) {
    placeCaretAtEnd(target);
  }
  const marker = currentMarker(target) ?? mark(target);
  const box = geometry(target);
  return {
    editable: true,
    focused: activeIsWithin(target, deepActiveElement(doc)),
    text: readEditableText(target),
    password: isPasswordEditor(target),
    marker,
    ...box,
  };
}

function isPasswordEditor(el: Element): boolean {
  return el.tagName === 'INPUT' && (el.getAttribute('type') ?? '').toLowerCase() === 'password';
}

function emptyState(reason: NonNullable<TypeTargetState['reason']>): TypeTargetState {
  return {
    editable: false,
    focused: false,
    text: '',
    password: false,
    reason,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  };
}

function editableFromFocus(doc: Document): Element | null {
  const active = deepActiveElement(doc);
  if (active === null || active === doc.body || active === doc.documentElement) {
    return null;
  }
  return closestEditable(active);
}

function closestEditable(el: Element): Element | null {
  let current: Element | null = el;
  const seen = new Set<Element>();
  while (current !== null && !seen.has(current)) {
    if (isEditableTarget(current)) {
      return current;
    }
    seen.add(current);
    current = parentAcrossShadow(current);
  }
  return null;
}

function deepestEditable(root: Element): Element | null {
  const best: { el: Element | null; depth: number } = { el: null, depth: -1 };
  const visit = (el: Element, depth: number): void => {
    if (isEditableTarget(el) && depth >= best.depth) {
      best.el = el;
      best.depth = depth;
    }
    for (const child of childElements(el)) {
      visit(child, depth + 1);
    }
  };
  for (const child of childElements(root)) {
    visit(child, 1);
  }
  return best.el;
}

function childElements(el: Element): Element[] {
  const children: Element[] = [];
  if (el.shadowRoot !== null) {
    for (const child of el.shadowRoot.children) {
      children.push(child);
    }
  }
  for (const child of el.children) {
    children.push(child);
  }
  return children;
}

function parentAcrossShadow(el: Element): Element | null {
  if (el.parentElement !== null) {
    return el.parentElement;
  }
  const root = el.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}

function contentEditableValue(el: Element): string | null {
  const raw = el.getAttribute('contenteditable');
  if (raw === null) {
    return null;
  }
  const value = raw.trim().toLowerCase();
  if (value === 'false') {
    return null;
  }
  if (value === '' || value === 'true' || value === 'plaintext-only') {
    return value === '' ? 'true' : value;
  }
  return null;
}

function role(el: Element): string {
  return (el.getAttribute('role') ?? '').trim().toLowerCase();
}

function isDisabled(el: Element): boolean {
  return el.hasAttribute('disabled') || (el.getAttribute('aria-disabled') ?? '').trim().toLowerCase() === 'true';
}

function scrollIntoView(el: Element): void {
  if (typeof el.scrollIntoView !== 'function') {
    return;
  }
  try {
    el.scrollIntoView({ block: 'center', inline: 'center' });
  } catch {
    el.scrollIntoView();
  }
}

function focusElement(el: Element): void {
  if (typeof (el as HTMLElement).focus === 'function') {
    (el as HTMLElement).focus();
  }
}

function placeCaretAtEnd(el: Element): void {
  try {
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      const length = el.value.length;
      el.setSelectionRange(length, length);
      return;
    }
    const doc = el.ownerDocument;
    const selection = doc.getSelection?.();
    if (selection === null || selection === undefined) {
      return;
    }
    const range = doc.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  } catch {
    // Caret placement is best effort; typing still goes to the focused element.
  }
}

function geometry(el: Element): TypeTargetGeometry {
  const rect = el.getBoundingClientRect();
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
    width: rect.width,
    height: rect.height,
  };
}

function currentMarker(el: Element): string | undefined {
  const value = el.getAttribute(TYPE_TARGET_ATTR);
  return value === null || value === '' ? undefined : value;
}

function mark(el: Element): string {
  markerSequence += 1;
  const marker = `ty_${markerSequence.toString(36)}_${Date.now().toString(36)}`;
  el.setAttribute(TYPE_TARGET_ATTR, marker);
  return marker;
}

function dispatchTypingEvents(el: Element, text: string): void {
  const view = el.ownerDocument.defaultView;
  try {
    const Ctor = view?.InputEvent ?? InputEvent;
    el.dispatchEvent(new Ctor('input', { bubbles: true, data: text, inputType: 'insertText' }));
  } catch {
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  el.dispatchEvent(new Event('change', { bubbles: true }));
}
