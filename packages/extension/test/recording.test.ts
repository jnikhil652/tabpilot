// @vitest-environment jsdom

import { afterEach, describe, expect, it } from 'vitest';
import { RecordedActionPayloadSchema, type RecordedActionPayload } from '@tabpilot/protocol';

import { RecordingManager } from '../src/background/recording';
import { describeElement, pointerTarget, Recorder, type RecordedAction } from '../src/content/recorder';

type Listener = (arg: never) => void;
function fakeChrome(store: Record<string, unknown> = {}, reply: unknown = { ok: true }) {
  const on: Record<string, Listener> = {};
  const listen = (name: string) => ({ addListener: (fn: Listener) => void (on[name] = fn) });
  const sent: string[] = [];
  const api = {
    storage: { session: {
      get: async (key: string) => ({ [key]: store[key] }),
      set: async (items: object) => void Object.assign(store, items),
      remove: async (key: string) => void delete store[key],
    } },
    tabs: {
      sendMessage: async (tabId: number, m: { type: string }) => (sent.push(`${tabId} ${m.type}`), reply),
      onRemoved: listen('removed'),
    },
    webNavigation: { onCommitted: listen('committed'), onDOMContentLoaded: listen('loaded') },
  };
  return { api, on: on as Record<string, (arg: unknown) => void>, sent, store };
}
const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });
function manager(chromeApi: unknown) {
  const actions: RecordedActionPayload[] = [];
  const made = new RecordingManager({
    chromeApi, emit: (a) => actions.push(a), onChange: () => undefined,
    now: () => new Date('2026-12-15T14:05:09Z'),
  });
  return { made, actions };
}
const click = { tool: 'click', url: 'https://a.example/', target: { role: 'button', name: 'Go', unique: true } };

describe('RecordingManager', () => {
  it('records one tab only and drops anything that is not an action', async () => {
    const { api, sent, store } = fakeChrome();
    const { made, actions } = manager(api);
    expect(await made.start(7)).toEqual({ id: 'rec_20261215_140509', tabId: 7, count: 0 });
    await expect(made.start(8)).rejects.toThrow('already running');
    await made.record(7, { ...click, value: 'hunter2', args: { value: 'hunter2' } });
    await made.record(8, click);
    await made.record(undefined, click);
    await made.record(7, { ...click, tool: 'eval_js' });
    expect(actions).toEqual([{ recordingId: 'rec_20261215_140509', ...click, args: {} }]);
    expect(RecordedActionPayloadSchema.safeParse(actions[0]).success).toBe(true);
    expect(await made.stop()).toMatchObject({ count: 1 });
    expect(sent).toEqual(['7 record_start', '7 record_stop']);
    expect(store).toEqual({});
    await made.record(7, click);
    expect(actions).toHaveLength(1);
  });

  it('continues after Chrome restarts the worker, and on every new page', async () => {
    const first = fakeChrome();
    await manager(first.api).made.start(7);
    const second = fakeChrome(first.store);
    const { made, actions } = manager(second.api);
    await made.record(7, click);
    second.on['loaded']!({ tabId: 7, frameId: 0 });
    second.on['loaded']!({ tabId: 9, frameId: 0 });
    await settle();
    expect(actions).toHaveLength(1);
    expect(second.sent).toEqual(['7 record_start']);
  });

  it('records typed addresses and Back, but not link navigation, and stops with the tab', async () => {
    const { api, on } = fakeChrome();
    const { made, actions } = manager(api);
    await made.start(7);
    const go = (extra: object): void =>
      on['committed']!({ tabId: 7, frameId: 0, url: 'https://a.example/b', ...extra });
    go({ transitionType: 'link' });
    go({ transitionType: 'typed' });
    go({ transitionType: 'typed', frameId: 3 });
    go({ transitionType: 'link', transitionQualifiers: ['forward_back'] });
    await settle();
    expect(actions.map((a) => a.args)).toEqual([{ url: 'https://a.example/b' }, { direction: 'back' }]);
    on['removed']!(7);
    await settle();
    expect(await made.current()).toBeUndefined();
  });

  it('does not start when the page cannot be reached', async () => {
    const { made } = manager(fakeChrome({}, null).api);
    await expect(made.start(7)).rejects.toThrow('reload the page');
    expect(await made.current()).toBeUndefined();
  });
});

describe('Recorder', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('ignores events a page makes itself, and removes its badge', () => {
    const seen: RecordedAction[] = [];
    const recorder = new Recorder(document, (a) => seen.push(a));
    document.body.innerHTML = '<button>Go</button>';
    const before = document.documentElement.children.length;
    recorder.start();
    recorder.start();
    expect(document.documentElement.children.length).toBe(before + 1);
    document.querySelector('button')!.click();
    expect(seen).toEqual([]);
    recorder.stop();
    expect(document.documentElement.children.length).toBe(before);
  });

  it('describes an element without its value', () => {
    document.body.innerHTML = '<label>Pin <input type="password" value="hunter2"></label><a href="https://a.example/x">X</a><a href="/y">X</a>';
    expect(describeElement(document.querySelector('input')!)).toEqual({ role: 'textbox', name: 'Pin', unique: true });
    expect(describeElement(document.querySelector('a')!)).toMatchObject({ unique: false, href: 'https://a.example/x' });
  });

  it('names icon-only controls after their icon, and gives repeated ones a place', () => {
    document.body.innerHTML = `
      <button><img alt="printer"></button>
      <button><span aria-label="reload"></span></button>
      <a href="https://files.example/1.pdf"><img alt="download"></a>
      <a href="https://files.example/2.pdf"><img alt="download"></a>
      <button><i></i></button>`;
    const [print, reload, blank] = document.querySelectorAll('button');
    expect(describeElement(print!)).toEqual({ role: 'button', name: 'printer', unique: true });
    expect(describeElement(reload!)).toEqual({ role: 'button', name: 'reload', unique: true });
    expect(describeElement(blank!)).toEqual({ role: 'button', name: '', unique: false, nth: 1 });
    expect(describeElement(document.querySelectorAll('a')[1]!)).toEqual({
      role: 'link', name: 'download', unique: false, nth: 2, href: 'https://files.example/2.pdf',
    });
  });

  it('describes a clicked element that has no role of its own', () => {
    document.body.innerHTML = `
      <table><tr><th class="p"><span class="p"><svg class="p"></svg><b class="p">Order date</b></span></th></tr></table>
      <div class="p"><i class="p"></i><span class="p">Unfulfilled</span></div>
      <div class="p" id="bare"></div>`;
    const isPointer = (el: Element) => el.classList.contains('p');
    const target = (selector: string) =>
      describeElement(pointerTarget(document.querySelector(selector)!, isPointer));
    expect(target('b')).toEqual({ role: 'columnheader', name: 'Order date', unique: true });
    expect(target('svg')).toEqual({ role: 'columnheader', name: 'Order date', unique: true });
    expect(target('div i')).toEqual({ role: 'generic', name: 'Unfulfilled', unique: true });
    expect(target('#bare')).toEqual({ role: '', name: '', unique: false });
  });
});
