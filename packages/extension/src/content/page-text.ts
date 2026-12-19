/**
 * Readability-style main-text extraction for `get_page_text`.
 *
 * Prefers a single dominant `<article>`, then `<main>`, then `[role="main"]`,
 * and otherwise falls back to `<body>`. On feed pages with several meaningful
 * articles (timelines, search results) the articles' nearest common ancestor
 * inside a main landmark is used instead, so every item's text is returned.
 * Navigation, headers, footers, asides and scripts are dropped. Text is
 * whitespace-collapsed and paginated with a character cursor so an agent can
 * page through a long document without blowing its context.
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

/** A single article is treated as the main content when it clearly dominates. */
const DOMINANT_ARTICLE_SHARE = 0.6;

function trimmedTextLength(el: Element): number {
  return (el.textContent ?? '').trim().length;
}

/** True when another `<article>` wraps this one; nested articles count as part of the outer one. */
function hasArticleAncestor(el: Element): boolean {
  let parent = el.parentElement;
  while (parent !== null) {
    if (parent.tagName === 'ARTICLE') {
      return true;
    }
    parent = parent.parentElement;
  }
  return false;
}

/** True when a stripped ancestor (nav, aside, …) would drop this element's text anyway. */
function hasStrippedAncestor(el: Element): boolean {
  let parent = el.parentElement;
  while (parent !== null) {
    if (isStrippedElement(parent)) {
      return true;
    }
    parent = parent.parentElement;
  }
  return false;
}

/** Top-level articles with text, ignoring nested ones and ones in stripped subtrees. */
function topLevelArticles(doc: Document): Element[] {
  return Array.from(doc.querySelectorAll('article')).filter(
    (el) => !hasArticleAncestor(el) && !hasStrippedAncestor(el) && trimmedTextLength(el) > 0,
  );
}

/** The nearest element that contains every given element (itself included). */
function nearestCommonAncestor(elements: Element[]): Element | null {
  const first = elements[0];
  if (first === undefined) {
    return null;
  }
  for (let node: Element | null = first; node !== null; node = node.parentElement) {
    if (elements.every((el) => node === el || node.contains(el))) {
      return node;
    }
  }
  return null;
}

/** Longest element matching `selector` that has text, if any. */
function longestWithText(doc: Document, selector: string): Element | undefined {
  let best: Element | undefined;
  let bestLength = 0;
  for (const candidate of Array.from(doc.querySelectorAll(selector))) {
    const length = trimmedTextLength(candidate);
    if (length > bestLength) {
      best = candidate;
      bestLength = length;
    }
  }
  return best;
}

/** Longest `<main>` / `[role="main"]` landmark, or the body when there is none. */
function pickMainContainer(doc: Document): Element {
  return longestWithText(doc, 'main') ?? longestWithText(doc, '[role="main"]') ?? doc.body ?? doc.documentElement;
}

/**
 * Pick the main-content element.
 *
 * A lone `<article>` wins outright, as does one holding at least 60% of the
 * article text (the rest are then small related-link items). When several
 * articles each carry meaningful text this is a feed, so the articles' nearest
 * common ancestor is used when it sits inside a main landmark; otherwise the
 * usual `<main>` / `[role="main"]` / body fallback applies.
 */
function selectMainContent(doc: Document): Element {
  const articles = topLevelArticles(doc);

  if (articles.length === 1) {
    return articles[0] as Element;
  }

  if (articles.length > 1) {
    const lengths = articles.map(trimmedTextLength);
    const total = lengths.reduce((sum, length) => sum + length, 0);
    const maxLength = Math.max(...lengths);
    if (total > 0 && maxLength / total >= DOMINANT_ARTICLE_SHARE) {
      return articles[lengths.indexOf(maxLength)] as Element;
    }

    const ancestor = nearestCommonAncestor(articles);
    const insideMainLandmark =
      ancestor !== null &&
      Array.from(doc.querySelectorAll('main, [role="main"]')).some((landmark) => landmark.contains(ancestor));
    if (ancestor !== null && insideMainLandmark) {
      return ancestor;
    }
  }

  return pickMainContainer(doc);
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
