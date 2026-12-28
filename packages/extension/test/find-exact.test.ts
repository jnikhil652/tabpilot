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

  it('picks by table row and by position', () => {
    document.body.innerHTML = `<table>
      <tr><td>SHEC1</td><td><input type="checkbox"></td><td><button>Edit</button></td></tr>
      <tr><td>SHEC2</td><td><input type="checkbox"></td><td><button>Edit</button></td></tr>
    </table>`;
    const at = (role: string, name: string, place: object) =>
      findExactElements(document, role, name, registry, place).map((m) => registry.resolve(m.ref));
    const [first, second] = document.querySelectorAll('button');
    expect(at('button', 'Edit', { row: 'shec2' })).toEqual([second]);
    expect(at('button', 'Edit', { nth: 1 })).toEqual([first]);
    expect(at('button', 'Edit', { row: 'SHEC2', nth: 2 })).toEqual([]);
    expect(at('button', 'Edit', { row: 'SHEC9' })).toEqual([]);
    expect(at('checkbox', '', { nth: 2 })).toEqual([document.querySelectorAll('input')[1]]);
  });

  it('finds clickable text without a role, innermost element only', () => {
    document.body.innerHTML = '<div><div id="in">Ready to ship</div></div><button>Ready to ship</button>';
    const found = findExactElements(document, 'generic', 'Ready to ship', registry);
    expect(found.map((m) => registry.resolve(m.ref))).toEqual([document.querySelector('#in')]);
    expect(findExactElements(document, 'generic', '', registry)).toEqual([]);
  });
});
