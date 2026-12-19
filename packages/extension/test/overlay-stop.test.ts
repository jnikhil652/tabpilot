// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { handleContentMessage } from '../src/content/index';
import { getRefTarget } from '../src/content/dom-actions';
import {
  AGENT_INPUT_RESTORE_MS,
  AGENT_INPUT_SAFETY_MS,
  AgentOverlay,
  OVERLAY_ROOT_ID,
} from '../src/content/overlay';
import { RefRegistry } from '../src/content/refs';

const STOP_MESSAGE = { type: 'toggle_kill_switch', active: true, reason: 'panel' };

let overlays: AgentOverlay[] = [];

function makeOverlay(send: (message: unknown) => void): {
  overlay: AgentOverlay;
  badge: HTMLElement;
  stop: HTMLElement;
} {
  const overlay = new AgentOverlay({ document, sendRuntimeMessage: send });
  overlays.push(overlay);
  overlay.show('Codex · a3f', 'blue');
  const shadow = document.getElementById(OVERLAY_ROOT_ID)?.shadowRoot;
  const badge = shadow?.querySelector<HTMLElement>('.tp-badge');
  const stop = shadow?.querySelector<HTMLElement>('.tp-stop');
  if (!badge || !stop) {
    throw new Error('overlay badge/stop missing');
  }
  return { overlay, badge, stop };
}

function pointerEvents(el: Element): string {
  return el.ownerDocument.defaultView?.getComputedStyle(el).pointerEvents ?? '';
}

beforeEach(() => {
  document.body.innerHTML = '';
  document.getElementById(OVERLAY_ROOT_ID)?.remove();
  overlays = [];
});

afterEach(() => {
  for (const overlay of overlays) {
    overlay.destroy();
  }
  overlays = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, 'elementFromPoint');
  Reflect.deleteProperty(document, 'elementsFromPoint');
  document.getElementById(OVERLAY_ROOT_ID)?.remove();
  document.body.innerHTML = '';
});

describe('AgentOverlay Stop gating', () => {
  it('lets the user click Stop when no agent input is in progress', () => {
    const send = vi.fn();
    const { badge, stop } = makeOverlay(send);

    expect(pointerEvents(badge)).not.toBe('none');
    expect(pointerEvents(stop)).not.toBe('none');
    stop.click();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(STOP_MESSAGE);
  });

  it('gates Stop while agent input is in progress', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const { overlay, badge, stop } = makeOverlay(send);

    // overlay_move marks agent input before the CDP mouse events fire.
    overlay.moveCursor(950, 20);

    expect(overlay.agentInputActive).toBe(true);
    // pointer-events:none is what makes a (trusted) CDP click pass through
    // the badge to the page instead of landing on Stop.
    expect(pointerEvents(badge)).toBe('none');
    expect(pointerEvents(stop)).toBe('none');
    stop.click();
    expect(send).not.toHaveBeenCalled();
  });

  it('restores Stop shortly after the click pulse (overlay_click)', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const { overlay, badge, stop } = makeOverlay(send);

    overlay.moveCursor(950, 20);
    overlay.pulseClick(950, 20);
    stop.click();
    expect(send).not.toHaveBeenCalled();

    vi.advanceTimersByTime(AGENT_INPUT_RESTORE_MS - 1);
    expect(overlay.agentInputActive).toBe(true);
    expect(pointerEvents(stop)).toBe('none');

    vi.advanceTimersByTime(1);
    expect(overlay.agentInputActive).toBe(false);
    expect(pointerEvents(badge)).not.toBe('none');
    expect(pointerEvents(stop)).not.toBe('none');
    stop.click();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(STOP_MESSAGE);
  });

  it('restores Stop on the safety timeout after the last move', () => {
    vi.useFakeTimers();
    const send = vi.fn();
    const { overlay, stop } = makeOverlay(send);

    // A hover has no click pulse: only the safety timeout restores Stop.
    overlay.moveCursor(100, 100);
    vi.advanceTimersByTime(AGENT_INPUT_SAFETY_MS - 1);
    expect(overlay.agentInputActive).toBe(true);

    // A further move re-arms the safety timeout.
    overlay.moveCursor(120, 100);
    vi.advanceTimersByTime(AGENT_INPUT_SAFETY_MS - 1);
    expect(overlay.agentInputActive).toBe(true);
    stop.click();
    expect(send).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(overlay.agentInputActive).toBe(false);
    stop.click();
    expect(send).toHaveBeenCalledWith(STOP_MESSAGE);
  });

  it('ducks the badge to the opposite corner when the target is under it', () => {
    const send = vi.fn();
    const { overlay, badge } = makeOverlay(send);
    vi.spyOn(badge, 'getBoundingClientRect').mockReturnValue({
      left: 900,
      top: 12,
      width: 220,
      height: 34,
      right: 1120,
      bottom: 46,
      x: 900,
      y: 12,
      toJSON: () => ({}),
    } as DOMRect);

    overlay.beginAgentInput(950, 25);
    expect(badge.classList.contains('tp-badge-bottom-left')).toBe(true);

    overlay.beginAgentInput(100, 100);
    expect(badge.classList.contains('tp-badge-bottom-left')).toBe(false);
  });
});

describe('coveredBy ignores the TabPilot overlay', () => {
  it('never reports the overlay host as covering a target', () => {
    const send = vi.fn();
    makeOverlay(send);

    document.body.innerHTML =
      '<button id="menu">Account</button><div id="cover" role="dialog" aria-label="Cookies"></div>';
    const target = document.getElementById('menu');
    const cover = document.getElementById('cover');
    const host = document.getElementById(OVERLAY_ROOT_ID);
    if (!target || !cover || !host?.shadowRoot) {
      throw new Error('fixture missing');
    }
    const stop = host.shadowRoot.querySelector<HTMLElement>('.tp-stop');
    if (!stop) {
      throw new Error('stop missing');
    }
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({
      left: 60,
      top: 85,
      width: 80,
      height: 30,
      right: 140,
      bottom: 115,
      x: 60,
      y: 85,
      toJSON: () => ({}),
    } as DOMRect);

    const registry = new RefRegistry();
    const ref = registry.assign(target);

    // Hit-test at the target centre lands on the overlay badge (as the
    // top-right DTDC menu click did): pierced to Stop inside the shadow.
    document.elementFromPoint = () => host;
    Object.defineProperty(host.shadowRoot, 'elementFromPoint', {
      value: () => stop,
      configurable: true,
    });
    expect(getRefTarget(ref, registry).coveredBy).toBeUndefined();

    // Whatever sits underneath the overlay is still reported.
    document.elementsFromPoint = () => [host, cover];
    expect(getRefTarget(ref, registry).coveredBy).toBe('dialog "Cookies"');

    // Sanity: a genuine non-overlay cover is reported the same way.
    Reflect.deleteProperty(document, 'elementsFromPoint');
    document.elementFromPoint = () => cover;
    expect(getRefTarget(ref, registry).coveredBy).toBe('dialog "Cookies"');

    Reflect.deleteProperty(host.shadowRoot, 'elementFromPoint');
  });
});

describe('overlay content messages', () => {
  it('gate on overlay_show/overlay_move and restore on overlay_click', () => {
    vi.useFakeTimers();
    try {
      expect(handleContentMessage({ type: 'overlay_show', args: { agentName: 'Codex' } }).ok).toBe(true);
      const shadow = document.getElementById(OVERLAY_ROOT_ID)?.shadowRoot;
      const badge = shadow?.querySelector<HTMLElement>('.tp-badge');
      const stop = shadow?.querySelector<HTMLElement>('.tp-stop');
      if (!badge || !stop) {
        throw new Error('overlay badge/stop missing');
      }
      expect(pointerEvents(badge)).toBe('none');
      expect(pointerEvents(stop)).toBe('none');

      expect(handleContentMessage({ type: 'overlay_move', args: { x: 40, y: 50 } }).ok).toBe(true);
      expect(pointerEvents(stop)).toBe('none');

      expect(handleContentMessage({ type: 'overlay_click', args: { x: 40, y: 50 } }).ok).toBe(true);
      vi.advanceTimersByTime(AGENT_INPUT_RESTORE_MS);
      expect(pointerEvents(stop)).not.toBe('none');
    } finally {
      handleContentMessage({ type: 'overlay_hide' });
    }
  });
});
