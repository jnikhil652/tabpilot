/**
 * Action log for `gif_record`.
 *
 * While a tab is recording, click / hover / drag / type / key / scroll / navigate
 * are stored with a timestamp, CSS coordinates and a short caption. Typed text
 * from a password field is never stored — the caption is `type "(password)"`.
 */

export const GIF_LABEL_MAX_CHARS = 40;
export const GIF_DEFAULT_MAX_WIDTH = 1280;
export const GIF_DEFAULT_QUALITY = 'medium' as const;

export type GifActionKind = 'click' | 'hover' | 'drag' | 'type' | 'key' | 'scroll' | 'navigate';

export interface GifAction {
  kind: GifActionKind;
  /** Milliseconds since the Unix epoch. */
  t: number;
  /** CSS pixels. */
  x: number;
  y: number;
  label: string;
}

export interface GifActionDraft {
  kind: GifActionKind;
  x?: number;
  y?: number;
  /** Visible text. Ignored when `password` is true. */
  text?: string;
  /** Accessible name for click and hover. */
  name?: string;
  password?: boolean;
  url?: string;
  key?: string;
  direction?: string;
}

export type GifQualityInput = number | 'low' | 'medium' | 'high';

export interface GifRecordOptions {
  showClicks: boolean;
  showLabels: boolean;
  quality: GifQualityInput;
  fps?: number;
  delayMs?: number;
  maxWidth: number;
  filename?: string;
}

const KINDS = new Set<GifActionKind>([
  'click',
  'hover',
  'drag',
  'type',
  'key',
  'scroll',
  'navigate',
]);

export function isGifActionKind(value: string): value is GifActionKind {
  return KINDS.has(value as GifActionKind);
}

/** Clip a caption to 40 characters, counting Unicode code points. */
export function truncateGifLabel(label: string, maxChars = GIF_LABEL_MAX_CHARS): string {
  const chars = Array.from(label);
  if (chars.length <= maxChars) {
    return label;
  }
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

function quote(value: string): string {
  return `"${value.replace(/"/g, "'")}"`;
}

/**
 * Build the caption drawn on a frame.
 * Password drafts never interpolate `text`, even when it was supplied.
 */
export function gifActionLabel(draft: GifActionDraft): string {
  let label: string;
  switch (draft.kind) {
    case 'click':
      label = draft.name !== undefined && draft.name !== '' ? `click ${quote(draft.name)}` : 'click';
      break;
    case 'hover':
      label = draft.name !== undefined && draft.name !== '' ? `hover ${quote(draft.name)}` : 'hover';
      break;
    case 'drag':
      label = 'drag';
      break;
    case 'type':
      label = draft.password === true ? 'type "(password)"' : `type ${quote(draft.text ?? '')}`;
      break;
    case 'key':
      label = `key ${quote(draft.key ?? '')}`;
      break;
    case 'scroll':
      label = `scroll ${quote(draft.direction ?? 'down')}`;
      break;
    case 'navigate':
      label = `navigate ${quote(draft.url ?? '')}`;
      break;
    default:
      label = 'action';
      break;
  }
  return truncateGifLabel(label);
}

export class GifActionLog {
  readonly #actions = new Map<number, GifAction[]>();

  /** Start a tab's log, dropping anything recorded for a previous take. */
  begin(tabId: number): void {
    this.#actions.set(tabId, []);
  }

  /** Append one action. Returns undefined when this tab is not recording. */
  record(tabId: number, draft: GifActionDraft, now: number): GifAction | undefined {
    const list = this.#actions.get(tabId);
    if (list === undefined) {
      return undefined;
    }
    const action: GifAction = {
      kind: draft.kind,
      t: now,
      x: draft.x ?? 0,
      y: draft.y ?? 0,
      label: gifActionLabel(draft),
    };
    list.push(action);
    return action;
  }

  list(tabId: number): readonly GifAction[] {
    return this.#actions.get(tabId) ?? [];
  }

  clear(tabId: number): void {
    this.#actions.delete(tabId);
  }
}

export function parseGifQuality(
  value: unknown,
): { ok: true; quality: GifQualityInput } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true, quality: GIF_DEFAULT_QUALITY };
  }
  if (value === 'low' || value === 'medium' || value === 'high') {
    return { ok: true, quality: value };
  }
  if (typeof value === 'string' && /^(?:[1-9]|[12]\d|30)$/.test(value.trim())) {
    return { ok: true, quality: Number(value.trim()) };
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 30) {
    return { ok: true, quality: value };
  }
  return { ok: false, message: 'quality must be 1–30 or low, medium or high' };
}

function readOptionalBoolean(
  value: unknown,
  name: string,
  fallback: boolean,
): { ok: true; value: boolean } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true, value: fallback };
  }
  if (typeof value === 'boolean') {
    return { ok: true, value };
  }
  return { ok: false, message: `${name} must be a boolean` };
}

function readOptionalPositive(
  value: unknown,
  name: string,
  max: number,
): { ok: true; value: number | undefined } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= max) {
    return { ok: true, value };
  }
  return { ok: false, message: `${name} must be a positive number up to ${max}` };
}

/** Defaults used when start or export omits an option. Invalid values are rejected. */
export function readGifRecordOptions(
  args: Record<string, unknown>,
): { ok: true; options: GifRecordOptions } | { ok: false; message: string } {
  const showClicks = readOptionalBoolean(args['showClicks'], 'showClicks', true);
  if (!showClicks.ok) {
    return showClicks;
  }
  const showLabels = readOptionalBoolean(args['showLabels'], 'showLabels', true);
  if (!showLabels.ok) {
    return showLabels;
  }
  const quality = parseGifQuality(args['quality']);
  if (!quality.ok) {
    return quality;
  }
  const fps = readOptionalPositive(args['fps'], 'fps', 60);
  if (!fps.ok) {
    return fps;
  }
  const delayMs = readOptionalPositive(args['delayMs'], 'delayMs', 60_000);
  if (!delayMs.ok) {
    return delayMs;
  }
  const maxWidth = readOptionalPositive(args['maxWidth'], 'maxWidth', 4096);
  if (!maxWidth.ok) {
    return maxWidth;
  }
  const filenameRaw = args['filename'];
  if (filenameRaw !== undefined && (typeof filenameRaw !== 'string' || filenameRaw.trim() === '')) {
    return { ok: false, message: 'filename must be a non-empty string' };
  }
  const width = maxWidth.value === undefined ? GIF_DEFAULT_MAX_WIDTH : Math.round(maxWidth.value);
  return {
    ok: true,
    options: {
      showClicks: showClicks.value,
      showLabels: showLabels.value,
      quality: quality.quality,
      ...(fps.value === undefined ? {} : { fps: fps.value }),
      ...(delayMs.value === undefined ? {} : { delayMs: Math.round(delayMs.value) }),
      maxWidth: width,
      ...(typeof filenameRaw === 'string' ? { filename: filenameRaw.trim() } : {}),
    },
  };
}

/** `tabpilot/<safe>.gif`, stripping directories and odd characters. */
export function gifExportFilename(requested: string | undefined, now: number): string {
  const fallback = `recording-${now}.gif`;
  if (requested === undefined || requested.trim() === '') {
    return `tabpilot/${fallback}`;
  }
  const base = requested.trim().split(/[/\\]/).pop() ?? fallback;
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '');
  let withExt = cleaned.toLowerCase().endsWith('.gif') ? cleaned : `${cleaned}.gif`;
  if (withExt === '.gif' || withExt === '') {
    withExt = fallback;
  }
  if (withExt.length > 80) {
    const trimmed = withExt.slice(0, 76).replace(/\.gif$/i, '');
    withExt = `${trimmed}.gif`;
  }
  return `tabpilot/${withExt}`;
}
