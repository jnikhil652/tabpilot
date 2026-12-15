// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';

import { getRefTarget } from '../src/content/dom-actions';
import { extractPattern, extractTable, extractText } from '../src/content/extract';
import { findElements, findExactElements, suggestTargets } from '../src/content/find';
import { describeElement } from '../src/content/recorder';
import { RefRegistry } from '../src/content/refs';

beforeEach(() => {
  document.body.innerHTML = '';
});
const $ = (selector: string): Element => document.querySelector(selector)!;

describe('extract', () => {
  it('reads text and field values but never a password', () => {
    document.body.innerHTML = '<p>  Two\n words </p><input id="a" value="x1"><input id="p" type="password" value="hunter2">';
    expect(extractText($('p'))).toBe('Two words');
    expect(extractText($('#a'))).toBe('x1');
    expect(() => extractText($('#p'))).toThrow('password');
  });

  it('reads a table and keeps a nested table out of its rows', () => {
    document.body.innerHTML =
      '<table id="t"><tr><th>Id</th><th>Sum</th></tr><tr><td>A1</td><td><table><tr><td>in</td></tr></table></td></tr></table><p></p>';
    expect(extractTable($('#t'))).toEqual([['Id', 'Sum'], ['A1', 'in']]);
    expect(() => extractTable($('p'))).toThrow('not a table');
  });

  it('returns the group of a pattern, or nothing', () => {
    expect(extractPattern('Total: 1,234 today', 'Total: ([\\d,]+)')).toBe('1,234');
    expect(extractPattern('nothing', 'Total: (.+)')).toBeUndefined();
  });
});

describe('suggestTargets', () => {
  const suggest = (name: string) => suggestTargets(document, 'button', name, new RefRegistry());
  it('offers similar unique elements of the same role first', () => {
    document.body.innerHTML = '<a href="/s">Save draft</a><button>Save changes</button><button>Cancel</button>';
    expect(suggest('Save')[0]).toEqual({ role: 'button', name: 'Save changes' });
  });
  it('covers a full rename only when there are few candidates, and skips duplicates', () => {
    document.body.innerHTML = '<button>Store</button>';
    expect(suggest('Save')).toEqual([{ role: 'button', name: 'Store' }]);
    document.body.innerHTML = '<button>Store</button>'.repeat(2);
    expect(suggest('Save')).toEqual([]);
    document.body.innerHTML = ['A1', 'B1', 'C1', 'D1'].map((n) => `<button>${n}</button>`).join('');
    expect(suggest('Save')).toEqual([]);
  });
});

describe('names on real pages', () => {
  const box = (el: Element, width: number): void => {
    el.getBoundingClientRect = () => ({ left: 0, top: 0, width, height: width }) as DOMRect;
  };
  it('ignores a hidden copy but not a second visible one', () => {
    document.body.innerHTML = '<button>Go</button><button>Go</button>';
    const [a, b] = [...document.querySelectorAll('button')];
    const count = (): number => findExactElements(document, 'button', 'Go', new RefRegistry()).length;
    box(a!, 0); box(b!, 40);
    expect(count()).toBe(1);
    box(a!, 40);
    expect(count()).toBe(2);
  });
  it('shortens the name of a clickable container', () => {
    document.body.innerHTML = `<div tabindex="0">Search ${'word '.repeat(500)}</div>`;
    const [match] = findElements(document, 'search', { registry: new RefRegistry() });
    expect(match!.name.length).toBeLessThanOrEqual(203);
    const target = describeElement($('div'));
    expect(target.name.length).toBeLessThanOrEqual(160);
    expect(target.unique).toBe(false);
  });
  it('prefers a field over a radio button with the exact name', () => {
    document.body.innerHTML =
      '<label><input type="radio">Search</label><input aria-label="Search with Duck">';
    expect(findElements(document, 'search field', { registry: new RefRegistry() })[0]!.role).toBe('textbox');
  });
});

describe('covered targets', () => {
  it('reports what is on top, but not wrappers, children or labels', () => {
    document.body.innerHTML =
      '<div id="wrap"><button>Go <i>x</i></button></div><div id="cover" role="dialog" aria-label="Cookies"></div><label><input type="checkbox"><b>Yes</b></label>';
    const registry = new RefRegistry();
    const coverOf = (target: string, hit: string): string | undefined => {
      document.elementFromPoint = () => $(hit);
      return getRefTarget(registry.assign($(target)), registry).coveredBy;
    };
    expect(coverOf('button', '#cover')).toBe('dialog "Cookies"');
    expect(coverOf('button', 'i')).toBeUndefined();
    expect(coverOf('button', '#wrap')).toBeUndefined();
    expect(coverOf('input', 'b')).toBeUndefined();
    Reflect.deleteProperty(document, 'elementFromPoint');
  });
});
