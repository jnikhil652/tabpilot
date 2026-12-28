/**
 * Compact accessibility tree for agents (`read_page`).
 *
 * Produces one short, indented line per meaningful node, e.g.
 *
 *   [ref_1] navigation
 *     [ref_2] link "Home"
 *   [ref_3] heading "Checkout"
 *   [ref_4] textbox "Email" value="a@b.com"
 *   [ref_5] button "Submit"
 *
 * Decisions that matter:
 *
 * - Open shadow roots and same-origin iframes are traversed; cross-origin
 *   frames are skipped silently (they throw on `contentDocument`).
 * - Hidden nodes (`display:none`, `visibility:hidden`, `aria-hidden="true"`,
 *   `hidden`, `inert`, script/style/template…) are not visited at all.
 * - Password inputs are never read: their value is always `[password redacted]`.
 * - `maxDepth` bounds the emitted tree (printed-line indentation), so plain
 *   wrapper elements that print nothing do not consume depth. A separate hard
 *   cap on raw DOM depth (512) is a recursion safety limit only.
 *   `truncated` reports a cut by either limit (or by `maxChars`).
 */

import { OVERLAY_ATTR, OVERLAY_ROOT_ID } from './overlay';
import { refRegistry, type RefRegistry } from './refs';

export interface A11yTreeOptions {
  /** Emit only interactive elements (form controls, links, buttons…). */
  interactiveOnly?: boolean;
  /**
   * Maximum depth of the emitted tree (printed-line indentation level,
   * 1-based from the first emitted line). Plain wrapper elements that print
   * nothing do not consume depth. Default 15.
   */
  maxDepth?: number;
  /** Maximum characters in `tree`. Default 24000. */
  maxChars?: number;
  /** Scope the traversal to the subtree of this ref. */
  ref?: string;
  /** Registry used to mint/read refs. Defaults to the shared singleton. */
  registry?: RefRegistry;
}

export interface A11yTreeResult {
  tree: string;
  refCount: number;
  truncated: boolean;
}

const DEFAULT_MAX_DEPTH = 15;
/** Recursion safety limit on raw DOM depth; unrelated to `maxDepth`. */
const MAX_DOM_DEPTH = 512;
const DEFAULT_MAX_CHARS = 24_000;
const MAX_TEXT_CHARS = 200;
const INDENT = '  ';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DOCUMENT_NODE = 9;
const FRAGMENT_NODE = 11;

/** Tags that never carry user-visible content or controls. */
const SKIPPED_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'HEAD',
  'META',
  'LINK',
  'TITLE',
  'BASE',
  'BR',
]);

/** Roles whose elements get a ref even without `interactiveOnly`. */
const REF_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'heading',
  'img',
  'link',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
  'navigation',
  'main',
  'form',
  'dialog',
  'region',
  'search',
  'banner',
  'contentinfo',
  'complementary',
  'list',
  'table',
  'figure',
  'progressbar',
  'meter',
  'status',
  'tabpanel',
  'article',
  'feed',
]);

/** Roles that produce a line in the output at all. */
const EMITTED_ROLES = new Set([...REF_ROLES, 'iframe', 'separator', 'group', 'toolbar', 'menu']);

const INTERACTIVE_ROLES = new Set([
  'button',
  'checkbox',
  'combobox',
  'gridcell',
  'link',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
]);

const HEADING_TAGS: Record<string, number> = {
  H1: 1,
  H2: 2,
  H3: 3,
  H4: 4,
  H5: 5,
  H6: 6,
};

const ARIA_STATE_ATTRS = [
  'aria-expanded',
  'aria-checked',
  'aria-selected',
  'aria-pressed',
  'aria-current',
  'aria-level',
  'aria-valuenow',
  'aria-valuemin',
  'aria-valuemax',
  'aria-required',
  'aria-invalid',
  'aria-disabled',
] as const;

/** Collapse runs of whitespace (including newlines) into single spaces. */
function collapse(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function quote(value: string): string {
  return JSON.stringify(value);
}

function inputRole(el: Element): string | undefined {
  const type = (el.getAttribute('type') ?? 'text').toLowerCase();
  switch (type) {
    case 'hidden':
      return undefined;
    case 'button':
    case 'submit':
    case 'reset':
    case 'image':
    case 'file':
      return 'button';
    case 'checkbox':
      return 'checkbox';
    case 'radio':
      return 'radio';
    case 'range':
      return 'slider';
    case 'number':
      return 'spinbutton';
    case 'search':
      return 'searchbox';
    default:
      return 'textbox';
  }
}

/** Implicit (or explicit) ARIA role for an element. */
export function getRole(el: Element): string | undefined {
  const explicit = el.getAttribute('role');
  if (explicit !== null) {
    const first = explicit.trim().toLowerCase().split(/\s+/)[0];
    if (first !== undefined && first !== '') {
      return first;
    }
  }

  switch (el.tagName) {
    case 'A':
    case 'AREA':
      return el.hasAttribute('href') ? 'link' : undefined;
    case 'BUTTON':
    case 'SUMMARY':
      return 'button';
    case 'INPUT':
      return inputRole(el);
    case 'SELECT': {
      const select = el as HTMLSelectElement;
      return select.multiple || select.size > 1 ? 'listbox' : 'combobox';
    }
    case 'TEXTAREA':
      return 'textbox';
    case 'H1':
    case 'H2':
    case 'H3':
    case 'H4':
    case 'H5':
    case 'H6':
      return 'heading';
    case 'IMG':
      return 'img';
    case 'NAV':
      return 'navigation';
    case 'MAIN':
      return 'main';
    case 'FORM':
      return 'form';
    case 'DIALOG':
      return 'dialog';
    case 'UL':
    case 'OL':
      return 'list';
    case 'LI':
      return 'listitem';
    case 'TABLE':
      return 'table';
    case 'TR':
      return 'row';
    case 'TD':
      return 'cell';
    case 'TH':
      return 'columnheader';
    case 'IFRAME':
    case 'FRAME':
      return 'iframe';
    case 'HEADER':
      return 'banner';
    case 'FOOTER':
      return 'contentinfo';
    case 'ASIDE':
      return 'complementary';
    case 'SECTION':
      return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby')
        ? 'region'
        : undefined;
    case 'PROGRESS':
      return 'progressbar';
    case 'METER':
      return 'meter';
    case 'OUTPUT':
      return 'status';
    case 'ARTICLE':
      return 'article';
    case 'FIGURE':
      return 'figure';
    case 'HR':
      return 'separator';
    case 'DETAILS':
      return 'group';
    case 'P':
    case 'DIV':
    case 'SPAN':
      return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby')
        ? 'group'
        : undefined;
    default:
      return undefined;
  }
}

/** Heading level for `heading` elements. */
function headingLevel(el: Element): number | undefined {
  const tagLevel = HEADING_TAGS[el.tagName];
  if (tagLevel !== undefined) {
    return tagLevel;
  }
  const aria = Number.parseInt(el.getAttribute('aria-level') ?? '', 10);
  return Number.isFinite(aria) && aria > 0 ? aria : undefined;
}

/** Roles whose accessible name legitimately comes from their text content. */
const NAME_FROM_CONTENT_ROLES = new Set([
  'button',
  'link',
  'heading',
  'listitem',
  'cell',
  'columnheader',
  'rowheader',
  'option',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'radio',
  'checkbox',
  'switch',
  'treeitem',
  'status',
  'tooltip',
  'group',
]);

export interface AccessibleNameOptions {
  /**
   * Fall back to the element's text content. Default `true`; the a11y tree
   * turns it off for landmarks so `<main>` does not become a 2000-character
   * name.
   */
  textFallback?: boolean;
}

/** Accessible name, following the ARIA precedence order roughly. */
export function getAccessibleName(
  el: Element,
  options: AccessibleNameOptions = {},
): string {
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy !== null && labelledBy.trim() !== '') {
    const doc = el.ownerDocument;
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => collapse(doc.getElementById(id)?.textContent ?? ''))
      .filter((part) => part !== '');
    if (parts.length > 0) {
      return parts.join(' ');
    }
  }

  const ariaLabel = collapse(el.getAttribute('aria-label') ?? '');
  if (ariaLabel !== '') {
    return ariaLabel;
  }

  const tag = el.tagName;

  if (tag === 'IMG' || tag === 'AREA') {
    const alt = collapse(el.getAttribute('alt') ?? '');
    if (alt !== '') {
      return alt;
    }
  }

  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
    const labels = (el as HTMLInputElement).labels;
    if (labels !== null && labels !== undefined && labels.length > 0) {
      const text = collapse(
        Array.from(labels)
          .map((label) => label.textContent ?? '')
          .join(' '),
      );
      if (text !== '') {
        return text;
      }
    }

    const id = el.getAttribute('id');
    if (id !== null && id !== '') {
      const doc = el.ownerDocument;
      const explicitLabel = Array.from(doc.querySelectorAll('label[for]')).find(
        (label) => label.getAttribute('for') === id,
      );
      if (explicitLabel !== undefined) {
        const text = collapse(explicitLabel.textContent ?? '');
        if (text !== '') {
          return text;
        }
      }
    }

    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (type === 'submit' || type === 'button' || type === 'reset') {
        const valueName = collapse(el.getAttribute('value') ?? '');
        if (valueName !== '') {
          return valueName;
        }
      }
    }

    const placeholder = collapse(el.getAttribute('placeholder') ?? '');
    if (placeholder !== '') {
      return placeholder;
    }
  }

  const title = collapse(el.getAttribute('title') ?? '');
  if (title !== '') {
    return title;
  }

  if (options.textFallback === false) return '';
  const text = collapse(el.textContent ?? '');
  return text === '' && NAME_FROM_ICON_ROLES.has(getRole(el) ?? '') ? iconName(el) : text;
}

/** Controls that often hold only an icon. */
const NAME_FROM_ICON_ROLES = new Set([
  'button', 'link', 'tab', 'menuitem', 'option', 'switch', 'columnheader',
]);

/** The label of the first icon inside a control that has no text of its own. */
function iconName(el: Element): string {
  for (const icon of el.querySelectorAll('[aria-label], [alt], [title]')) {
    if (icon.closest('[aria-hidden="true"]') !== null) continue;
    for (const attribute of ['aria-label', 'alt', 'title']) {
      const name = collapse(icon.getAttribute(attribute) ?? '');
      if (name !== '') return name;
    }
  }
  return '';
}

/** True when the element is a form control / link / focusable widget. */
export function isInteractiveElement(el: Element): boolean {
  const role = getRole(el);
  if (role !== undefined && INTERACTIVE_ROLES.has(role)) {
    return true;
  }
  const tabindex = el.getAttribute('tabindex');
  if (tabindex !== null && tabindex !== '-1') {
    return true;
  }
  const editable = el.getAttribute('contenteditable');
  return editable === '' || editable === 'true';
}

/** True when the element or an ancestor-level rule marks it hidden. */
function isHidden(el: Element): boolean {
  if (SKIPPED_TAGS.has(el.tagName) || el.hasAttribute('hidden') || el.hasAttribute('inert')) {
    return true;
  }
  if (el.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  if (el.id === OVERLAY_ROOT_ID || el.hasAttribute(OVERLAY_ATTR)) {
    return true;
  }
  if (el.tagName === 'INPUT' && (el.getAttribute('type') ?? '').toLowerCase() === 'hidden') {
    return true;
  }

  const view = el.ownerDocument.defaultView;
  if (view === null) {
    return false;
  }
  try {
    const style = view.getComputedStyle(el);
    return (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse'
    );
  } catch {
    return false;
  }
}

/** Value/state suffixes for a control, with passwords always redacted. */
function describeState(el: Element): string[] {
  const parts: string[] = [];
  const tag = el.tagName;

  if (tag === 'INPUT') {
    const input = el as HTMLInputElement;
    const type = (el.getAttribute('type') ?? 'text').toLowerCase();
    if (type === 'password') {
      // SECURITY: never touch `input.value` for password fields.
      parts.push(`value=${quote('[password redacted]')}`);
    } else if (type === 'checkbox' || type === 'radio') {
      parts.push(`checked=${String(input.checked)}`);
    } else if (type !== 'hidden' && type !== 'file' && input.value !== '') {
      parts.push(`value=${quote(input.value)}`);
    }
  } else if (tag === 'TEXTAREA') {
    const value = (el as HTMLTextAreaElement).value;
    if (value !== '') {
      parts.push(`value=${quote(value)}`);
    }
  } else if (tag === 'SELECT') {
    const select = el as HTMLSelectElement;
    if (select.multiple) {
      const selected = Array.from(select.options)
        .filter((option) => option.selected)
        .map((option) => option.value);
      if (selected.length > 0) {
        parts.push(`selected=${JSON.stringify(selected)}`);
      }
    } else if (select.value !== '') {
      parts.push(`value=${quote(select.value)}`);
    }
  }

  for (const attr of ARIA_STATE_ATTRS) {
    const value = el.getAttribute(attr);
    if (value !== null && value !== '') {
      parts.push(`${attr.slice('aria-'.length)}=${quote(value)}`);
    }
  }

  if (el.hasAttribute('disabled')) {
    parts.push('disabled');
  }
  if (el.hasAttribute('readonly')) {
    parts.push('readonly');
  }
  if (el.hasAttribute('required')) {
    parts.push('required');
  }

  return parts;
}

/**
 * Nodes assigned to a `<slot>`, flattened through nested slots. Empty when
 * the slot has no assigned nodes (callers then use its fallback children) or
 * when `assignedNodes` is unavailable / throws (slot outside a shadow root).
 */
function slotAssignedNodes(el: Element): Node[] {
  if (el.tagName !== 'SLOT') {
    return [];
  }
  const slot = el as HTMLSlotElement;
  if (typeof slot.assignedNodes !== 'function') {
    return [];
  }
  try {
    return slot.assignedNodes({ flatten: true });
  } catch {
    return [];
  }
}

/** Walk all elements below `root` (light DOM, open shadow roots, iframes). */
export function collectElements(root: Document | Element): Element[] {
  const found: Element[] = [];

  const visit = (node: Node): void => {
    if (node.nodeType === ELEMENT_NODE) {
      const el = node as Element;
      if (isHidden(el)) {
        return;
      }
      found.push(el);

      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        const frame = el as HTMLIFrameElement;
        try {
          const doc = frame.contentDocument;
          if (doc?.documentElement) {
            visit(doc.documentElement);
          }
        } catch {
          // Cross-origin frame: not readable from this content script.
        }
        return;
      }

      // A <slot> in a shadow root shows its assigned light-DOM nodes, not
      // its fallback children. Light children of a shadow host are only
      // reached through the shadow tree, so assigned nodes are visited once.
      const assigned = slotAssignedNodes(el);
      if (assigned.length > 0) {
        for (const assignedNode of assigned) {
          visit(assignedNode);
        }
        return;
      }

      const shadow = el.shadowRoot;
      if (shadow !== null) {
        for (const child of Array.from(shadow.childNodes)) {
          visit(child);
        }
        return;
      }
    }

    if (node.nodeType === DOCUMENT_NODE) {
      const doc = node as Document;
      const base = doc.body ?? doc.documentElement;
      if (base !== null) {
        visit(base);
      }
      return;
    }

    if (node.nodeType === ELEMENT_NODE || node.nodeType === FRAGMENT_NODE) {
      for (const child of Array.from(node.childNodes)) {
        visit(child);
      }
    }
  };

  visit(root);
  return found;
}

interface TraversalContext {
  registry: RefRegistry;
  interactiveOnly: boolean;
  maxDepth: number;
  maxChars: number;
  lines: string[];
  chars: number;
  refCount: number;
  truncated: boolean;
}

/**
 * Build the compact tree. Throws when `options.ref` no longer resolves (the
 * caller turns that into an `INVALID_ARGS` tool error).
 */
export function buildA11yTree(
  root: Document | Element,
  options: A11yTreeOptions = {},
): A11yTreeResult {
  const registry = options.registry ?? refRegistry;
  const interactiveOnly = options.interactiveOnly ?? false;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

  let scope: Element;
  if (options.ref !== undefined) {
    const resolved = registry.resolve(options.ref);
    if (resolved === null) {
      throw new Error(`ref not found: ${options.ref}`);
    }
    scope = resolved;
  } else if (root.nodeType === DOCUMENT_NODE) {
    const doc = root as Document;
    scope = doc.body ?? doc.documentElement;
  } else {
    scope = root as Element;
  }

  const ctx: TraversalContext = {
    registry,
    interactiveOnly,
    maxDepth,
    maxChars,
    lines: [],
    chars: 0,
    refCount: 0,
    truncated: false,
  };

  const emit = (line: string): boolean => {
    const cost = line.length + 1;
    if (ctx.chars + cost > ctx.maxChars) {
      ctx.truncated = true;
      return false;
    }
    ctx.lines.push(line);
    ctx.chars += cost;
    return true;
  };

  // `domDepth` is the raw DOM nesting level, hard-capped at MAX_DOM_DEPTH as
  // a recursion safety limit. `emittedDepth` is the depth of the nearest
  // emitted ancestor (0 when there is none): a node that emits prints at
  // emittedDepth + 1, and only then do its children inherit the deeper level.
  // Plain wrappers that print nothing therefore consume no emitted depth.
  const visitChildren = (parent: Node, domDepth: number, emittedDepth: number): boolean => {
    for (const child of Array.from(parent.childNodes)) {
      if (!visit(child, domDepth + 1, emittedDepth)) {
        return false;
      }
    }
    return true;
  };

  const visit = (node: Node, domDepth: number, emittedDepth: number): boolean => {
    if (domDepth > MAX_DOM_DEPTH) {
      ctx.truncated = true;
      return true;
    }

    if (node.nodeType === TEXT_NODE) {
      if (ctx.interactiveOnly) {
        return true;
      }
      const text = collapse(node.nodeValue ?? '');
      if (text === '') {
        return true;
      }
      // A <label>'s text is already the control's accessible name.
      if (node.parentElement?.tagName === 'LABEL') {
        return true;
      }
      const ownDepth = emittedDepth + 1;
      if (ownDepth > ctx.maxDepth) {
        ctx.truncated = true;
        return true;
      }
      const shown = text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}...` : text;
      return emit(`${INDENT.repeat(Math.max(0, ownDepth - 1))}text ${quote(shown)}`);
    }

    if (node.nodeType === DOCUMENT_NODE || node.nodeType === FRAGMENT_NODE) {
      return visitChildren(node, domDepth, emittedDepth);
    }

    if (node.nodeType !== ELEMENT_NODE) {
      return true;
    }

    const el = node as Element;
    if (isHidden(el)) {
      return true;
    }

    const role = getRole(el);
    const interactive = isInteractiveElement(el);
    const shouldEmit =
      role !== undefined &&
      EMITTED_ROLES.has(role) &&
      (!ctx.interactiveOnly || interactive);

    let name = '';
    let childEmittedDepth = emittedDepth;
    if (shouldEmit && role !== undefined) {
      const ownDepth = emittedDepth + 1;
      if (ownDepth > ctx.maxDepth) {
        ctx.truncated = true;
        return true;
      }
      childEmittedDepth = ownDepth;
      name = getAccessibleName(el, {
        textFallback: NAME_FROM_CONTENT_ROLES.has(role),
      });
      const wantsRef = interactive || (!ctx.interactiveOnly && REF_ROLES.has(role));
      const ref = wantsRef ? ctx.registry.assign(el) : null;
      if (ref !== null) {
        ctx.refCount += 1;
      }

      const level = role === 'heading' ? headingLevel(el) : undefined;
      const segments: string[] = [];
      if (ref !== null) {
        segments.push(`[${ref}]`);
      }
      segments.push(role);
      if (name !== '') {
        segments.push(quote(name));
      }
      if (level !== undefined) {
        segments.push(`level=${level}`);
      }
      segments.push(...describeState(el));

      const line = `${INDENT.repeat(Math.max(0, ownDepth - 1))}${segments.join(' ')}`;
      if (!emit(line)) {
        return false;
      }
    }

    const childDomDepth = domDepth + 1;

    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
      const frame = el as HTMLIFrameElement;
      let frameDoc: Document | null = null;
      try {
        frameDoc = frame.contentDocument;
      } catch {
        frameDoc = null;
      }
      if (frameDoc?.documentElement) {
        return visit(frameDoc.documentElement, childDomDepth, childEmittedDepth);
      }
      return true;
    }

    // A <slot> in a shadow root shows its assigned light-DOM nodes, not its
    // fallback children. Light children of a shadow host are only reached
    // through the shadow tree, so assigned nodes are visited exactly once.
    const assigned = slotAssignedNodes(el);
    if (assigned.length > 0) {
      for (const assignedNode of assigned) {
        if (!visit(assignedNode, childDomDepth, childEmittedDepth)) {
          return false;
        }
      }
      return true;
    }

    const shadow = el.shadowRoot;
    if (shadow !== null) {
      return visitChildren(shadow, domDepth, childEmittedDepth);
    }

    // Skip text nodes that merely repeat the element's accessible name
    // (`<button>Submit</button>` should not print `button "Submit"` and `text
    // "Submit"`).
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === TEXT_NODE && collapse(child.nodeValue ?? '') === name) {
        continue;
      }
      if (!visit(child, childDomDepth, childEmittedDepth)) {
        return false;
      }
    }
    return true;
  };

  visit(scope, 1, 0);

  return {
    tree: ctx.lines.join('\n'),
    refCount: ctx.refCount,
    truncated: ctx.truncated,
  };
}
