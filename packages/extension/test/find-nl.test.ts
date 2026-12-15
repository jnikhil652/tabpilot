// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';

import { findElements, type FindMatch } from '../src/content/find';
import { RefRegistry } from '../src/content/refs';

let registry: RefRegistry;

beforeEach(() => {
  document.body.innerHTML = '';
  document.title = '';
  registry = new RefRegistry();
});

function matchesFor(query: string, limit?: number): FindMatch[] {
  return findElements(document, query, { registry, limit });
}

function idOf(match: FindMatch | undefined): string | undefined {
  if (match === undefined) {
    return undefined;
  }
  return registry.resolve(match.ref)?.id;
}

function idsFor(query: string, limit?: number): string[] {
  return matchesFor(query, limit).flatMap((match) => {
    const id = idOf(match);
    return id !== undefined && id !== '' ? [id] : [];
  });
}

function place(id: string, x: number, y: number): void {
  const el = document.getElementById(id);
  if (el === null) {
    throw new Error(`missing #${id}`);
  }
  el.getBoundingClientRect = () =>
    ({
      x,
      y,
      left: x,
      top: y,
      width: 80,
      height: 24,
      right: x + 80,
      bottom: y + 24,
      toJSON() {
        return {};
      },
    }) as DOMRect;
}

describe('findElements natural language', () => {
  it('drops stopwords so they cannot outrank the named control', () => {
    document.body.innerHTML = `
      <button id="the">The</button>
      <button id="go">Checkout</button>
      <p id="blurb">Please press the checkout element now</p>
    `;

    const matches = matchesFor('please the checkout element');
    expect(idOf(matches[0])).toBe('go');
    expect(matches[0]?.role).toBe('button');
    expect(idsFor('please the checkout element')).not.toContain('the');
    const blurb = matches.find((match) => idOf(match) === 'blurb');
    expect(blurb).toBeDefined();
    expect(blurb?.score).toBeLessThan(matches[0]?.score ?? 0);
  });

  it('boosts a matching role without requiring the role word in the name', () => {
    document.body.innerHTML = `
      <a href="/checkout" id="link">Checkout</a>
      <button id="go">Checkout</button>
      <p id="blurb">Press the checkout button</p>
    `;

    const matches = matchesFor('checkout button');
    expect(idOf(matches[0])).toBe('go');
    expect(matches[0]?.name).toBe('Checkout');
    expect(matches[0]?.name.toLowerCase()).not.toContain('button');
    expect(idsFor('checkout button')).toEqual(['go', 'link', 'blurb']);

    document.body.innerHTML = `
      <button id="save">Save</button>
      <button id="pricing">Pricing</button>
    `;
    expect(idsFor('pricing button')).toEqual(['pricing']);
    expect(idsFor('pricing btn')).toEqual(['pricing']);

    document.body.innerHTML = `
      <button id="btn">Email</button>
      <input id="email" aria-label="Email">
      <textarea id="note" aria-label="Note"></textarea>
      <input id="lookup" type="search" aria-label="Lookup">
      <p id="blurb">Email field input textbox box</p>
    `;
    for (const word of ['field', 'input', 'textbox', 'box']) {
      expect(idOf(matchesFor(`email ${word}`)[0])).toBe('email');
    }
    expect(idOf(matchesFor('note field')[0])).toBe('note');
    expect(idOf(matchesFor('lookup box')[0])).toBe('lookup');

    document.body.innerHTML = `
      <input id="check" type="checkbox" aria-label="Subscribe">
      <input id="text" type="text" aria-label="Subscribe">
      <input id="monthly" type="radio" aria-label="Monthly">
      <select id="plan" aria-label="Plan"><option>Pro</option></select>
      <div id="cities" role="listbox" aria-label="Cities">Town</div>
      <div id="billing" role="tab">Billing</div>
      <h1 id="heading">Pricing</h1>
      <p id="copy">Pricing</p>
      <img id="logo" alt="Logo">
      <button id="logo-btn">Logo</button>
      <div id="file" role="menu" aria-label="File"></div>
      <div id="item" role="menuitem">New file</div>
      <a href="/pricing" id="pricing">Pricing</a>
      <button id="pricing-btn">Pricing</button>
    `;
    expect(idOf(matchesFor('subscribe checkbox')[0])).toBe('check');
    expect(idOf(matchesFor('monthly radio')[0])).toBe('monthly');
    expect(idOf(matchesFor('plan dropdown')[0])).toBe('plan');
    expect(idOf(matchesFor('plan select')[0])).toBe('plan');
    expect(idOf(matchesFor('cities dropdown')[0])).toBe('cities');
    expect(idOf(matchesFor('billing tab')[0])).toBe('billing');
    expect(idOf(matchesFor('pricing heading')[0])).toBe('heading');
    expect(idOf(matchesFor('pricing title')[0])).toBe('heading');
    expect(idOf(matchesFor('logo icon')[0])).toBe('logo');
    expect(idOf(matchesFor('logo image')[0])).toBe('logo');
    expect(idOf(matchesFor('file menu')[0])).toBe('file');
    expect(idOf(matchesFor('new menuitem')[0])).toBe('item');
    expect(idOf(matchesFor('link to pricing')[0])).toBe('pricing');
  });

  it('ranks an exact accessible name above role boosts, synonyms, and partial text', () => {
    document.body.innerHTML = `
      <a href="/checkout" id="exact">Checkout button</a>
      <button id="short">Checkout</button>
      <p id="blurb">Press the checkout button</p>
    `;
    const exact = matchesFor('checkout button');
    expect(idOf(exact[0])).toBe('exact');
    expect(exact[0]?.score).toBeGreaterThan(exact[1]?.score ?? 0);

    document.body.innerHTML = `
      <button id="search">Search</button>
      <input id="docs" aria-label="Search docs" placeholder="Search docs">
      <button id="find">Find</button>
      <p id="blurb">You can search the archive.</p>
    `;
    const search = matchesFor('search');
    expect(search[0]?.role).toBe('button');
    expect(search[0]?.name).toBe('Search');
    expect(search[0]?.text).toBe('search');
    expect(search[0]?.ref).toMatch(/^ref_\d+$/);
    expect(search[0]?.rect).toEqual(
      expect.objectContaining({
        x: expect.any(Number),
        y: expect.any(Number),
        width: expect.any(Number),
        height: expect.any(Number),
      }),
    );
    expect(search[0]?.score).toBeGreaterThan(search[1]?.score ?? 0);
    const find = search.find((match) => idOf(match) === 'find');
    expect(find).toBeDefined();
    expect(find?.score).toBeLessThan(search[0]?.score ?? 0);
  });

  it('treats synonyms as weaker matches', () => {
    document.body.innerHTML = `
      <button id="login">Login</button>
      <button id="sign-in">Sign in</button>
      <button id="log-in">Log in</button>
      <button id="signup">Sign up</button>
      <button id="register">Register</button>
      <button id="cart">Cart</button>
      <button id="basket">Basket</button>
      <button id="close">Close</button>
      <button id="dismiss">Dismiss</button>
      <button id="x">x</button>
      <button id="submit">Submit</button>
      <button id="send">Send</button>
      <button id="continue">Continue</button>
      <button id="settings">Settings</button>
      <button id="preferences">Preferences</button>
      <button id="search">Search</button>
      <button id="find">Find</button>
      <button id="query">Query</button>
      <button id="save">Save</button>
    `;

    const pairs: Array<[string, string, string]> = [
      ['login button', 'login', 'sign-in'],
      ['sign in button', 'sign-in', 'login'],
      ['log in button', 'log-in', 'login'],
      ['register button', 'register', 'signup'],
      ['sign up button', 'signup', 'register'],
      ['basket button', 'basket', 'cart'],
      ['cart button', 'cart', 'basket'],
      ['close button', 'close', 'dismiss'],
      ['dismiss button', 'dismiss', 'close'],
      ['x button', 'x', 'close'],
      ['submit button', 'submit', 'send'],
      ['send button', 'send', 'submit'],
      ['continue button', 'continue', 'submit'],
      ['settings button', 'settings', 'preferences'],
      ['preferences button', 'preferences', 'settings'],
      ['find button', 'find', 'search'],
      ['query button', 'query', 'search'],
    ];

    for (const [query, direct, synonym] of pairs) {
      const matches = matchesFor(query);
      const directHit = matches.find((match) => idOf(match) === direct);
      const synonymHit = matches.find((match) => idOf(match) === synonym);
      expect(idOf(matches[0]), query).toBe(direct);
      expect(directHit).toBeDefined();
      expect(synonymHit).toBeDefined();
      expect(directHit?.score, query).toBeGreaterThan(synonymHit?.score ?? 0);
    }
  });

  it('picks the Nth equally ranked match in document order', () => {
    document.body.innerHTML = `
      <button id="a">Add to cart</button>
      <button id="basket">Add to basket</button>
      <button id="b">Add to cart</button>
      <button id="c">Add to cart</button>
      <p id="blurb">Add to cart later in the blog</p>
    `;

    expect(idsFor('add to cart button').slice(0, 3)).toEqual(['a', 'b', 'c']);
    expect(idsFor('first add to cart button')[0]).toBe('a');
    expect(idsFor('1st add to cart button')[0]).toBe('a');
    expect(idsFor('second add to cart button')[0]).toBe('b');
    expect(idsFor('2nd Add to cart button')[0]).toBe('b');
    expect(idsFor('add to cart button #2')[0]).toBe('b');
    expect(idsFor('third add to cart button')[0]).toBe('c');
    expect(idsFor('3rd add to cart button')[0]).toBe('c');
    expect(idsFor('last add to cart button')[0]).toBe('c');
    expect(idsFor('second add to cart button', 1)).toEqual(['b']);
    expect(idsFor('ninth add to cart button')[0]).toBe('a');
  });

  it('soft-boosts position hints from landmarks and bounding rects', () => {
    document.body.innerHTML = `
      <header><a href="/pricing" id="head">Pricing</a></header>
      <main><a href="/pricing-body" id="body">Pricing</a></main>
      <footer><a href="/pricing-foot" id="foot">Pricing</a></footer>
      <aside><button id="side">Filters</button></aside>
      <button id="main-filters">Filters</button>
    `;

    expect(idOf(matchesFor('pricing link in the header')[0])).toBe('head');
    expect(idOf(matchesFor('pricing link at the top')[0])).toBe('head');
    expect(idOf(matchesFor('pricing link in the footer')[0])).toBe('foot');
    expect(idOf(matchesFor('filters button in the sidebar')[0])).toBe('side');

    document.body.innerHTML = `
      <button id="high">Checkout</button>
      <button id="low">Checkout</button>
      <button id="west">Checkout</button>
      <button id="east">Checkout</button>
    `;
    place('high', 200, 0);
    place('low', 200, 400);
    place('west', 0, 200);
    place('east', 500, 200);

    expect(idOf(matchesFor('checkout button at the top')[0])).toBe('high');
    expect(idOf(matchesFor('checkout button at the bottom')[0])).toBe('low');
    expect(idOf(matchesFor('checkout button on the left')[0])).toBe('west');
    expect(idOf(matchesFor('checkout button on the right')[0])).toBe('east');
    expect(idOf(matchesFor('checkout button in the sidebar')[0])).toBe('west');

    const top = matchesFor('checkout button at the top');
    const high = top.find((match) => idOf(match) === 'high');
    const low = top.find((match) => idOf(match) === 'low');
    expect(high?.score).toBeGreaterThan(low?.score ?? 0);
  });

  it('ignores colour words instead of requiring them or returning nothing', () => {
    document.body.innerHTML = `
      <button id="blue">Blue</button>
      <button id="go">Checkout</button>
      <p id="blurb">The blue checkout button is below the fold</p>
    `;

    const coloured = matchesFor('the blue checkout button');
    expect(coloured.length).toBeGreaterThan(0);
    expect(idOf(coloured[0])).toBe('go');
    expect(idsFor('the blue checkout button')).not.toContain('blue');

    const plain = matchesFor('checkout button');
    expect(idOf(plain[0])).toBe('go');
    expect(idsFor('red green checkout button')[0]).toBe('go');
    expect(matchesFor('blue')).toEqual([]);
  });
});

describe('labels that are also role words', () => {
  it('finds a field named Title and still treats title as a heading', () => {
    document.body.innerHTML =
      '<h1 id="head">Notes</h1><label>Email <input id="email"></label><label>Title <input id="title-field"></label>';
    expect(idsFor('Title')[0]).toBe('title-field');
    expect(idsFor('title')).toContain('head');
    expect(idsFor('title field')[0]).toBe('title-field');
  });
});
