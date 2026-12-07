/**
 * Content-script entry point.
 *
 * Registers one `chrome.runtime.onMessage` listener that serves the tools which
 * must run in the page: `read_page`, `find`, `get_page_text`, `resolve_ref`,
 * `form_input` and the overlay controls. Importing this module outside a real
 * extension (JSDOM unit tests, a plain page) is safe because the registration
 * is guarded on `chrome.runtime` being present.
 */

import { buildA11yTree } from './a11y-tree';
import { getRefTarget, setFormInput, type FormInputValue } from './dom-actions';
import { findElements } from './find';
import { AgentOverlay } from './overlay';
import { extractPageText } from './page-text';
import { refRegistry, type RefRegistry } from './refs';

export interface ContentRequest {
  type: string;
  args?: Record<string, unknown>;
}

export type ContentResponse = { ok: boolean; error?: string } & Record<string, unknown>;

const DEFAULT_AGENT_NAME = 'TabPilot';
const DEFAULT_AGENT_COLOR = 'blue';

let overlay: AgentOverlay | null = null;

function getOverlay(): AgentOverlay {
  overlay ??= new AgentOverlay();
  return overlay;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asFormValue(value: unknown): FormInputValue | undefined {
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
    return value;
  }
  return undefined;
}

function requireRef(args: Record<string, unknown>): string {
  const ref = asString(args['ref']);
  if (ref === undefined) {
    throw new Error('ref is required');
  }
  return ref;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Handle one content-script message. Exported separately from the listener so
 * it can be exercised directly (and reused by future frame routing).
 */
export function handleContentMessage(
  message: ContentRequest,
  doc: Document = document,
  registry: RefRegistry = refRegistry,
): ContentResponse {
  const args = message.args ?? {};

  try {
    switch (message.type) {
      case 'read_page': {
        const result = buildA11yTree(doc, {
          interactiveOnly: asBoolean(args['interactiveOnly']),
          maxDepth: asNumber(args['depth'] ?? args['maxDepth']),
          maxChars: asNumber(args['maxChars']),
          ref: asString(args['ref']),
          registry,
        });
        return { ok: true, ...result };
      }

      case 'find': {
        const query = asString(args['query']);
        if (query === undefined || query.trim() === '') {
          return { ok: false, error: 'query is required' };
        }
        const matches = findElements(doc, query, {
          limit: asNumber(args['limit']),
          interactiveOnly: asBoolean(args['interactiveOnly']),
          registry,
        });
        return { ok: true, matches };
      }

      case 'get_page_text': {
        const result = extractPageText(doc, {
          maxChars: asNumber(args['maxChars']),
          cursor: asNumber(args['cursor']),
        });
        return { ok: true, ...result };
      }

      case 'resolve_ref': {
        const target = getRefTarget(requireRef(args), registry);
        return { ok: true, ...target };
      }

      case 'form_input': {
        const ref = requireRef(args);
        let value = asFormValue(args['value']);
        if (value === undefined && typeof args['selected'] !== 'undefined') {
          value = asFormValue(args['selected']);
        }
        if (value === undefined && typeof args['checked'] === 'boolean') {
          value = args['checked'];
        }
        if (value === undefined) {
          return { ok: false, error: 'value, checked or selected is required' };
        }
        const result = setFormInput(ref, value, registry);
        return { ok: true, ...result };
      }

      case 'overlay_show': {
        const agentName = asString(args['agentName'] ?? args['name']) ?? DEFAULT_AGENT_NAME;
        const color = asString(args['color']) ?? DEFAULT_AGENT_COLOR;
        getOverlay().show(agentName, color);
        return { ok: true, agentName, color };
      }

      case 'overlay_move': {
        getOverlay().moveCursor(asNumber(args['x']) ?? 0, asNumber(args['y']) ?? 0);
        return { ok: true };
      }

      case 'overlay_click': {
        getOverlay().pulseClick(asNumber(args['x']) ?? 0, asNumber(args['y']) ?? 0);
        return { ok: true };
      }

      case 'overlay_hide': {
        getOverlay().hide();
        return { ok: true };
      }

      default:
        return { ok: false, error: `unknown message type: ${message.type}` };
    }
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function isContentRequest(message: unknown): message is ContentRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    typeof (message as { type?: unknown }).type === 'string'
  );
}

/**
 * Attach the runtime listener. No-ops when `chrome.runtime` is missing, which
 * keeps JSDOM imports and non-extension pages quiet.
 */
export function registerContentScript(): void {
  const runtime = typeof chrome === 'undefined' ? undefined : chrome.runtime;
  if (runtime?.onMessage === undefined) {
    return;
  }

  runtime.onMessage.addListener(
    (message: unknown, _sender: chrome.runtime.MessageSender, sendResponse: (response: unknown) => void) => {
      if (!isContentRequest(message)) {
        return false;
      }
      sendResponse(handleContentMessage(message));
      return false;
    },
  );
}

registerContentScript();
