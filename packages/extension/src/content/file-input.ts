/**
 * Find the `<input type="file">` an upload should write to.
 *
 * Hit-testing the ref's centre misses inputs that are `display: none`,
 * zero-size, or sitting outside a top-layer dialog (LinkedIn's cover-image
 * picker does all three). Search from the ref instead:
 *
 * 1. the element itself
 * 2. a descendant, including open shadow roots (last in tree order)
 * 3. the file input owned by a wrapping or `for` label
 * 4. the nearest ancestor scope that contains one, and within that scope the
 *    last in tree order (the usual "just appended" input)
 *
 * Visibility is ignored on purpose.
 */

import type { RefRegistry } from './refs';

export const FILE_INPUT_MARKER_ATTR = 'data-tabpilot-file-target';

export type FileInputVia = 'self' | 'descendant' | 'label' | 'nearby' | 'selector';

export interface FileInputMatch {
  input: HTMLInputElement;
  via: FileInputVia;
}

export type FileInputResolution =
  | { found: true; input: HTMLInputElement; via: FileInputVia }
  | { found: false; error?: string };

let markerSequence = 0;

export function isFileInput(value: unknown): value is HTMLInputElement {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const element = value as Element;
  if (element.nodeType !== Node.ELEMENT_NODE || element.tagName !== 'INPUT') {
    return false;
  }
  return (element.getAttribute('type') ?? '').trim().toLowerCase() === 'file';
}

/**
 * Resolve `selector` (direct file input) or `ref` (the search order above).
 * `error` is set for a bad selector or a ref that is not on the page. `found:
 * false` without `error` means the ref is live but no file input is associated
 * with it — the caller can fall back to the native file chooser.
 */
export function resolveFileInput(options: {
  doc: Document;
  registry: RefRegistry;
  ref?: string;
  selector?: string;
}): FileInputResolution {
  const { doc, registry } = options;
  const selector = options.selector?.trim();
  if (selector !== undefined && selector !== '') {
    try {
      const match = queryDeep(doc, selector);
      if (!isFileInput(match)) {
        return { found: false };
      }
      return { found: true, input: match, via: 'selector' };
    } catch {
      return { found: false, error: `invalid selector: ${selector}` };
    }
  }

  const ref = options.ref?.trim();
  if (ref === undefined || ref === '') {
    return { found: false, error: 'ref or selector is required' };
  }

  const start = registry.resolve(ref);
  if (start === null) {
    return { found: false, error: `ref not found: ${ref}` };
  }

  const match = findFileInput(start);
  if (match === null) {
    return { found: false };
  }
  return { found: true, input: match.input, via: match.via };
}

/** Search order for a live element. Returns null when nothing qualifies. */
export function findFileInput(start: Element): FileInputMatch | null {
  if (isFileInput(start)) {
    return { input: start, via: 'self' };
  }

  const descendants = collectFileInputs(start).filter((input) => input !== start);
  const descendant = lastOf(descendants);
  if (descendant !== undefined) {
    return { input: descendant, via: 'descendant' };
  }

  const labeled = fileInputFromLabel(start);
  if (labeled !== null) {
    return { input: labeled, via: 'label' };
  }

  const nearby = nearestAncestorFileInput(start);
  if (nearby !== null) {
    return { input: nearby, via: 'nearby' };
  }

  return null;
}

/** Stamp a marker the background can turn into a CDP object id. */
export function markFileInput(input: HTMLInputElement): string {
  markerSequence += 1;
  const marker = `tp_${markerSequence.toString(36)}_${Date.now().toString(36)}`;
  input.setAttribute(FILE_INPUT_MARKER_ATTR, marker);
  return marker;
}

/** Remove a marker from the document, including open shadow roots. */
export function clearFileInputMarker(root: ParentNode, marker: string): void {
  const selector = `[${FILE_INPUT_MARKER_ATTR}="${marker}"]`;
  const visit = (node: ParentNode): void => {
    for (const element of node.querySelectorAll(selector)) {
      element.removeAttribute(FILE_INPUT_MARKER_ATTR);
    }
    for (const element of node.querySelectorAll('*')) {
      if (element.shadowRoot !== null) {
        visit(element.shadowRoot);
      }
    }
  };
  visit(root);
}

function fileInputFromLabel(start: Element): HTMLInputElement | null {
  const label = nearestLabel(start);
  if (label === null) {
    return null;
  }

  const forId = label.htmlFor;
  if (forId !== '') {
    const root = label.getRootNode();
    const byId =
      root instanceof Document || root instanceof ShadowRoot ? root.getElementById(forId) : null;
    if (isFileInput(byId) && byId !== start) {
      return byId;
    }
  }

  const control = label.control;
  if (isFileInput(control) && control !== start && !containsAcrossShadow(start, control)) {
    return control;
  }

  const nested = collectFileInputs(label).filter(
    (input) => input !== start && !containsAcrossShadow(start, input),
  );
  return lastOf(nested) ?? null;
}

function nearestLabel(start: Element): HTMLLabelElement | null {
  let current: Element | null = start;
  while (current !== null) {
    if (isLabel(current)) {
      return current;
    }
    const closest = current.closest('label');
    if (isLabel(closest)) {
      return closest;
    }
    const root = current.getRootNode();
    if (root instanceof ShadowRoot && root.host !== current) {
      current = root.host;
      continue;
    }
    return null;
  }
  return null;
}

function nearestAncestorFileInput(start: Element): HTMLInputElement | null {
  let closer: Element = start;
  let parent = parentElementAcrossShadow(start);
  while (parent !== null) {
    const candidates = collectFileInputs(parent).filter(
      (input) => input !== start && !containsAcrossShadow(closer, input),
    );
    const picked = lastOf(candidates);
    if (picked !== undefined) {
      return picked;
    }
    closer = parent;
    parent = parentElementAcrossShadow(parent);
  }
  return null;
}

/**
 * File inputs under `root` in tree order. Open shadow trees are visited when
 * their host is reached, before the host's following siblings.
 */
function collectFileInputs(root: ParentNode): HTMLInputElement[] {
  const found: HTMLInputElement[] = [];
  const seen = new Set<ParentNode>();

  const visit = (node: ParentNode): void => {
    if (seen.has(node)) {
      return;
    }
    seen.add(node);

    if (isFileInput(node)) {
      found.push(node);
    }
    if (isElement(node) && node.shadowRoot !== null) {
      visit(node.shadowRoot);
    }

    for (const child of node.querySelectorAll('*')) {
      if (isFileInput(child)) {
        found.push(child);
      }
      if (child.shadowRoot !== null) {
        visit(child.shadowRoot);
      }
    }
  };

  visit(root);
  return found;
}

function queryDeep(root: ParentNode, selector: string): Element | null {
  const direct = root.querySelector(selector);
  if (direct !== null) {
    return direct;
  }
  for (const element of root.querySelectorAll('*')) {
    if (element.shadowRoot !== null) {
      const found = queryDeep(element.shadowRoot, selector);
      if (found !== null) {
        return found;
      }
    }
  }
  return null;
}

function parentElementAcrossShadow(node: Node): Element | null {
  if (node.parentElement !== null) {
    return node.parentElement;
  }
  const root = node.getRootNode();
  if (root instanceof ShadowRoot) {
    return root.host;
  }
  return null;
}

function containsAcrossShadow(ancestor: Node, node: Node): boolean {
  let current: Node | null = node;
  while (current !== null) {
    if (current === ancestor) {
      return true;
    }
    if (current.parentNode !== null) {
      current = current.parentNode;
      continue;
    }
    if (current instanceof ShadowRoot) {
      current = current.host;
      continue;
    }
    return false;
  }
  return false;
}

function isLabel(value: unknown): value is HTMLLabelElement {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Element).nodeType === Node.ELEMENT_NODE &&
    (value as Element).tagName === 'LABEL'
  );
}

function isElement(value: ParentNode): value is Element {
  return value.nodeType === Node.ELEMENT_NODE;
}

function lastOf(inputs: readonly HTMLInputElement[]): HTMLInputElement | undefined {
  return inputs.length === 0 ? undefined : inputs[inputs.length - 1];
}
