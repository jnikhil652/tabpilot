/**
 * Visible "an agent is driving this tab" indicator.
 *
 * Everything lives inside a shadow root on `#tabpilot-overlay-root`, so hostile
 * or merely careless page CSS cannot restyle it. The border and cursor are
 * `pointer-events: none`; only the Stop button is clickable, and it fires the
 * `toggle_kill_switch` runtime message with an explicit stop state.
 *
 * While agent input is in progress (`beginAgentInput`, driven by the
 * `overlay_show`/`overlay_move` content messages just before CDP mouse
 * events) the whole badge — Stop included — is also `pointer-events: none`:
 * CDP mouse events are trusted, so without this an agent click at the
 * top-right corner lands on Stop and trips the kill switch. Pointer events
 * are restored shortly after the click (`overlay_click`, see
 * `scheduleAgentInputEnd`) and always within `AGENT_INPUT_SAFETY_MS` of the
 * last move, so the user can always reach Stop again.
 */

/** Host id — also skipped by the a11y tree / page-text walkers. */
export const OVERLAY_ROOT_ID = 'tabpilot-overlay-root';
/** Attribute marker on the host, used to ignore the overlay in page reads. */
export const OVERLAY_ATTR = 'data-tabpilot-overlay';

/** Delay after an agent click before Stop becomes clickable again. */
export const AGENT_INPUT_RESTORE_MS = 400;
/** Safety timeout: Stop is reachable again this long after the last agent move. */
export const AGENT_INPUT_SAFETY_MS = 3000;

/** Chrome tab-group names mapped to the colours Chrome uses for groups. */
const TAB_GROUP_COLORS: Record<string, string> = {
  grey: '#5f6368',
  gray: '#5f6368',
  blue: '#1a73e8',
  red: '#d93025',
  yellow: '#f9ab00',
  green: '#1e8e3e',
  pink: '#d01884',
  purple: '#9334e6',
  cyan: '#007b83',
  orange: '#fa903e',
};

const CSS = `
:host {
  all: initial;
}
.tp-border {
  position: fixed;
  inset: 0;
  box-sizing: border-box;
  border: 3px solid var(--tp-color, #1a73e8);
  box-shadow: inset 0 0 18px 2px color-mix(in srgb, var(--tp-color, #1a73e8) 55%, transparent);
  pointer-events: none;
}
.tp-badge {
  position: fixed;
  top: 12px;
  right: 12px;
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: 320px;
  padding: 6px 8px 6px 12px;
  border-radius: 999px;
  background: rgba(17, 17, 17, 0.92);
  color: #ffffff;
  font: 500 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  letter-spacing: 0.01em;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28);
  pointer-events: auto;
}
.tp-badge.tp-badge-bottom-left {
  top: auto;
  bottom: 12px;
  left: 12px;
  right: auto;
}
.tp-dot {
  width: 8px;
  height: 8px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--tp-color, #1a73e8);
  box-shadow: 0 0 8px var(--tp-color, #1a73e8);
}
.tp-agent {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.tp-stop {
  appearance: none;
  border: 1px solid rgba(255, 255, 255, 0.35);
  border-radius: 999px;
  padding: 2px 10px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.tp-stop:hover,
.tp-stop:focus-visible {
  background: rgba(255, 255, 255, 0.14);
  outline: none;
}
.tp-cursor {
  position: fixed;
  top: 0;
  left: 0;
  width: 16px;
  height: 16px;
  margin: -8px 0 0 -8px;
  border-radius: 50%;
  background: var(--tp-color, #1a73e8);
  box-shadow:
    0 0 0 2px rgba(255, 255, 255, 0.9),
    0 0 14px 4px color-mix(in srgb, var(--tp-color, #1a73e8) 70%, transparent);
  pointer-events: none;
  transition: transform 120ms cubic-bezier(0.2, 0.7, 0.3, 1);
}
.tp-cursor.tp-pulse {
  animation: tp-pulse 420ms ease-out;
}
@keyframes tp-pulse {
  0% {
    box-shadow:
      0 0 0 2px rgba(255, 255, 255, 0.9),
      0 0 0 0 color-mix(in srgb, var(--tp-color, #1a73e8) 80%, transparent);
  }
  100% {
    box-shadow:
      0 0 0 2px rgba(255, 255, 255, 0.9),
      0 0 0 18px transparent;
  }
}
`;

export interface AgentOverlayOptions {
  /** Document to mount into. Defaults to the page's `document`. */
  document?: Document;
  /** Test seam / override for the kill-switch message. */
  sendRuntimeMessage?: (message: unknown) => void;
}

function sendKillSwitch(message: unknown): void {
  if (typeof chrome === 'undefined' || chrome.runtime?.sendMessage === undefined) {
    return;
  }
  try {
    chrome.runtime.sendMessage(message);
  } catch {
    // The extension context can be gone (tab closed mid-action).
  }
}

function normalizeColor(color: string): string {
  const key = color.trim().toLowerCase();
  return TAB_GROUP_COLORS[key] ?? color;
}

export class AgentOverlay {
  readonly #doc: Document;
  readonly #send: (message: unknown) => void;

  #host: HTMLElement | null = null;
  #shadow: ShadowRoot | null = null;
  #label: HTMLElement | null = null;
  #badge: HTMLElement | null = null;
  #stop: HTMLElement | null = null;
  #cursor: HTMLElement | null = null;
  #pulseTimer: number | null = null;
  #restoreTimer: number | null = null;
  #safetyTimer: number | null = null;
  #agentInputActive = false;
  #agentName: string | null = null;
  #color: string | null = null;

  constructor(options: AgentOverlayOptions = {}) {
    const doc =
      options.document ?? (typeof document === 'undefined' ? undefined : document);
    if (doc === undefined) {
      throw new Error('AgentOverlay requires a document');
    }
    this.#doc = doc;
    this.#send = options.sendRuntimeMessage ?? sendKillSwitch;
    this.#mount();
  }

  /** The overlay host element, or `null` after `destroy()`. */
  get host(): HTMLElement | null {
    return this.#host;
  }

  /** The isolated shadow root, or `null` after `destroy()`. */
  get shadowRoot(): ShadowRoot | null {
    return this.#shadow;
  }

  get agentName(): string | null {
    return this.#agentName;
  }

  get color(): string | null {
    return this.#color;
  }

  /** Whether agent input is in progress and Stop is gated off. */
  get agentInputActive(): boolean {
    return this.#agentInputActive;
  }

  #mount(): void {
    const existing = this.#doc.getElementById(OVERLAY_ROOT_ID);
    existing?.remove();

    const host = this.#doc.createElement('div');
    host.id = OVERLAY_ROOT_ID;
    host.setAttribute(OVERLAY_ATTR, '');
    host.style.cssText =
      'position:fixed;inset:0;z-index:2147483647;pointer-events:none;display:none;';
    host.style.setProperty('--tp-color', TAB_GROUP_COLORS['blue'] ?? '#1a73e8');

    const shadow = host.attachShadow({ mode: 'open' });

    const style = this.#doc.createElement('style');
    style.textContent = CSS;

    const border = this.#doc.createElement('div');
    border.className = 'tp-border';

    const badge = this.#doc.createElement('div');
    badge.className = 'tp-badge';

    const dot = this.#doc.createElement('span');
    dot.className = 'tp-dot';

    const label = this.#doc.createElement('span');
    label.className = 'tp-agent';
    label.textContent = 'TabPilot';

    const stop = this.#doc.createElement('button');
    stop.className = 'tp-stop';
    stop.type = 'button';
    stop.textContent = 'Stop';
    stop.addEventListener('click', () => {
      // Belt and braces: the badge is pointer-events:none while agent input
      // is in progress, so a real click passes through to the page. This
      // also stops clicks synthesized straight at the button.
      if (this.#agentInputActive) {
        return;
      }
      this.#send({ type: 'toggle_kill_switch', active: true, reason: 'panel' });
    });

    badge.append(dot, label, stop);

    const cursor = this.#doc.createElement('div');
    cursor.className = 'tp-cursor';
    cursor.style.transform = 'translate3d(0px, 0px, 0)';

    shadow.append(style, border, badge, cursor);
    this.#doc.documentElement.append(host);

    this.#host = host;
    this.#shadow = shadow;
    this.#label = label;
    this.#badge = badge;
    this.#stop = stop;
    this.#cursor = cursor;
  }

  /** Reveal the overlay with the session's agent label and tab-group colour. */
  show(agentName: string, color: string): void {
    const host = this.#host;
    if (host === null) {
      return;
    }
    this.#agentName = agentName;
    this.#color = normalizeColor(color);
    host.style.setProperty('--tp-color', this.#color);
    host.setAttribute('data-agent', agentName);
    if (this.#label !== null) {
      this.#label.textContent = agentName;
    }
    host.style.display = 'block';
  }

  /** Hide the overlay but keep it mounted (cheap to show again). */
  hide(): void {
    if (this.#host !== null) {
      this.#host.style.display = 'none';
    }
    this.#endAgentInput();
    this.#clearPulseTimer();
  }

  /** Remove the overlay from the DOM for good. */
  destroy(): void {
    this.#endAgentInput();
    this.#clearPulseTimer();
    this.#host?.remove();
    this.#host = null;
    this.#shadow = null;
    this.#label = null;
    this.#badge = null;
    this.#stop = null;
    this.#cursor = null;
  }

  /**
   * Mark agent input as in progress: the badge (Stop included) stops
   * hit-testing so an agent click can never land on Stop. Pointer events
   * come back via `scheduleAgentInputEnd` after a click, or at the latest
   * `AGENT_INPUT_SAFETY_MS` after the last call here (e.g. after a hover,
   * which has no click pulse). When `x`/`y` fall inside the badge, the badge
   * ducks to the opposite corner for this action.
   */
  beginAgentInput(x?: number, y?: number): void {
    this.#agentInputActive = true;
    this.#clearRestoreTimer();
    if (this.#badge !== null) {
      this.#badge.style.pointerEvents = 'none';
    }
    if (this.#stop !== null) {
      this.#stop.style.pointerEvents = 'none';
    }
    if (x !== undefined && y !== undefined) {
      this.#relocateBadge(x, y);
    }
    this.#armSafetyTimer();
  }

  /**
   * Restore Stop shortly after an agent click. The delay lets the released
   * mouse event (and any trailing click dispatch) pass through to the page
   * before the badge becomes hit-testable again.
   */
  scheduleAgentInputEnd(): void {
    if (!this.#agentInputActive) {
      return;
    }
    this.#clearRestoreTimer();
    const view = this.#doc.defaultView;
    if (view !== null) {
      this.#restoreTimer = view.setTimeout(() => {
        this.#restoreTimer = null;
        this.#endAgentInput();
      }, AGENT_INPUT_RESTORE_MS);
    }
  }

  /** Glide the cursor to viewport coordinates. */
  moveCursor(x: number, y: number): void {
    this.beginAgentInput(x, y);
    if (this.#cursor === null) {
      return;
    }
    const left = Math.round(x);
    const top = Math.round(y);
    this.#cursor.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

  /** Move the cursor and play the click pulse. */
  pulseClick(x: number, y: number): void {
    this.moveCursor(x, y);
    const cursor = this.#cursor;
    if (cursor === null) {
      return;
    }
    this.#clearPulseTimer();
    cursor.classList.remove('tp-pulse');
    // Force a style flush so the animation restarts on a repeated click.
    void cursor.offsetWidth;
    cursor.classList.add('tp-pulse');

    const view = this.#doc.defaultView;
    if (view !== null) {
      this.#pulseTimer = view.setTimeout(() => {
        cursor.classList.remove('tp-pulse');
        this.#pulseTimer = null;
      }, 450);
    }
    this.scheduleAgentInputEnd();
  }

  #endAgentInput(): void {
    this.#agentInputActive = false;
    this.#clearRestoreTimer();
    this.#clearSafetyTimer();
    if (this.#badge !== null) {
      this.#badge.style.pointerEvents = '';
      this.#badge.classList.remove('tp-badge-bottom-left');
    }
    if (this.#stop !== null) {
      this.#stop.style.pointerEvents = '';
    }
  }

  /** Duck the badge to the opposite corner when the target is underneath it. */
  #relocateBadge(x: number, y: number): void {
    const badge = this.#badge;
    if (badge === null) {
      return;
    }
    const rect = badge.getBoundingClientRect();
    const inside =
      rect.width > 0 &&
      rect.height > 0 &&
      x >= rect.left &&
      x <= rect.right &&
      y >= rect.top &&
      y <= rect.bottom;
    badge.classList.toggle('tp-badge-bottom-left', inside);
  }

  #armSafetyTimer(): void {
    this.#clearSafetyTimer();
    const view = this.#doc.defaultView;
    if (view !== null) {
      this.#safetyTimer = view.setTimeout(() => {
        this.#safetyTimer = null;
        this.#endAgentInput();
      }, AGENT_INPUT_SAFETY_MS);
    }
  }

  #clearPulseTimer(): void {
    if (this.#pulseTimer !== null) {
      this.#doc.defaultView?.clearTimeout(this.#pulseTimer);
      this.#pulseTimer = null;
    }
  }

  #clearRestoreTimer(): void {
    if (this.#restoreTimer !== null) {
      this.#doc.defaultView?.clearTimeout(this.#restoreTimer);
      this.#restoreTimer = null;
    }
  }

  #clearSafetyTimer(): void {
    if (this.#safetyTimer !== null) {
      this.#doc.defaultView?.clearTimeout(this.#safetyTimer);
      this.#safetyTimer = null;
    }
  }
}
