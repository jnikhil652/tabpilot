// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';

import { findExactElements } from '../src/content/find';
import { RefRegistry } from '../src/content/refs';

let registry: RefRegistry;

beforeEach(() => {
  document.body.innerHTML = '';
  registry = new RefRegistry();
});

describe('findExactElements', () => {
  it('returns every exact role and accessible-name match without fuzzy ranking', () => {
    document.body.innerHTML = `
      <button>Save</button>
      <button aria-label="Save">different visible text</button>
      <button>Save draft</button>
    `;

    const matches = findExactElements(document, 'button', 'Save', registry);
    expect(matches).toHaveLength(2);
    expect(matches.every((match) => match.name === 'Save' && match.role === 'button')).toBe(true);
  });

  it('excludes iframe targets whose coordinates belong to another viewport', () => {
    const iframe = document.createElement('iframe');
    document.body.append(iframe);
    const frameDocument = iframe.contentDocument;
    if (frameDocument === null) throw new Error('iframe document unavailable');
    frameDocument.body.innerHTML = '<button>Continue</button>';
    document.body.insertAdjacentHTML('beforeend', '<button>Continue</button>');

    expect(findExactElements(document, 'button', 'Continue', registry)).toHaveLength(1);
  });
});
