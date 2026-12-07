/**
 * Readability-style main-text extraction for `get_page_text`.
 *
 * Prefers `<article>`, then `<main>`, then `[role="main"]`, and otherwise falls
 * back to `<body>`. Navigation, headers, footers, asides and scripts are
 * dropped. Text is whitespace-collapsed and paginated with a character cursor so
 * an agent can page through a long document without blowing its context.
 */

import { OVERLAY_ATTR, OVERLAY_ROOT_ID } from './overlay';

export interface PageTextOptions {
  /** Maximum characters returned in this page. Default 12000. */
  maxChars?: number;
  /** Start offset into the collapsed text. Default 0. */
  cursor?: number;
}

export interface PageTextResult {
  title: string;
  url: string;
  text: string;
  /** Offset for the next call, absent when the text fit in one page. */
  nextCursor?: number;
  totalChars: number;
}

const DEFAULT_MAX_CHARS = 12_000;

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const DOCUMENT_NODE = 9;
const FRAGMENT_NODE = 11;

const STRIP_TAGS = new Set([
  'NAV',
  'HEADER',
  'FOOTER',
  'ASIDE',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'SVG',
  'CANVAS',
]);

const STRIP_ROLES = new Set([
  'navigation',
  'banner',
  'contentinfo',
  'complementary',
  'menu',
  'menubar',
  'dialog',
]);

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TBODY',
  'TD',
  'TFOOT',
  'TH',
  'THEAD',
  'TR',
  'UL',
]);

/** Pick the densest main-content candidate, else the body. */
function selectMainContent(doc: Document): Element {
  for (const selector of ['article', 'main', '[role="main"]']) {
    const candidates = Array.from(doc.querySelectorAll(selector));
    if (candidates.length === 0) {
      continue;
    }
    let best = candidates[0];
    let bestLength = best === undefined ? 0 : (best.textContent ?? '').length;
    for (const candidate of candidates) {
      const length = (candidate.textContent ?? '').length;
      if (length > bestLength) {
        best = candidate;
        bestLength = length;
      }
    }
    if (best !== undefined && bestLength > 0) {
      return best;
    }
  }
  return doc.body ?? doc.documentElement;
}

function isStrippedElement(el: Element): boolean {
  if (STRIP_TAGS.has(el.tagName)) {
    return true;
  }
  if (el.hasAttribute('hidden') || el.hasAttribute('inert')) {
    return true;
  }
  if (el.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  if (el.id === OVERLAY_ROOT_ID || el.hasAttribute(OVERLAY_ATTR)) {
    return true;
  }
  const role = el.getAttribute('role');
  return role !== null && STRIP_ROLES.has(role.trim().toLowerCase());
}

function collectText(node: Node, out: string[]): void {
  if (node.nodeType === TEXT_NODE) {
    const value = node.nodeValue;
    if (value !== null && value !== '') {
      out.push(value);
    }
    return;
  }

  if (node.nodeType === ELEMENT_NODE) {
    const el = node as Element;
    if (isStrippedElement(el)) {
      return;
    }
    const block = BLOCK_TAGS.has(el.tagName);
    if (block) {
      out.push('\n');
    }
    for (const child of Array.from(el.childNodes)) {
      collectText(child, out);
    }
    if (block) {
      out.push('\n');
    }
    return;
  }

  if (node.nodeType === DOCUMENT_NODE || node.nodeType === FRAGMENT_NODE) {
    for (const child of Array.from(node.childNodes)) {
      collectText(child, out);
    }
  }
}

function collapse(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\f\v\u00a0 ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Extract the main text, sliced from `cursor` up to `maxChars`. */
export function extractPageText(doc: Document, options: PageTextOptions = {}): PageTextResult {
  const requestedMax = options.maxChars ?? DEFAULT_MAX_CHARS;
  const maxChars = Number.isFinite(requestedMax) ? Math.max(1, Math.floor(requestedMax)) : DEFAULT_MAX_CHARS;

  const main = selectMainContent(doc);
  const chunks: string[] = [];
  collectText(main, chunks);
  const full = collapse(chunks.join(''));

  const requestedCursor = options.cursor ?? 0;
  const cursor = Number.isFinite(requestedCursor)
    ? Math.min(Math.max(0, Math.floor(requestedCursor)), full.length)
    : 0;

  const end = Math.min(full.length, cursor + maxChars);
  const result: PageTextResult = {
    title: doc.title ?? '',
    url: doc.location?.href ?? '',
    text: full.slice(cursor, end),
    totalChars: full.length,
  };
  if (end < full.length) {
    result.nextCursor = end;
  }
  return result;
}
