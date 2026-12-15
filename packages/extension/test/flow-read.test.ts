// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';

import { extractPattern, extractTable, extractText } from '../src/content/extract';
import { suggestTargets } from '../src/content/find';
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
