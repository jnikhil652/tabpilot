/** Read one value or table for a saved flow. Never returns password fields. */

const MAX_TEXT = 20_000;
const MAX_ROWS = 500;

const clean = (value: string): string => value.replace(/\s+/g, ' ').trim();

export function extractText(el: Element): string {
  if (el instanceof HTMLInputElement && el.type === 'password') {
    throw new Error('password fields cannot be extracted');
  }
  const value =
    el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement
      ? el.value
      : el instanceof HTMLSelectElement
        ? (el.selectedOptions[0]?.textContent ?? '')
        : ((el as HTMLElement).innerText ?? el.textContent ?? '');
  return clean(value).slice(0, MAX_TEXT);
}

export function extractTable(el: Element): string[][] {
  const rows = [...el.querySelectorAll('tr, [role="row"]')].filter(
    (row) => row.closest('table, [role="table"], [role="grid"]') === el,
  );
  if (rows.length === 0) throw new Error('the target is not a table');
  if (rows.length > MAX_ROWS) throw new Error(`the table has more than ${MAX_ROWS} rows`);
  return rows.map((row) =>
    [
      ...row.querySelectorAll(
        'th, td, [role="cell"], [role="gridcell"], [role="columnheader"], [role="rowheader"]',
      ),
    ]
      .filter((cell) => cell.closest('tr, [role="row"]') === row)
      .map((cell) => clean((cell as HTMLElement).innerText ?? cell.textContent ?? '').slice(0, 2000)),
  );
}

/** The first group of the first match, or undefined when the text is not there. */
export function extractPattern(text: string, pattern: string): string | undefined {
  const value = new RegExp(pattern).exec(text)?.[1];
  return value === undefined ? undefined : clean(value).slice(0, MAX_TEXT);
}

/**
 * Is this text anywhere the user could see it? Account names often sit only in
 * the label of an avatar button, so labels count as well. Field values do not:
 * an agent could type them.
 */
export function pageHasText(doc: Document, text: string): boolean {
  const wanted = clean(text).toLowerCase();
  if (wanted === '') return false;
  const has = (value: string | null | undefined): boolean =>
    clean(value ?? '').toLowerCase().includes(wanted);
  if (has(doc.body?.innerText ?? doc.body?.textContent)) return true;
  return [...doc.querySelectorAll('[aria-label], [alt], [title]')].some(
    (el) => has(el.getAttribute('aria-label')) || has(el.getAttribute('alt')) || has(el.getAttribute('title')),
  );
}

/** Also looks inside open shadow roots, where many login forms live. */
export function hasPasswordField(root: Document | ShadowRoot): boolean {
  if (root.querySelector('input[type="password" i]') !== null) return true;
  return [...root.querySelectorAll('*')].some(
    (el) => el.shadowRoot !== null && hasPasswordField(el.shadowRoot),
  );
}
