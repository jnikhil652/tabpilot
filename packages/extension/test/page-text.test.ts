// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';

import { extractPageText } from '../src/content/page-text';

beforeEach(() => {
  document.body.innerHTML = '';
  document.title = '';
});

describe('extractPageText articles', () => {
  it('returns every tweet on a feed page with several articles in main', () => {
    document.body.innerHTML = `
      <main>
        <article>@alice text 1</article>
        <article>@bob text 2</article>
        <article>@carol text 3</article>
        <article>@dan text 4</article>
        <article>@erin text 5</article>
      </main>
    `;

    const result = extractPageText(document);

    const needles = ['@alice text 1', '@bob text 2', '@carol text 3', '@dan text 4', '@erin text 5'];
    let previousIndex = -1;
    for (const needle of needles) {
      const index = result.text.indexOf(needle);
      expect(index, needle).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }
    // Articles are block elements, so items land on separate lines.
    expect(result.text).toMatch(/@alice text 1\n+@bob text 2/);
    expect(result.text).toMatch(/@dan text 4\n+@erin text 5/);
  });

  it('returns a lone blog article and drops nav and sidebar chrome', () => {
    const articleBody = 'The quick brown fox jumps over the lazy dog. '.repeat(10).trim();
    document.body.innerHTML = `
      <nav><a href="/">Navigation only</a></nav>
      <main>
        <article>
          <h1>Field guide</h1>
          <p>${articleBody}</p>
        </article>
        <aside>Sidebar only teaser text</aside>
      </main>
    `;

    const result = extractPageText(document);

    expect(result.text).toContain('Field guide');
    expect(result.text).toContain('The quick brown fox jumps over the lazy dog.');
    expect(result.text).not.toContain('Navigation only');
    expect(result.text).not.toContain('Sidebar only');
  });

  it('returns only the big article when other articles are tiny related links', () => {
    const bigBody = 'This is the main story with plenty of detail to read. '.repeat(20).trim();
    document.body.innerHTML = `
      <main>
        <article><p>${bigBody}</p></article>
        <article>Related: one</article>
        <article>Related: two</article>
      </main>
    `;

    const result = extractPageText(document);

    expect(result.text).toBe(bigBody);
    expect(result.text).not.toContain('Related');
  });

  it('paginates across all articles on a feed page', () => {
    const filler = 'lorem ipsum dolor sit amet '.repeat(8).trim();
    document.body.innerHTML = `
      <main>
        <article>@alice ${filler} end1</article>
        <article>@bob ${filler} end2</article>
        <article>@carol ${filler} end3</article>
        <article>@dan ${filler} end4</article>
        <article>@erin ${filler} end5</article>
      </main>
    `;

    const full = extractPageText(document, { maxChars: 100_000 });
    expect(full.text).toContain('@alice');
    expect(full.text).toContain('@erin');

    const page1 = extractPageText(document, { maxChars: 50 });
    expect(page1.text).toHaveLength(50);
    expect(page1.nextCursor).toBe(50);
    expect(page1.totalChars).toBe(full.totalChars);

    const page2 = extractPageText(document, {
      maxChars: 100_000,
      cursor: page1.nextCursor,
    });
    expect(page1.text + page2.text).toBe(full.text);
    expect(page2.text).toContain('@erin');
    expect(page2.nextCursor).toBeUndefined();
  });
});
