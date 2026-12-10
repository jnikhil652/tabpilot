// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';

import { handleContentMessage } from '../src/content/index';
import {
  FILE_INPUT_MARKER_ATTR,
  findFileInput,
  resolveFileInput,
} from '../src/content/file-input';
import { RefRegistry } from '../src/content/refs';

beforeEach(() => {
  document.body.replaceChildren();
  document.body.innerHTML = '';
});

function assign(html: string, selector: string): { ref: string; registry: RefRegistry; element: Element } {
  document.body.innerHTML = html;
  const element = document.querySelector(selector);
  if (element === null) {
    throw new Error(`missing ${selector}`);
  }
  const registry = new RefRegistry();
  return { ref: registry.assign(element), registry, element };
}

describe('findFileInput', () => {
  it('uses the element itself when it is a hidden, zero-size file input', () => {
    const { element } = assign(
      '<input id="self" type="file" style="display:none;visibility:hidden;width:0;height:0">',
      '#self',
    );

    expect(findFileInput(element)).toMatchObject({ via: 'self', input: element });
    expect(element.getBoundingClientRect().width).toBe(0);
  });

  it('picks the last descendant, including one inside an open shadow root', () => {
    document.body.innerHTML = '<div id="host"></div>';
    const host = document.querySelector('#host');
    if (host === null) {
      throw new Error('missing host');
    }
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <input id="first" type="file">
      <span><input id="second" type="file" hidden></span>
    `;

    expect(findFileInput(host)?.via).toBe('descendant');
    expect(findFileInput(host)?.input.id).toBe('second');
  });

  it('follows label[for] and a wrapping label to a file input that is not a descendant', () => {
    const linked = assign(
      `
        <label id="cover-label" for="cover">Add a cover image</label>
        <input id="cover" type="file" hidden>
      `,
      '#cover-label',
    );
    expect(findFileInput(linked.element)?.via).toBe('label');
    expect(findFileInput(linked.element)?.input.id).toBe('cover');

    const wrapped = assign(
      `
        <label>
          <span id="text">Upload</span>
          <input id="wrapped" type="file" style="width:0;height:0">
        </label>
      `,
      '#text',
    );
    expect(findFileInput(wrapped.element)?.via).toBe('label');
    expect(findFileInput(wrapped.element)?.input.id).toBe('wrapped');
  });

  it('prefers the nearest ancestor scope, then the last file input in that scope', () => {
    const nearest = assign(
      `
        <div id="outer">
          <div id="inner">
            <button id="add">Add</button>
            <input id="near" type="file" hidden>
          </div>
          <input id="later" type="file">
        </div>
      `,
      '#add',
    );
    expect(findFileInput(nearest.element)?.via).toBe('nearby');
    expect(findFileInput(nearest.element)?.input.id).toBe('near');

    const recent = assign(
      `
        <input id="older" type="file">
        <div role="dialog" id="dialog"><button id="cover-btn">Add a cover image</button></div>
        <input id="cover" type="file" style="display:none">
      `,
      '#cover-btn',
    );
    expect(findFileInput(recent.element)?.via).toBe('nearby');
    expect(findFileInput(recent.element)?.input.id).toBe('cover');
  });

  it('resolves a selector to that file input and ignores elements that are not file inputs', () => {
    document.body.innerHTML = `
      <button id="add">Add</button>
      <div id="host"></div>
    `;
    const host = document.querySelector('#host');
    if (host === null) {
      throw new Error('missing host');
    }
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<input id="shadow-file" type="file" hidden>';
    const registry = new RefRegistry();

    const selected = resolveFileInput({
      doc: document,
      registry,
      selector: '#shadow-file',
    });
    expect(selected.found).toBe(true);
    if (selected.found) {
      expect(selected.via).toBe('selector');
      expect(selected.input.id).toBe('shadow-file');
    }

    expect(
      resolveFileInput({ doc: document, registry, selector: '#add' }),
    ).toEqual({ found: false });
    expect(
      resolveFileInput({ doc: document, registry, selector: ':::' }),
    ).toEqual({ found: false, error: 'invalid selector: :::' });
  });
});

describe('resolve_file_input message', () => {
  it('marks the input and clears the marker', () => {
    const { ref, registry } = assign(
      '<input id="self" type="file" hidden>',
      '#self',
    );
    const resolved = handleContentMessage(
      { type: 'resolve_file_input', args: { ref } },
      document,
      registry,
    );

    expect(resolved).toMatchObject({ ok: true, found: true, via: 'self' });
    const marker = resolved['marker'];
    expect(typeof marker).toBe('string');
    expect(document.querySelector('#self')?.getAttribute(FILE_INPUT_MARKER_ATTR)).toBe(marker);

    const cleared = handleContentMessage(
      { type: 'clear_file_input', args: { marker } },
      document,
      registry,
    );
    expect(cleared).toEqual({ ok: true });
    expect(document.querySelector('#self')?.hasAttribute(FILE_INPUT_MARKER_ATTR)).toBe(false);
  });

  it('reports a live ref with no file input as not found, and a missing ref as an error', () => {
    const { ref, registry } = assign('<button id="add">Add</button>', '#add');
    expect(
      handleContentMessage({ type: 'resolve_file_input', args: { ref } }, document, registry),
    ).toEqual({ ok: true, found: false });
    expect(
      handleContentMessage(
        { type: 'resolve_file_input', args: { ref: 'ref_99' } },
        document,
        registry,
      ),
    ).toEqual({ ok: false, error: 'ref not found: ref_99' });
  });
});
