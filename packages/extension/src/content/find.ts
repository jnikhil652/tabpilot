/**
 * Local fuzzy finder for `find`. No model runs here: the query is tokenised and
 * scored against each element's role, accessible name, visible text,
 * placeholder, `aria-label`, `id` and `name`. Interactive elements get a small
 * boost so "search" prefers the search box over a paragraph that mentions it.
 *
 * Natural-language crumbs are peeled off before scoring: stopwords and colour
 * words are dropped, role words ("button", "field", …) boost a matching role
 * instead of having to appear in the name, synonyms count as weaker hits,
 * ordinals pick the Nth tied top hit in document order, and position words
 * ("top", "header", …) add a soft boost from landmarks or the bounding rect.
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
/** Whole-query accessible-name equality. Kept above role + position + meaningful. */
const EXACT_NAME_BONUS = 200;
/** Name matches once stopwords are ignored ("Add to cart" vs "add cart"). */
const MEANINGFUL_EXACT_BONUS = 80;
const ROLE_BOOST = 48;
/**
 * Pages hide what sits behind an open dialog with `aria-hidden` or `inert`.
 * X keeps a second "What's happening?" box there, and typing into it went to
 * the dialog's box instead. Such matches stay listed, but after the rest.
 */
const HIDDEN_PENALTY = 1000;
const POSITION_EACH = 12;
const POSITION_CAP = 24;
const SYNONYM_SCALE = 0.4;

const WORD_SPLIT = /[^\p{L}\p{N}]+/u;

const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'to',
  'for',
  'of',
  'on',
  'in',
  'at',
  'with',
  'please',
  'element',
  'elements',
  'thing',
  'things',
  'and',
  'or',
]);

const COLOR_WORDS = new Set([
  'red',
  'blue',
  'green',
  'yellow',
  'orange',
  'purple',
  'violet',
  'pink',
  'black',
  'white',
  'gray',
  'grey',
  'brown',
  'cyan',
  'magenta',
  'teal',
  'indigo',
  'gold',
  'silver',
  'beige',
  'maroon',
  'navy',
  'lime',
  'olive',
  'aqua',
  'fuchsia',
  'tan',
  'coral',
  'crimson',
]);

const POSITION_WORDS = new Set([
  'top',
  'bottom',
  'left',
  'right',
  'header',
  'footer',
  'sidebar',
]);

const ORDINAL_WORDS: Readonly<Record<string, number | 'last'>> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
  last: 'last',
};

/** Role-ish query words → ARIA roles they should boost. */
const ROLE_WORDS: Readonly<Record<string, readonly string[]>> = {
  button: ['button'],
  btn: ['button'],
  link: ['link'],
  field: ['textbox', 'searchbox', 'combobox'],
  input: ['textbox', 'searchbox', 'combobox'],
  textbox: ['textbox', 'searchbox', 'combobox'],
  box: ['textbox', 'searchbox', 'combobox'],
  checkbox: ['checkbox'],
  radio: ['radio'],
  dropdown: ['combobox', 'listbox'],
  select: ['combobox', 'listbox'],
  tab: ['tab'],
  menu: ['menu', 'menuitem', 'menuitemcheckbox', 'menuitemradio'],
  menuitem: ['menu', 'menuitem', 'menuitemcheckbox', 'menuitemradio'],
  image: ['img', 'image'],
  icon: ['img', 'image'],
  heading: ['heading'],
  title: ['heading'],
};

/**
 * Role words that are also common labels. In "title field" the last word is the
 * role and "title" is the name.
 */
const LABEL_LIKE_ROLES = new Set(['title', 'image', 'link', 'icon', 'tab', 'heading']);

const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ['search', 'find', 'query'],
  ['login', 'sign in', 'log in'],
  ['signup', 'sign up', 'register'],
  ['cart', 'basket'],
  ['close', 'dismiss', 'x'],
  ['submit', 'send', 'continue'],
  ['settings', 'preferences'],
];

const SYNONYM_BY_FORM = new Map<string, readonly string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const form of group) {
    SYNONYM_BY_FORM.set(form, group);
  }
}

function normalize(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

function tokensOf(query: string): string[] {
  return normalize(query)
    .split(WORD_SPLIT)
    .filter((token) => token !== '');
}

function meaningfulName(name: string): string {
  return name
    .split(WORD_SPLIT)
    .filter((word) => word !== '' && !STOPWORDS.has(word))
    .join(' ');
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

function includesPhrase(haystack: string, phrase: string): boolean {
  const words = haystack.split(WORD_SPLIT).filter((word) => word !== '');
  const needles = phrase.split(' ').filter((word) => word !== '');
  if (needles.length === 0 || words.length < needles.length) {
    return false;
  }
  for (let start = 0; start <= words.length - needles.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < needles.length; offset += 1) {
      if (words[start + offset] !== needles[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return true;
    }
  }
  return false;
}

function ordinalFromToken(token: string): number | 'last' | null {
  const named = ORDINAL_WORDS[token];
  if (named !== undefined) {
    return named;
  }
  const match = /^(\d+)(?:st|nd|rd|th)$/.exec(token);
  if (match === null) {
    return null;
  }
  const value = Number.parseInt(match[1] ?? '', 10);
  return value > 0 ? value : null;
}

function absorbPhrases(tokens: readonly string[]): string[] {
  const absorbed: string[] = [];
  let index = 0;
  while (index < tokens.length) {
    const current = tokens[index] ?? '';
    const next = tokens[index + 1];
    if (next !== undefined && SYNONYM_BY_FORM.has(`${current} ${next}`)) {
      absorbed.push(`${current} ${next}`);
      index += 2;
      continue;
    }
    absorbed.push(current);
    index += 1;
  }
  return absorbed;
}

interface ParsedQuery {
  ordinal: number | 'last' | null;
  roles: Set<string>;
  positions: Set<string>;
  contentTokens: string[];
  normalizedQuery: string;
}

function parseQuery(query: string): ParsedQuery {
  let ordinal: number | 'last' | null = null;
  const hash = /#(\d+)/.exec(query);
  if (hash !== null) {
    const value = Number.parseInt(hash[1] ?? '', 10);
    if (value > 0) {
      ordinal = value;
    }
  }

  const roles = new Set<string>();
  const positions = new Set<string>();
  const contentTokens: string[] = [];

  const tokens = absorbPhrases(tokensOf(query.replace(/#\d+/g, ' ')));
  for (const [position, token] of tokens.entries()) {
    const asOrdinal = ordinalFromToken(token);
    if (asOrdinal !== null) {
      if (ordinal === null) {
        ordinal = asOrdinal;
      }
      continue;
    }
    if (COLOR_WORDS.has(token)) {
      continue;
    }
    if (POSITION_WORDS.has(token)) {
      positions.add(token);
      continue;
    }
    const mapped = ROLE_WORDS[token];
    const labelsNextRole =
      LABEL_LIKE_ROLES.has(token) &&
      tokens.slice(position + 1).some((later) => ROLE_WORDS[later] !== undefined);
    if (mapped !== undefined && !labelsNextRole) {
      for (const role of mapped) {
        roles.add(role);
      }
      continue;
    }
    if (STOPWORDS.has(token)) {
      continue;
    }
    contentTokens.push(token);
  }

  // "top" on its own is still a text query. Position is only a hint when the
  // rest of the query names a target.
  if (contentTokens.length === 0 && roles.size === 0 && positions.size > 0) {
    contentTokens.push(...positions);
    positions.clear();
  }

  return {
    ordinal,
    roles,
    positions,
    contentTokens,
    normalizedQuery: normalize(query),
  };
}

interface Fields {
  name: string;
  role: string;
  text: string;
  placeholder: string;
  ariaLabel: string;
  idName: string;
}

function scoreExactWord(token: string, fields: Fields): number {
  const points = (value: string, score: number): number =>
    value.split(WORD_SPLIT).includes(token) ? score : 0;
  return Math.max(
    points(fields.name, 35),
    points(fields.ariaLabel, 20),
    points(fields.placeholder, 18),
    points(fields.idName, 14),
    points(fields.text, 8),
  );
}

function scoreWord(token: string, fields: Fields, fuzzy: boolean): number {
  if (token.length <= 1) {
    return scoreExactWord(token, fields);
  }

  let best = 0;
  const nameWords = fields.name.split(WORD_SPLIT);
  if (nameWords.includes(token)) {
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

  if (fuzzy && best === 0 && isSubsequence(token, fields.name)) {
    best = 4;
  }

  return best;
}

function scorePhrase(phrase: string, fields: Fields): number {
  let best = 0;
  if (includesPhrase(fields.name, phrase)) {
    best = Math.max(best, 35);
  }
  if (includesPhrase(fields.ariaLabel, phrase)) {
    best = Math.max(best, 20);
  }
  if (includesPhrase(fields.placeholder, phrase)) {
    best = Math.max(best, 18);
  }
  if (includesPhrase(fields.idName, phrase)) {
    best = Math.max(best, 14);
  }
  if (includesPhrase(fields.text, phrase)) {
    best = Math.max(best, 8);
  }
  return best;
}

function scoreForm(form: string, fields: Fields, fuzzy: boolean): number {
  return form.includes(' ') ? scorePhrase(form, fields) : scoreWord(form, fields, fuzzy);
}

function weaker(score: number): number {
  if (score <= 0) {
    return 0;
  }
  return Math.max(1, Math.round(score * SYNONYM_SCALE));
}

/** Direct token hit, or a discounted hit on a listed synonym. */
function scoreContentToken(token: string, fields: Fields): number {
  const direct = scoreForm(token, fields, true);
  let best = direct;
  const group = SYNONYM_BY_FORM.get(token);
  if (group === undefined) {
    return best;
  }
  for (const alt of group) {
    if (alt === token) {
      continue;
    }
    best = Math.max(best, weaker(scoreForm(alt, fields, false)));
  }
  return best;
}

function scoreCandidate(parsed: ParsedQuery, fields: Fields): number {
  const { contentTokens, roles, normalizedQuery } = parsed;

  if (contentTokens.length === 0) {
    return roles.has(fields.role) ? ROLE_BOOST : 0;
  }

  let score = 0;
  let hit = false;
  for (const token of contentTokens) {
    const part = scoreContentToken(token, fields);
    if (part > 0) {
      hit = true;
    }
    score += part;
  }
  if (!hit) {
    return 0;
  }

  if (roles.has(fields.role)) {
    score += ROLE_BOOST;
  }

  const contentQuery = contentTokens.join(' ');
  if (fields.name === normalizedQuery && fields.name !== '') {
    score += EXACT_NAME_BONUS;
  } else if (
    contentQuery !== '' &&
    meaningfulName(fields.name) === contentQuery &&
    // "search field" must not prefer a radio button that is called "Search".
    (roles.size === 0 || roles.has(fields.role))
  ) {
    score += MEANINGFUL_EXACT_BONUS;
  } else if (fields.name.startsWith(normalizedQuery)) {
    score += 30;
  } else if (fields.name.includes(normalizedQuery)) {
    score += 15;
  }

  return score;
}

/** Inside an `aria-hidden="true"` or `inert` subtree, crossing shadow roots. */
function insideHiddenSubtree(el: Element): boolean {
  let current: Element | null = el;
  while (current !== null) {
    if (current.getAttribute('aria-hidden') === 'true' || current.hasAttribute('inert')) {
      return true;
    }
    const parent: Element | null = current.parentElement;
    if (parent !== null) {
      current = parent;
      continue;
    }
    const root = current.getRootNode();
    current = root instanceof ShadowRoot ? root.host : null;
  }
  return false;
}

function inLandmark(el: Element, hint: string): boolean {
  let current: Element | null = el;
  while (current !== null) {
    const tag = current.tagName;
    const role = getRole(current);
    if ((hint === 'header' || hint === 'top') && (tag === 'HEADER' || role === 'banner')) {
      return true;
    }
    if ((hint === 'footer' || hint === 'bottom') && (tag === 'FOOTER' || role === 'contentinfo')) {
      return true;
    }
    if (
      (hint === 'sidebar' || hint === 'left' || hint === 'right') &&
      (tag === 'ASIDE' || role === 'complementary')
    ) {
      return true;
    }
    if (hint === 'sidebar' && (tag === 'NAV' || role === 'navigation')) {
      return true;
    }
    current = current.parentElement;
  }
  return false;
}

interface Bounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  spanX: number;
  spanY: number;
}

function layoutBounds(elements: readonly Element[]): Bounds | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let active = false;
  for (const el of elements) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) {
      continue;
    }
    active = true;
    minX = Math.min(minX, rect.left);
    minY = Math.min(minY, rect.top);
    maxX = Math.max(maxX, rect.right);
    maxY = Math.max(maxY, rect.bottom);
  }
  if (!active) {
    return null;
  }
  return { minX, minY, maxX, maxY, spanX: maxX - minX, spanY: maxY - minY };
}

function inRegion(hint: string, rect: DOMRect, bounds: Bounds): boolean {
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  const tX = bounds.spanX > 1 ? (centerX - bounds.minX) / bounds.spanX : 0.5;
  const tY = bounds.spanY > 1 ? (centerY - bounds.minY) / bounds.spanY : 0.5;
  switch (hint) {
    case 'top':
    case 'header':
      return bounds.spanY > 1 && tY <= 0.35;
    case 'bottom':
    case 'footer':
      return bounds.spanY > 1 && tY >= 0.65;
    case 'left':
      return bounds.spanX > 1 && tX <= 0.35;
    case 'right':
      return bounds.spanX > 1 && tX >= 0.65;
    case 'sidebar':
      return bounds.spanX > 1 && (tX <= 0.25 || tX >= 0.75);
    default:
      return false;
  }
}

function positionBonus(el: Element, hints: ReadonlySet<string>, bounds: Bounds | null): number {
  if (hints.size === 0) {
    return 0;
  }
  const rect = el.getBoundingClientRect();
  const hasBox = rect.width > 0 || rect.height > 0;
  let bonus = 0;
  for (const hint of hints) {
    if (inLandmark(el, hint)) {
      bonus += POSITION_EACH;
      continue;
    }
    if (hasBox && bounds !== null && inRegion(hint, rect, bounds)) {
      bonus += POSITION_EACH;
    }
  }
  return Math.min(bonus, POSITION_CAP);
}

interface Scored {
  el: Element;
  score: number;
  index: number;
}

/**
 * Move the Nth member of the top tied group to the front. The group is already
 * in document order. Out-of-range ordinals leave the list alone.
 */
function applyOrdinal(items: readonly Scored[], ordinal: number | 'last' | null): Scored[] {
  if (ordinal === null || items.length === 0) {
    return [...items];
  }
  const best = items[0]?.score ?? 0;
  const group = items.filter((item) => item.score === best);
  const pick = ordinal === 'last' ? group.length - 1 : ordinal - 1;
  const chosen = group[pick];
  if (chosen === undefined || pick <= 0) {
    return [...items];
  }
  return [chosen, ...items.filter((item) => item !== chosen)];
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

  const parsed = parseQuery(query);
  if (parsed.contentTokens.length === 0 && parsed.roles.size === 0) {
    return [];
  }

  const scored: Scored[] = [];
  let index = 0;

  for (const el of collectElements(root)) {
    const docIndex = index;
    index += 1;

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

    let score = scoreCandidate(parsed, fields);
    // A query made only of role words, such as "Title", can also be a label.
    if (parsed.contentTokens.length === 0 && fields.name === parsed.normalizedQuery) {
      score = Math.max(score, EXACT_NAME_BONUS);
    }
    if (score === 0) {
      continue;
    }
    if (interactive) {
      score += INTERACTIVE_BOOST;
    }
    if (insideHiddenSubtree(el)) {
      score -= HIDDEN_PENALTY;
    }
    scored.push({ el, score, index: docIndex });
  }

  const bounds = parsed.positions.size > 0 ? layoutBounds(scored.map((item) => item.el)) : null;
  if (parsed.positions.size > 0) {
    for (const item of scored) {
      item.score += positionBonus(item.el, parsed.positions, bounds);
    }
  }

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const ordered = applyOrdinal(scored, parsed.ordinal);

  const matches: FindMatch[] = [];
  for (const { el, score } of ordered.slice(0, limit)) {
    const rect = el.getBoundingClientRect();
    matches.push({
      ref: registry.assign(el),
      role: getRole(el) ?? '',
      // A clickable container is named after everything inside it.
      name: truncate(getAccessibleName(el), MAX_TEXT_CHARS),
      text: truncate(normalize(el.textContent ?? ''), MAX_TEXT_CHARS),
      score,
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    });
  }
  return matches;
}

/** Return every exact accessible role/name match without fuzzy ranking or limits. */
/** Up to three elements a flow could use instead of a target that is gone. */
export function suggestTargets(
  root: Document,
  role: string,
  name: string,
  registry: RefRegistry = refRegistry,
): { role: string; name: string }[] {
  const wanted = normalize(role);
  const usable = (match: { role: string; name: string }): boolean =>
    match.role !== '' &&
    match.name !== '' &&
    match.name.length <= 160 &&
    findExactElements(root, match.role, match.name, registry).length === 1;
  const ranked = findElements(root, name, { limit: 20, registry });
  const similar = [
    ...ranked.filter((match) => normalize(match.role) === wanted),
    ...ranked.filter((match) => normalize(match.role) !== wanted && match.score >= EXACT_NAME_BONUS),
  ].filter(usable);
  // A full rename shares no words. Offer the same kind of element only when
  // there are few enough for that to mean something.
  const sameRole = [...collectElements(root)]
    .filter((el) => el.ownerDocument === root && normalize(getRole(el) ?? '') === wanted)
    .slice(0, 4)
    .map((el) => ({ role: getRole(el) ?? '', name: getAccessibleName(el) }));
  const others = sameRole.length <= 3 ? sameRole.filter(usable) : [];
  const seen = new Set<string>();
  return [...similar, ...others]
    .filter((match) => {
      const key = `${match.role}|${normalize(match.name)}`;
      return seen.has(key) ? false : (seen.add(key), true);
    })
    .slice(0, 3)
    .map((match) => ({ role: match.role, name: match.name }));
}

/** Role used for clickable text without a role of its own, such as a styled div. */
export const GENERIC_ROLE = 'generic';
/** Longer text belongs to a container, not to one control. */
const MAX_GENERIC_NAME = 160;

export interface TargetPlace {
  /** Counted from 1, after `row`. */
  nth?: number;
  /** Only elements in a table row that contains this text. */
  row?: string;
}

export function findExactElements(
  root: Document,
  role: string,
  name: string,
  registry: RefRegistry = refRegistry,
  place: TargetPlace = {},
): FindMatch[] {
  const expectedRole = normalize(role);
  const expectedName = normalize(name);
  const generic = expectedRole === GENERIC_ROLE;
  if (generic && (expectedName === '' || expectedName.length > MAX_GENERIC_NAME)) return [];
  let found: Element[] = [];
  for (const el of collectElements(root)) {
    // Iframe nodes report coordinates in their own viewport. Until flow actions
    // support frame-relative CDP sessions, keep targets in the top document.
    if (el.ownerDocument !== root) continue;
    if (
      normalize(getRole(el) ?? GENERIC_ROLE) !== expectedRole ||
      normalize(getAccessibleName(el)) !== expectedName
    ) {
      continue;
    }
    found.push(el);
  }
  if (generic) {
    // Wrappers repeat the text of the element inside them. Keep the innermost.
    found = found.filter((el) => !found.some((other) => other !== el && el.contains(other)));
  }
  // Sites often keep a hidden copy for another screen size. It cannot be used,
  // so it does not make a visible element ambiguous.
  const visible = found.length > 1 ? found.filter(isRendered) : found;
  let chosen = visible.length > 0 ? visible : found;
  if (place.row !== undefined) {
    const text = normalize(place.row);
    chosen = chosen.filter((el) =>
      normalize(el.closest('tr, [role="row"]')?.textContent ?? '').includes(text),
    );
  }
  if (place.nth !== undefined) chosen = chosen.slice(place.nth - 1, place.nth);
  return chosen.map((el) => {
    const rect = el.getBoundingClientRect();
    return {
      ref: registry.assign(el),
      role: getRole(el) ?? (generic ? GENERIC_ROLE : ''),
      name: getAccessibleName(el),
      text: truncate(normalize(el.textContent ?? ''), MAX_TEXT_CHARS),
      score: 1,
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    };
  });
}

function isRendered(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  return (
    rect.width > 0 &&
    rect.height > 0 &&
    (typeof el.checkVisibility !== 'function' || el.checkVisibility({ visibilityProperty: true }))
  );
}
