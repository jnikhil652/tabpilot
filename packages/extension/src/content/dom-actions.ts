/**
 * Ref-driven DOM actions: resolving a ref to click coordinates and setting form
 * controls in a framework-friendly way.
 *
 * React and Vue track the *native* value setter, so assigning `el.value`
 * directly is swallowed by their shadow state. Writing through the prototype
 * setter and then dispatching bubbling `input` + `change` events is what makes a
 * controlled input actually update.
 */

import { isHighRiskAction } from '@tabpilot/protocol';

import { getAccessibleName, getRole } from './a11y-tree';
import { OVERLAY_ATTR, OVERLAY_ROOT_ID } from './overlay';
import { refRegistry, type RefRegistry } from './refs';

export interface RefTarget {
  x: number;
  y: number;
  width: number;
  height: number;
  role: string;
  accessibleName: string;
  isHighRisk: boolean;
  /** Name of another element that would get the click instead. */
  coveredBy?: string;
}

export interface FormInputResult {
  set: true;
  ref: string;
  role: string;
  /** Present (and always `true`) when the target was a password field. */
  redacted?: boolean;
}

export type FormInputValue = string | boolean | string[];

function requireElement(ref: string, registry: RefRegistry): Element {
  const el = registry.resolve(ref);
  if (el === null) {
    throw new Error(`ref not found: ${ref}`);
  }
  return el;
}

function isPasswordField(el: Element): boolean {
  return (
    el.tagName === 'INPUT' && (el.getAttribute('type') ?? '').toLowerCase() === 'password'
  );
}

/**
 * Resolve a ref, scroll it to the middle of the viewport and return the CSS-pixel
 * centre plus role/name and the high-risk verdict for the confirmation gate.
 */
/** Whether `node` is TabPilot's own overlay (host or anything inside it). */
function isOverlayNode(node: Node | null): boolean {
  for (
    let at: Node | null = node;
    at !== null;
    at = at.parentNode ?? (at as ShadowRoot).host ?? null
  ) {
    const el = at as Element;
    if (
      typeof el.hasAttribute === 'function' &&
      (el.id === OVERLAY_ROOT_ID || el.hasAttribute(OVERLAY_ATTR))
    ) {
      return true;
    }
  }
  return false;
}

/** Pierce shadow roots from a hit-test result down to the deepest element. */
function pierceShadow(hit: Element | null, x: number, y: number): Element | null {
  while (hit?.shadowRoot) {
    const inner: Element | null = hit.shadowRoot.elementFromPoint(x, y);
    if (inner === null || inner === hit) break;
    hit = inner;
  }
  return hit;
}

/** What sits on top of `el` at this point, if a click there would miss `el`. */
function coveringElement(el: Element, x: number, y: number): string | undefined {
  const doc = el.ownerDocument;
  if (typeof doc.elementFromPoint !== 'function') return undefined;
  let hit = pierceShadow(doc.elementFromPoint(x, y), x, y);
  if (hit !== null && isOverlayNode(hit)) {
    // TabPilot's badge must never be reported (or counted) as covering the
    // target: look at whatever sits underneath the overlay instead.
    hit = null;
    const stack =
      typeof doc.elementsFromPoint === 'function' ? doc.elementsFromPoint(x, y) : [];
    for (const candidate of stack) {
      if (isOverlayNode(candidate)) continue;
      hit = pierceShadow(candidate, x, y);
      break;
    }
  }
  if (hit === null) return undefined;
  // Inside the target, or around it: a wrapper or shadow host passes it on.
  for (let at: Node | null = hit; at !== null; at = at.parentNode ?? (at as ShadowRoot).host ?? null)
    if (at === el) return undefined;
  for (let at: Node | null = el; at !== null; at = at.parentNode ?? (at as ShadowRoot).host ?? null)
    if (at === hit) return undefined;
  // Styled checkboxes are drawn by their label.
  const label = hit.closest('label');
  if (label !== null && label.control === el) return undefined;
  const name = getAccessibleName(hit).slice(0, 80);
  return `${getRole(hit) ?? hit.tagName.toLowerCase()}${name === '' ? '' : ` "${name}"`}`;
}

export function getRefTarget(ref: string, registry: RefRegistry = refRegistry): RefTarget {
  const el = requireElement(ref, registry);

  if (typeof el.scrollIntoView === 'function') {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    } catch {
      // Older engines only accept a boolean argument.
      el.scrollIntoView();
    }
  }

  const rect = el.getBoundingClientRect();
  const accessibleName = getAccessibleName(el);
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const coveredBy = coveringElement(el, x, y);
  return {
    ...(coveredBy === undefined ? {} : { coveredBy }),
    x,
    y,
    width: rect.width,
    height: rect.height,
    role: getRole(el) ?? '',
    accessibleName,
    isHighRisk: isHighRiskAction(accessibleName),
  };
}

function dispatch(el: Element, types: readonly string[]): void {
  const view = el.ownerDocument.defaultView;
  const EventCtor = view?.Event ?? Event;
  for (const type of types) {
    el.dispatchEvent(new EventCtor(type, { bubbles: true }));
  }
}

/** Write through the native prototype setter so frameworks notice. */
function setNativeValue(el: Element, value: string): void {
  const view = el.ownerDocument.defaultView;
  const proto =
    el.tagName === 'TEXTAREA'
      ? view?.HTMLTextAreaElement?.prototype
      : view?.HTMLInputElement?.prototype;
  const descriptor =
    proto === undefined ? undefined : Object.getOwnPropertyDescriptor(proto, 'value');
  if (descriptor?.set !== undefined) {
    descriptor.set.call(el, value);
  } else {
    (el as HTMLInputElement).value = value;
  }
}

function toBoolean(value: FormInputValue): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return value !== '' && value.toLowerCase() !== 'false' && value !== '0';
  }
  return value.length > 0;
}

function asValues(value: FormInputValue): string[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value === 'boolean') {
    return [String(value)];
  }
  return [value];
}

/**
 * Set a control by ref.
 *
 * - text-ish `<input>` / `<textarea>` / `[contenteditable]`: string value
 * - checkbox / radio: boolean `checked`
 * - `<select>`: string value (matched against value first, then option text) or
 *   a string array for a `multiple` select
 *
 * Password fields can be filled but the result never echoes the value back.
 */
export function setFormInput(
  ref: string,
  value: FormInputValue,
  registry: RefRegistry = refRegistry,
): FormInputResult {
  const el = requireElement(ref, registry);
  const role = getRole(el) ?? '';

  if (el.hasAttribute('disabled')) {
    throw new Error(`element is disabled: ${ref}`);
  }

  const tag = el.tagName;
  const password = isPasswordField(el);

  if (tag === 'INPUT') {
    const input = el as HTMLInputElement;
    const type = (el.getAttribute('type') ?? 'text').toLowerCase();

    if (type === 'checkbox' || type === 'radio') {
      input.checked = toBoolean(value);
    } else if (type === 'file') {
      throw new Error('ref is a file input — use file_upload');
    } else {
      setNativeValue(el, asValues(value).join(''));
    }
    dispatch(el, ['input', 'change']);
  } else if (tag === 'TEXTAREA') {
    setNativeValue(el, asValues(value).join(''));
    dispatch(el, ['input', 'change']);
  } else if (tag === 'SELECT') {
    const select = el as HTMLSelectElement;
    const wanted = asValues(value);
    if (select.multiple) {
      for (const option of Array.from(select.options)) {
        option.selected =
          wanted.includes(option.value) || wanted.includes((option.text ?? '').trim());
      }
    } else {
      const first = wanted[0] ?? '';
      select.value = first;
      if (select.value !== first) {
        const byText = Array.from(select.options).find(
          (option) => (option.text ?? '').trim() === first,
        );
        if (byText !== undefined) {
          select.value = byText.value;
        }
      }
    }
    dispatch(el, ['input', 'change']);
  } else if (el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '') {
    el.textContent = asValues(value).join('');
    dispatch(el, ['input', 'change']);
  } else {
    throw new Error(`ref is not a form control: ${ref}`);
  }

  const result: FormInputResult = { set: true, ref, role };
  if (password) {
    result.redacted = true;
  }
  return result;
}
