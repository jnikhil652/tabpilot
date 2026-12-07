/**
 * Local fuzzy finder for `find`. No model runs here: the query is tokenised and
 * scored against each element's role, accessible name, visible text,
 * placeholder, `aria-label`, `id` and `name`. Interactive elements get a small
 * boost so "search" prefers the search box over a paragraph that mentions it.
 *
 * Returns refs so the agent can then `click` / `form_input` by ref.
 */

import {
  collectElements,
  getAccessibleName,
  getRole,
  isInteractiveElement,
} from './a11y-tree';
import { refRegistry, type RefRegistry } from './refs';

export interface FindOptions {
  /** Maximum number of matches. Default 10. */
  limit?: number;
  /** Restrict results to interactive elements. */
  interactiveOnly?: boolean;
  /** Registry used to mint refs. Defaults to the shared singleton. */
  registry?: RefRegistry;
}

export interface FindMatch {
  ref: string;
  role: string;
  name: string;
  text: string;
  score: number;
  rect: { x: number; y: number; width: number; height: number };
}

const DEFAULT_LIMIT = 10;
const MAX_TEXT_CHARS = 200;
const INTERACTIVE_BOOST = 20;

const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

function normalize(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

function tokensOf(query: string): string[] {
  return normalize(query)
    .split(WORD_SPLIT)
    .filter((token) => token !== '');
}

/** True when every character of `needle` appears in order in `haystack`. */
function isSubsequence(needle: string, haystack: string): boolean {
  if (needle === '') {
    return false;
  }
  let index = 0;
  for (const char of haystack) {
    if (char === needle[index]) {
      index += 1;
      if (index === needle.length) {
        return true;
      }
    }
  }
  return false;
}

interface Fields {
  name: string;
  role: string;
  text: string;
  placeholder: string;
  ariaLabel: string;
  idName: string;
}

function scoreToken(token: string, fields: Fields): number {
  let best = 0;

  const rest = fields.name.split(WORD_SPLIT);
  if (rest.includes(token)) {
    best = Math.max(best, 35);
  }
  if (fields.name.startsWith(token)) {
    best = Math.max(best, 30);
  }
  if (fields.name.includes(token)) {
    best = Math.max(best, 22);
  }

  if (fields.role === token) {
    best = Math.max(best, 26);
  } else if (fields.role.includes(token)) {
    best = Math.max(best, 10);
  }

  if (fields.ariaLabel.includes(token)) {
    best = Math.max(best, 20);
  }
  if (fields.placeholder.includes(token)) {
    best = Math.max(best, 18);
  }
  if (fields.idName.includes(token)) {
    best = Math.max(best, 14);
  }
  if (fields.text.includes(token)) {
    best = Math.max(best, 8);
  }

  if (best === 0 && isSubsequence(token, fields.name)) {
    best = 4;
  }

  return best;
}

function scoreCandidate(query: string, tokens: readonly string[], fields: Fields): number {
  let score = 0;
  for (const token of tokens) {
    score += scoreToken(token, fields);
  }
  if (score === 0) {
    return 0;
  }

  const normalizedQuery = normalize(query);
  if (fields.name === normalizedQuery) {
    score += 80;
  } else if (fields.name.startsWith(normalizedQuery)) {
    score += 30;
  } else if (fields.name.includes(normalizedQuery)) {
    score += 15;
  }

  return score;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

/**
 * Fuzzy-match `query` against the page below `root`, best match first.
 */
export function findElements(
  root: Document | Element,
  query: string,
  options: FindOptions = {},
): FindMatch[] {
  const registry = options.registry ?? refRegistry;
  const interactiveOnly = options.interactiveOnly ?? false;
  const requestedLimit = options.limit ?? DEFAULT_LIMIT;
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.floor(requestedLimit)) : DEFAULT_LIMIT;

  const tokens = tokensOf(query);
  if (tokens.length === 0) {
    return [];
  }

  const scored: Array<{ el: Element; score: number }> = [];

  for (const el of collectElements(root)) {
    const interactive = isInteractiveElement(el);
    if (interactiveOnly && !interactive) {
      continue;
    }

    const role = getRole(el) ?? '';
    const name = getAccessibleName(el);
    const text = normalize(el.textContent ?? '');
    if (name === '' && text === '' && role === '') {
      continue;
    }

    const fields: Fields = {
      name: normalize(name),
      role,
      text: truncate(text, MAX_TEXT_CHARS),
      placeholder: normalize(el.getAttribute('placeholder') ?? ''),
      ariaLabel: normalize(el.getAttribute('aria-label') ?? ''),
      idName: normalize(`${el.getAttribute('id') ?? ''} ${el.getAttribute('name') ?? ''}`),
    };

    let score = scoreCandidate(query, tokens, fields);
    if (score === 0) {
      continue;
    }
    if (interactive) {
      score += INTERACTIVE_BOOST;
    }
    scored.push({ el, score });
  }

  scored.sort((a, b) => b.score - a.score);

  const matches: FindMatch[] = [];
  for (const { el, score } of scored.slice(0, limit)) {
    const rect = el.getBoundingClientRect();
    matches.push({
      ref: registry.assign(el),
      role: getRole(el) ?? '',
      name: getAccessibleName(el),
      text: truncate(normalize(el.textContent ?? ''), MAX_TEXT_CHARS),
      score,
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    });
  }
  return matches;
}
