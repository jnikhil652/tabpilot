// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';

import { buildA11yTree } from '../src/content/a11y-tree';
import { RefRegistry } from '../src/content/refs';

beforeEach(() => {
  document.body.innerHTML = '';
});

function nest(depth: number, inner: string): string {
  return `${'<div>'.repeat(depth)}${inner}${'</div>'.repeat(depth)}`;
}

describe('buildA11yTree emitted depth', () => {
  it('finds a button nested 40 plain divs deep under main with default options', () => {
    document.body.innerHTML = `<main>${nest(40, '<button>Deep save</button>')}</main>`;

    const result = buildA11yTree(document, { registry: new RefRegistry() });

    expect(result.tree).toMatch(/\[ref_\d+] button "Deep save"/);
    expect(result.truncated).toBe(false);
    // Indentation follows emitted depth (main -> button), not DOM depth.
    const buttonLine = result.tree.split('\n').find((line) => line.includes('button "Deep save"'));
    expect(buttonLine).toBeDefined();
    expect(buttonLine?.startsWith('  [ref_')).toBe(true);
    expect(buttonLine?.startsWith('    ')).toBe(false);
  });

  it('lists feed articles and their links even when each is nested 25 divs deep', () => {
    const articles = [1, 2, 3]
      .map((index) =>
        nest(
          25,
          `<p>Tweet ${index} body</p><a href="/tweet/${index}">Reply ${index}</a>`,
        ),
      )
      .map((inner) => `<article>${inner}</article>`)
      .join('');
    document.body.innerHTML = `<section role="feed">${articles}</section>`;

    const result = buildA11yTree(document, { registry: new RefRegistry() });

    const lines = result.tree.split('\n');
    const articleLines = lines.filter((line) => /\barticle\b/.test(line));
    expect(articleLines).toHaveLength(3);
    for (const line of articleLines) {
      expect(line).toMatch(/\[ref_\d+] article/);
    }
    expect(result.tree).toMatch(/\[ref_\d+] feed/);
    expect(result.tree).toContain('link "Reply 1"');
    expect(result.tree).toContain('link "Reply 2"');
    expect(result.tree).toContain('link "Reply 3"');
    expect(result.truncated).toBe(false);
  });

  it('lists slotted light-DOM content exactly once', () => {
    if (!customElements.get('x-slot-panel')) {
      customElements.define('x-slot-panel', class extends HTMLElement {});
    }
    document.body.innerHTML = '<x-slot-panel><button>Save</button></x-slot-panel>';
    const host = document.querySelector('x-slot-panel');
    if (host === null) {
      throw new Error('fixture missing shadow host');
    }
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<div><slot></slot></div>';

    const result = buildA11yTree(document, { registry: new RefRegistry() });

    const buttonLines = result.tree
      .split('\n')
      .filter((line) => line.includes('button "Save"'));
    expect(buttonLines).toHaveLength(1);
    expect(buttonLines[0]).toMatch(/\[ref_\d+] button "Save"/);
  });

  it('still cuts emitted nesting beyond maxDepth', () => {
    document.body.innerHTML =
      '<main><ul><li><a href="/x">Link text</a></li></ul></main>';

    const result = buildA11yTree(document, {
      registry: new RefRegistry(),
      maxDepth: 2,
    });

    expect(result.tree).toContain('main');
    expect(result.tree).toContain('list');
    expect(result.tree).not.toContain('link "Link text"');
    expect(result.tree).not.toContain('Link text');
    expect(result.truncated).toBe(true);
  });
});
