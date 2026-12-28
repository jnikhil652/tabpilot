/**
 * Content-script entry point.
 *
 * Registers one `chrome.runtime.onMessage` listener that serves the tools which
 * must run in the page: `read_page`, `find`, `get_page_text`, `resolve_ref`,
 * `resolve_file_input`, `form_input`, `prepare_type` and the overlay controls.
 * Importing this module outside a real extension (JSDOM unit tests, a plain
 * page) is safe because the registration is guarded on `chrome.runtime`.
 */

import { buildA11yTree } from './a11y-tree';
import { getRefTarget, setFormInput, type FormInputValue } from './dom-actions';
import {
  clearFileInputMarker,
  markFileInput,
  resolveFileInput,
} from './file-input';
import { findElements, findExactElements, suggestTargets } from './find';
import { extractPattern, extractTable, extractText, hasPasswordField, pageHasText } from './extract';
import { AgentOverlay } from './overlay';
import { extractPageText } from './page-text';
import { describeElement, Recorder } from './recorder';
import { refRegistry, type RefRegistry } from './refs';
import {
  clearTypeTarget,
  execTypeText,
  focusTypeTarget,
  prepareTypeTarget,
  readTypeTarget,
} from './type-target';

export interface ContentRequest {
  type: string;
  args?: Record<string, unknown>;
}

export type ContentResponse = { ok: boolean; error?: string } & Record<string, unknown>;

const DEFAULT_AGENT_NAME = 'TabPilot';
const DEFAULT_AGENT_COLOR = 'blue';

let overlay: AgentOverlay | null = null;

let recorder: Recorder | null = null;

function getRecorder(doc: Document): Recorder {
  recorder ??= new Recorder(doc, (action) => {
    // Sent before the page can unload. Nobody answers, so errors are expected.
    void chrome.runtime.sendMessage({ type: 'recorded_action', ...action }).catch(() => undefined);
  });
  return recorder;
}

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

      case 'find_exact': {
        const role = asString(args['role']);
        const name = asString(args['name']);
        if (role === undefined || name === undefined) {
          return { ok: false, error: 'role and name are required' };
        }
        const matches = findExactElements(doc, role, name, registry, {
          nth: asNumber(args['nth']),
          row: asString(args['row']),
        });
        return { ok: true, count: matches.length, matches: matches.slice(0, 2) };
      }

      case 'has_password':
        return { ok: true, found: hasPasswordField(doc) };

      case 'has_text':
        return { ok: true, found: pageHasText(doc, asString(args['text']) ?? '') };

      case 'suggest_targets':
        return {
          ok: true,
          suggestions: suggestTargets(
            doc,
            asString(args['role']) ?? '',
            asString(args['name']) ?? '',
            registry,
          ),
        };

      case 'extract': {
        const pattern = asString(args['pattern']);
        if (pattern !== undefined) {
          const { text } = extractPageText(doc, { maxChars: 200_000 });
          const value = extractPattern(text, pattern);
          return { ok: true, count: value === undefined ? 0 : 1, value };
        }
        const el = registry.resolve(requireRef(args));
        if (el === null) return { ok: false, error: 'ref not found' };
        return {
          ok: true,
          count: 1,
          value: args['as'] === 'table' ? extractTable(el) : extractText(el),
        };
      }

      case 'get_page_text': {
        const result = extractPageText(doc, {
          maxChars: asNumber(args['maxChars']),
          cursor: asNumber(args['cursor']),
        });
        return { ok: true, ...result };
      }

      case 'describe_target': {
        const el = registry.resolve(requireRef(args));
        if (el === null) return { ok: false, error: 'ref not found' };
        return { ok: true, ...describeElement(el, registry) };
      }

      case 'record_start':
        getRecorder(doc).start();
        return { ok: true };

      case 'record_stop':
        recorder?.stop();
        return { ok: true };

      case 'resolve_ref': {
        const target = getRefTarget(requireRef(args), registry);
        return { ok: true, ...target };
      }

      case 'resolve_file_input': {
        const ref = asString(args['ref']);
        const selector = asString(args['selector']);
        const resolved = resolveFileInput({
          doc,
          registry,
          ...(ref === undefined ? {} : { ref }),
          ...(selector === undefined ? {} : { selector }),
        });
        if (!resolved.found) {
          if (resolved.error !== undefined) {
            return { ok: false, error: resolved.error };
          }
          return { ok: true, found: false };
        }
        const marker = markFileInput(resolved.input);
        return { ok: true, found: true, via: resolved.via, marker };
      }

      case 'clear_file_input': {
        const marker = asString(args['marker']);
        if (marker !== undefined) {
          clearFileInputMarker(doc, marker);
        }
        return { ok: true };
      }

      case 'prepare_type': {
        const ref = asString(args['ref']);
        const state = prepareTypeTarget(doc, ref, (id) => registry.resolve(id));
        return { ok: true, ...state };
      }

      case 'focus_type_target': {
        const marker = asString(args['marker']);
        if (marker === undefined || marker === '') {
          return { ok: false, error: 'type target is gone' };
        }
        const state = focusTypeTarget(doc, marker);
        return { ok: true, ...state };
      }

      case 'read_type_target': {
        const marker = asString(args['marker']);
        if (marker === undefined || marker === '') {
          return { ok: false, error: 'type target is gone' };
        }
        return { ok: true, ...readTypeTarget(doc, marker) };
      }

      case 'exec_type': {
        const marker = asString(args['marker']);
        const text = asString(args['text']);
        if (marker === undefined || marker === '' || text === undefined) {
          return { ok: false, error: 'type target is gone' };
        }
        return { ok: true, ...execTypeText(doc, marker, text) };
      }

      case 'clear_type_target': {
        const marker = asString(args['marker']);
        if (marker !== undefined && marker !== '') {
          clearTypeTarget(doc, marker);
        }
        return { ok: true };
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
        const current = getOverlay();
        current.show(agentName, color);
        // overlay_show immediately precedes CDP input (see #moveOverlay):
        // gate Stop until the click pulse or the safety timeout restores it.
        // overlay_move re-marks with coordinates; pulseClick restores.
        current.beginAgentInput();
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
