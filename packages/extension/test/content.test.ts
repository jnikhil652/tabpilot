// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createBackgroundRuntime } from '../src/background/index';
import { buildA11yTree } from '../src/content/a11y-tree';
import { getRefTarget, setFormInput } from '../src/content/dom-actions';
import { findElements } from '../src/content/find';
import { AgentOverlay } from '../src/content/overlay';
import { extractPageText } from '../src/content/page-text';
import { RefRegistry, refRegistry } from '../src/content/refs';

beforeEach(() => {
  document.body.innerHTML = '';
  document.title = '';
  document.getElementById('tabpilot-overlay-root')?.remove();
});

const FIXTURE = `
  <main>
    <h1>Checkout</h1>
    <nav><a href="/home">Home</a></nav>
    <form aria-label="Payment">
      <label for="email">Email</label>
      <input id="email" type="text" value="a@b.com" placeholder="you@example.com">
      <label for="pw">Password</label>
      <input id="pw" type="password" value="super-secret-pw">
      <label><input id="remember" type="checkbox" checked> Remember me</label>
      <select id="plan" aria-label="Plan">
        <option value="pro">Pro</option>
        <option value="team" selected>Team</option>
      </select>
      <button type="submit">Submit</button>
      <div role="dialog" aria-label="Coupon"><button>Apply</button></div>
    </form>
    <a href="/terms">Terms of service</a>
  </main>
`;

describe('buildA11yTree', () => {
  it('renders roles, accessible names, values and refs', () => {
    document.body.innerHTML = FIXTURE;
    const result = buildA11yTree(document);

    expect(result.tree).toContain('heading "Checkout"');
    expect(result.tree).toContain('[ref_');
    expect(result.tree).toMatch(/\[ref_\d+] link "Home"/);
    expect(result.tree).toMatch(/\[ref_\d+] form "Payment"/);
    expect(result.tree).toMatch(/\[ref_\d+] textbox "Email" value="a@b.com"/);
    expect(result.tree).toMatch(/\[ref_\d+] checkbox "Remember me" checked=true/);
    expect(result.tree).toMatch(/\[ref_\d+] combobox "Plan" value="team"/);
    expect(result.tree).toMatch(/\[ref_\d+] button "Submit"/);
    expect(result.tree).toContain('link "Terms of service"');
    expect(result.tree).toContain('dialog "Coupon"');
    expect(result.tree).toContain('Apply');
    expect(result.refCount).toBeGreaterThan(0);
    expect(result.truncated).toBe(false);
  });

  it('never reveals password values', () => {
    document.body.innerHTML = `
      <label for="pw">Password</label>
      <input id="pw" type="password" value="correct-horse-battery-staple">
    `;
    const result = buildA11yTree(document);

    expect(result.tree).not.toContain('correct-horse-battery-staple');
    expect(result.tree).toContain('textbox "Password"');
    expect(result.tree).toContain('value="[password redacted]"');
  });

  it('filters to interactive elements only', () => {
    document.body.innerHTML = FIXTURE;
    const result = buildA11yTree(document, { interactiveOnly: true });

    expect(result.tree).toContain('button "Submit"');
    expect(result.tree).toContain('textbox "Email"');
    expect(result.tree).not.toContain('heading "Checkout"');
    expect(result.tree).not.toContain('form "Payment"');
    expect(result.tree).not.toContain('navigation');
  });

  it('truncates by depth and reports it', () => {
    // Depth counts emitted (printed) levels only: main = 1, list = 2,
    // link = 3 (`li` prints nothing). Plain wrapper divs use no depth.
    document.body.innerHTML = `
      <main><ul><li><a href="#">Deep link</a></li></ul></main>
    `;

    const shallow = buildA11yTree(document, { maxDepth: 2 });
    expect(shallow.tree).not.toContain('Deep link');
    expect(shallow.truncated).toBe(true);

    const deep = buildA11yTree(document, { maxDepth: 10 });
    expect(deep.tree).toContain('Deep link');
    expect(deep.truncated).toBe(false);

    document.body.innerHTML = `
      <div><div><div><main><ul><li><a href="#">Deep link</a></li></ul></main></div></div></div>
    `;
    const wrapped = buildA11yTree(document, { maxDepth: 3 });
    expect(wrapped.tree).toContain('Deep link');
    expect(wrapped.truncated).toBe(false);
  });

  it('truncates by character budget', () => {
    const paragraphs = Array.from(
      { length: 200 },
      (_, index) => `<p>Paragraph ${index} lorem ipsum dolor sit amet consectetur.</p>`,
    ).join('');
    document.body.innerHTML = `<div>${paragraphs}</div>`;

    const result = buildA11yTree(document, { maxChars: 300 });

    expect(result.truncated).toBe(true);
    expect(result.tree.length).toBeLessThanOrEqual(300);
    expect(result.tree).not.toBe('');
  });

  it('scopes the traversal to a ref subtree', () => {
    document.body.innerHTML = `
      <div><button id="alpha">Alpha action</button></div>
      <div><button id="beta">Beta action</button></div>
    `;
    const registry = new RefRegistry();
    buildA11yTree(document, { registry, interactiveOnly: true });

    const alpha = document.getElementById('alpha');
    if (alpha === null) {
      throw new Error('fixture missing #alpha');
    }
    const ref = registry.refFor(alpha);
    if (ref === null) {
      throw new Error('expected #alpha to have a ref');
    }

    const scoped = buildA11yTree(document, { registry, ref, interactiveOnly: true });
    expect(scoped.tree).toContain('Alpha action');
    expect(scoped.tree).not.toContain('Beta action');

    // Re-reading does not change an existing element's ref.
    buildA11yTree(document, { registry });
    expect(registry.refFor(alpha)).toBe(ref);

    expect(() => buildA11yTree(document, { registry, ref: 'ref_999' })).toThrow(/ref not found/);
  });

  it('traverses open shadow DOM', () => {
    document.body.innerHTML = '<div id="host"></div>';
    const host = document.getElementById('host');
    if (host === null || host.shadowRoot !== null) {
      throw new Error('fixture missing shadow host');
    }
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <button>Shadow action</button>
      <input aria-label="Shadow field">
    `;

    const result = buildA11yTree(document, { interactiveOnly: true });
    expect(result.tree).toContain('button "Shadow action"');
    expect(result.tree).toContain('textbox "Shadow field"');
  });

  it('traverses same-origin iframes', () => {
    document.body.innerHTML = '<iframe title="Embedded"></iframe>';
    const frame = document.querySelector('iframe');
    if (frame === null) {
      throw new Error('fixture missing iframe');
    }
    const frameDoc = frame.contentDocument;
    if (frameDoc === null) {
      throw new Error('expected a same-origin iframe document');
    }
    frameDoc.body.innerHTML = '<button>Frame action</button>';

    const result = buildA11yTree(document, { interactiveOnly: true });
    expect(result.tree).toContain('button "Frame action"');
  });
});

describe('findElements', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <button>Search</button>
      <input placeholder="Search docs" aria-label="Search docs">
      <div>You can search the whole archive from here.</div>
      <button>Save changes</button>
    `;
  });

  it('ranks exact interactive matches above partial text matches', () => {
    const matches = findElements(document, 'search');

    expect(matches.length).toBeGreaterThan(0);
    const [first, second] = matches;
    expect(first?.role).toBe('button');
    expect(first?.name).toBe('Search');
    expect(first?.ref).toMatch(/^ref_\d+$/);
    expect(first?.score).toBeGreaterThan(second?.score ?? 0);
    expect(first?.rect).toEqual(expect.objectContaining({ width: expect.any(Number) }));

    const paragraph = matches.find((match) => match.role === '' && match.name.includes('archive'));
    expect(paragraph?.score).toBeLessThan(first?.score ?? 0);
  });

  it('matches placeholders and honours the limit', () => {
    const all = findElements(document, 'docs', { limit: 5 });
    expect(all[0]?.name).toBe('Search docs');
    expect(all.length).toBeLessThanOrEqual(5);

    const one = findElements(document, 'search', { limit: 1 });
    expect(one).toHaveLength(1);
  });

  it('can restrict results to interactive elements', () => {
    const interactive = findElements(document, 'search', { interactiveOnly: true });
    expect(interactive.length).toBeGreaterThan(0);
    expect(interactive.every((match) => match.role !== '')).toBe(true);
  });
});

describe('extractPageText', () => {
  const longBody = 'Lorem ipsum dolor sit amet consectetur adipiscing elit. '.repeat(20);

  it('prefers main content and drops chrome', () => {
    document.title = 'Field guide';
    document.body.innerHTML = `
      <nav><a href="/x">Navigation only</a></nav>
      <main><h1>Field guide</h1><p>${longBody}</p></main>
      <footer>Copyright acme</footer>
    `;

    const result = extractPageText(document);
    expect(result.title).toBe('Field guide');
    expect(result.text).toContain('Field guide');
    expect(result.text).toContain('Lorem ipsum');
    expect(result.text).not.toContain('Navigation only');
    expect(result.text).not.toContain('Copyright acme');
    expect(result.totalChars).toBe(result.text.length);
    expect(result.nextCursor).toBeUndefined();
    expect(result.text).not.toMatch(/\n{3,}/);
  });

  it('prefers an article over the body', () => {
    document.body.innerHTML = `
      <div>Sidebar teaser</div>
      <article><p>Article body text</p></article>
    `;
    const result = extractPageText(document);
    expect(result.text).toBe('Article body text');
  });

  it('paginates with cursor / nextCursor', () => {
    document.body.innerHTML = `<main><p>${longBody}</p></main>`;

    const full = extractPageText(document, { maxChars: 100_000 });
    const page1 = extractPageText(document, { maxChars: 50 });
    expect(page1.text).toHaveLength(50);
    expect(page1.nextCursor).toBe(50);
    expect(page1.totalChars).toBe(full.totalChars);

    const page2 = extractPageText(document, {
      maxChars: 100_000,
      cursor: page1.nextCursor,
    });
    expect(page1.text + page2.text).toBe(full.text);
    expect(page2.nextCursor).toBeUndefined();
  });
});

describe('setFormInput', () => {
  it('sets a text input and fires input + change', () => {
    document.body.innerHTML = '<label for="name">Name</label><input id="name">';
    const input = document.getElementById('name');
    if (input === null) {
      throw new Error('fixture missing #name');
    }
    const registry = new RefRegistry();
    const events: string[] = [];
    input.addEventListener('input', () => events.push('input'));
    input.addEventListener('change', () => events.push('change'));

    const result = setFormInput(refFor(input, registry), 'Ada Lovelace', registry);

    expect((input as HTMLInputElement).value).toBe('Ada Lovelace');
    expect(events).toEqual(['input', 'change']);
    expect(result).toEqual({ set: true, ref: expect.stringMatching(/^ref_\d+$/), role: 'textbox' });
  });

  it('sets checkboxes and selects', () => {
    document.body.innerHTML = `
      <input id="agree" type="checkbox">
      <select id="plan">
        <option value="pro">Pro</option>
        <option value="team">Team</option>
      </select>
    `;
    const checkbox = document.getElementById('agree');
    const select = document.getElementById('plan');
    if (checkbox === null || select === null) {
      throw new Error('fixture elements missing');
    }
    const registry = new RefRegistry();

    setFormInput(refFor(checkbox, registry), true, registry);
    expect((checkbox as HTMLInputElement).checked).toBe(true);

    setFormInput(refFor(select, registry), 'team', registry);
    expect((select as HTMLSelectElement).value).toBe('team');

    // Option text also works as a selector.
    setFormInput(refFor(select, registry), 'Pro', registry);
    expect((select as HTMLSelectElement).value).toBe('pro');
  });

  it('fills a password field without echoing its value', () => {
    document.body.innerHTML = '<label for="pw">Password</label><input id="pw" type="password">';
    const input = document.getElementById('pw');
    if (input === null) {
      throw new Error('fixture missing #pw');
    }
    const registry = new RefRegistry();
    const result = setFormInput(refFor(input, registry), 'hunter2-secret', registry);

    expect((input as HTMLInputElement).value).toBe('hunter2-secret');
    expect(JSON.stringify(result)).not.toContain('hunter2-secret');
    expect(result.redacted).toBe(true);
  });

  it('sets contenteditable regions', () => {
    document.body.innerHTML = '<div id="editor" contenteditable="true">draft</div>';
    const editor = document.getElementById('editor');
    if (editor === null) {
      throw new Error('fixture missing #editor');
    }
    const registry = new RefRegistry();
    let inputs = 0;
    editor.addEventListener('input', () => {
      inputs += 1;
    });

    setFormInput(refFor(editor, registry), 'Hello', registry);
    expect(editor.textContent).toBe('Hello');
    expect(inputs).toBe(1);
  });

  it('throws for an unknown ref', () => {
    const registry = new RefRegistry();
    expect(() => setFormInput('ref_42', 'x', registry)).toThrow(/ref not found/);
  });
});

describe('getRefTarget', () => {
  it('flags high-risk clicks and returns a centre point', () => {
    document.body.innerHTML = '<button>Pay now</button><button>Save draft</button>';
    const [pay, save] = Array.from(document.querySelectorAll('button'));
    if (pay === undefined || save === undefined) {
      throw new Error('fixture buttons missing');
    }
    const registry = new RefRegistry();

    const risky = getRefTarget(refFor(pay, registry), registry);
    expect(risky.isHighRisk).toBe(true);
    expect(risky.accessibleName).toBe('Pay now');
    expect(risky.role).toBe('button');
    expect(typeof risky.x).toBe('number');
    expect(typeof risky.y).toBe('number');

    const safe = getRefTarget(refFor(save, registry), registry);
    expect(safe.isHighRisk).toBe(false);
  });
});

describe('AgentOverlay', () => {
  it('mounts an isolated overlay, shows the agent, moves the cursor and hides', () => {
    const send = vi.fn();
    const overlay = new AgentOverlay({ document, sendRuntimeMessage: send });
    overlay.show('Codex · a3f', 'blue');

    const host = document.getElementById('tabpilot-overlay-root');
    if (host === null) {
      throw new Error('overlay host was not mounted');
    }
    expect(host.style.display).toBe('block');
    expect(host.style.getPropertyValue('--tp-color')).toBe('#1a73e8');
    expect(host.getAttribute('data-agent')).toBe('Codex · a3f');

    const shadow = host.shadowRoot;
    if (shadow === null) {
      throw new Error('overlay did not use a shadow root');
    }
    expect(shadow.querySelector('.tp-badge')?.textContent).toContain('Codex · a3f');
    expect(shadow.querySelector('.tp-border')).not.toBeNull();

    const stop = shadow.querySelector('.tp-stop');
    if (!(stop instanceof HTMLElement)) {
      throw new Error('stop button missing');
    }
    stop.click();
    expect(send).toHaveBeenCalledWith({
      type: 'toggle_kill_switch',
      active: true,
      reason: 'panel',
    });

    overlay.moveCursor(120, 80);
    const cursor = shadow.querySelector<HTMLElement>('.tp-cursor');
    expect(cursor?.style.transform).toContain('120px');
    expect(cursor?.style.transform).toContain('80px');

    overlay.pulseClick(140, 90);
    expect(cursor?.classList.contains('tp-pulse')).toBe(true);

    overlay.hide();
    expect(host.style.display).toBe('none');

    overlay.destroy();
    expect(document.getElementById('tabpilot-overlay-root')).toBeNull();
  });

  it('activates the background kill switch when Stop is clicked', async () => {
    const background = createBackgroundRuntime({ chromeApi: {} });
    const send = vi.fn((message: unknown) => background.handlePanelMessage(message));
    const overlay = new AgentOverlay({ document, sendRuntimeMessage: send });

    try {
      overlay.show('Codex · a3f', 'blue');
      const stop = document
        .getElementById('tabpilot-overlay-root')
        ?.shadowRoot?.querySelector('button.tp-stop');
      expect(stop).toBeInstanceOf(HTMLButtonElement);
      (stop as HTMLButtonElement).click();
      await expect(send.mock.results[0]?.value).resolves.toEqual({
        ok: true,
        killSwitchActive: true,
      });
      expect(background.tools.killSwitchActive).toBe(true);

      (stop as HTMLButtonElement).click();
      await expect(send.mock.results[1]?.value).resolves.toMatchObject({ killSwitchActive: true });
    } finally {
      overlay.destroy();
      background.dispose();
    }
  });
});

function refFor(el: Element, registry: RefRegistry): string {
  return registry.assign(el);
}

describe('RefRegistry', () => {
  it('keeps stable refs and drops disconnected elements', () => {
    const button = document.createElement('button');
    document.body.append(button);
    const registry = new RefRegistry();

    const ref = registry.assign(button);
    expect(ref).toBe('ref_1');
    expect(registry.assign(button)).toBe(ref);
    expect(registry.resolve(ref)).toBe(button);

    button.remove();
    expect(registry.resolve(ref)).toBeNull();
    expect(registry.resolve('ref_999')).toBeNull();
  });

  it('exposes the shared registry for debugging', () => {
    // oxlint-disable-next-line no-underscore-dangle -- public debug handle
    expect(window.__tabpilotRefs).toBe(refRegistry);
  });
});

describe('content entry point', () => {
  it('imports without chrome.runtime and answers read_page', async () => {
    const entry = await import('../src/content/index');
    document.body.innerHTML = '<button>Launch</button>';

    const response = entry.handleContentMessage({
      type: 'read_page',
      args: { interactiveOnly: true },
    });
    expect(response.ok).toBe(true);
    expect(String(response['tree'])).toContain('button "Launch"');
  });
});
