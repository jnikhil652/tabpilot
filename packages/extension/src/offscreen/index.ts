/**
 * Offscreen document: JPEG resize and GIF recording.
 *
 * The service worker (`src/background/tools.ts`) creates `offscreen.html` and
 * sends `chrome.runtime` messages with `target: 'offscreen'`:
 *
 * - `{ type: 'image_resize', dataBase64, maxWidth? }` →
 *   `{ ok, dataBase64, width, height, scaleFactor }` (JPEG quality 0.7)
 * - `{ type: 'gif_record', action: 'start' | 'addFrame' | 'stop' | 'export', tabId, ... }`
 *   Frames are drawn to a canvas, then `export` returns GIF89a `dataBase64`
 *   plus a `dataUrl` the background downloads to `tabpilot/<filename>.gif`.
 *
 * Top-level `chrome.runtime` access is guarded so this module can be imported
 * under Vitest without a browser.
 */

import {
  assignGifActions,
  drawGifOverlays,
  encodeGif,
  gifActionScale,
  gifScaledSize,
  resolveGifFrameDelayMs,
  type GifFrame,
  type GifOverlayAction,
} from './gif-encoder';

const DEFAULT_MAX_WIDTH = 1280;
const JPEG_QUALITY = 0.7;
const DEFAULT_FRAME_DELAY_MS = 100;

interface GifSession {
  recording: boolean;
  frames: GifFrame[];
  actions: GifOverlayAction[];
  showClicks: boolean;
  showLabels: boolean;
  quality: number | 'low' | 'medium' | 'high';
  maxWidth: number;
  fps?: number;
  delayMs?: number;
}

const sessions = new Map<number, GifSession>();
let listenerAttached = false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(bytes.length, offset + chunkSize);
    let binary = '';
    for (let index = offset; index < end; index += 1) {
      binary += String.fromCharCode(bytes[index] ?? 0);
    }
    parts.push(binary);
  }
  return btoa(parts.join(''));
}

function base64ToBytes(value: string): Uint8Array {
  const payload = value.replace(/^data:[^,]*,/, '').trim();
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

interface DrawingSurface {
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
  toJpeg(quality: number): Promise<Blob>;
}

function createSurface(width: number, height: number): DrawingSurface {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (context === null) {
      throw new Error('2d canvas is unavailable');
    }
    return {
      context,
      toJpeg(quality: number): Promise<Blob> {
        return canvas.convertToBlob({ type: 'image/jpeg', quality });
      },
    };
  }

  if (typeof document === 'undefined') {
    throw new Error('canvas is unavailable');
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (context === null) {
    throw new Error('2d canvas is unavailable');
  }
  return {
    context,
    toJpeg(quality: number): Promise<Blob> {
      return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (blob) => {
            if (blob === null) {
              reject(new Error('JPEG encoding failed'));
              return;
            }
            resolve(blob);
          },
          'image/jpeg',
          quality,
        );
      });
    },
  };
}

function scaledSize(
  naturalWidth: number,
  naturalHeight: number,
  maxWidth: number,
): { width: number; height: number; scaleFactor: number } {
  const widthIn = Math.max(1, Math.round(naturalWidth));
  const heightIn = Math.max(1, Math.round(naturalHeight));
  const limit = maxWidth > 0 ? maxWidth : widthIn;
  if (widthIn <= limit) {
    return { width: widthIn, height: heightIn, scaleFactor: 1 };
  }
  const width = limit;
  const height = Math.max(1, Math.round((heightIn / widthIn) * width));
  return { width, height, scaleFactor: widthIn / width };
}

async function bitmapFromBase64(dataBase64: string): Promise<ImageBitmap> {
  const bytes = base64ToBytes(dataBase64);
  const blob = new Blob([toArrayBuffer(bytes)], { type: 'image/jpeg' });
  return createImageBitmap(blob);
}

export async function resizeImage(
  dataBase64: string,
  maxWidth = DEFAULT_MAX_WIDTH,
): Promise<{ dataBase64: string; width: number; height: number; scaleFactor: number }> {
  const bitmap = await bitmapFromBase64(dataBase64);
  try {
    const size = scaledSize(bitmap.width, bitmap.height, maxWidth);
    const surface = createSurface(size.width, size.height);
    surface.context.drawImage(bitmap, 0, 0, size.width, size.height);
    const jpeg = await surface.toJpeg(JPEG_QUALITY);
    const encoded = new Uint8Array(await jpeg.arrayBuffer());
    return {
      dataBase64: bytesToBase64(encoded),
      width: size.width,
      height: size.height,
      scaleFactor: size.scaleFactor,
    };
  } finally {
    bitmap.close();
  }
}

async function frameFromRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  delayMs: number,
  maxWidth: number,
): Promise<GifFrame> {
  const size = scaledSize(width, height, maxWidth);
  const surface = createSurface(size.width, size.height);
  const source = new Uint8ClampedArray(rgba.byteLength);
  source.set(rgba);
  if (typeof ImageData === 'undefined') {
    throw new Error('ImageData is unavailable');
  }
  const sourceCanvas = createSurface(width, height);
  sourceCanvas.context.putImageData(new ImageData(source, width, height), 0, 0);
  surface.context.drawImage(
    sourceCanvas.context.canvas,
    0,
    0,
    width,
    height,
    0,
    0,
    size.width,
    size.height,
  );
  const image = surface.context.getImageData(0, 0, size.width, size.height);
  return { width: size.width, height: size.height, rgba: image.data, delayMs };
}

async function frameFromEncodedImage(
  dataBase64: string,
  delayMs: number,
  maxWidth: number,
): Promise<GifFrame> {
  const bitmap = await bitmapFromBase64(dataBase64);
  try {
    const size = scaledSize(bitmap.width, bitmap.height, maxWidth);
    const surface = createSurface(size.width, size.height);
    surface.context.drawImage(bitmap, 0, 0, size.width, size.height);
    const image = surface.context.getImageData(0, 0, size.width, size.height);
    return { width: size.width, height: size.height, rgba: image.data, delayMs };
  } finally {
    bitmap.close();
  }
}

function tabIdOf(message: Record<string, unknown>): number {
  const tabId = asNumber(message['tabId']);
  return tabId === undefined ? 0 : tabId;
}

function sessionFor(tabId: number): GifSession | undefined {
  return sessions.get(tabId);
}

const ACTION_KINDS = new Set(['click', 'hover', 'drag', 'type', 'key', 'scroll', 'navigate']);

function readGifAction(value: unknown): GifOverlayAction | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const kind = asString(value['kind']);
  const label = asString(value['label']);
  if (kind === undefined || !ACTION_KINDS.has(kind) || label === undefined) {
    return undefined;
  }
  return {
    kind,
    x: asNumber(value['x']) ?? 0,
    y: asNumber(value['y']) ?? 0,
    label: Array.from(label).slice(0, 40).join(''),
  };
}

function readGifActions(value: unknown): GifOverlayAction[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const actions: GifOverlayAction[] = [];
  for (const entry of value) {
    const action = readGifAction(entry);
    if (action !== undefined) {
      actions.push(action);
    }
  }
  return actions;
}

function readQuality(value: unknown): number | 'low' | 'medium' | 'high' | undefined {
  if (value === 'low' || value === 'medium' || value === 'high') {
    return value;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 30) {
    return value;
  }
  if (typeof value === 'string' && /^(?:[1-9]|[12]\d|30)$/.test(value.trim())) {
    return Number(value.trim());
  }
  return undefined;
}

function blankSession(): GifSession {
  return {
    recording: false,
    frames: [],
    actions: [],
    showClicks: true,
    showLabels: true,
    quality: 'medium',
    maxWidth: DEFAULT_MAX_WIDTH,
  };
}

function applySessionOptions(session: GifSession, message: Record<string, unknown>): void {
  const showClicks = asBoolean(message['showClicks']);
  if (showClicks !== undefined) {
    session.showClicks = showClicks;
  }
  const showLabels = asBoolean(message['showLabels']);
  if (showLabels !== undefined) {
    session.showLabels = showLabels;
  }
  const quality = readQuality(message['quality']);
  if (quality !== undefined) {
    session.quality = quality;
  }
  const maxWidth = asNumber(message['maxWidth']);
  if (maxWidth !== undefined && maxWidth > 0) {
    session.maxWidth = Math.min(4096, Math.round(maxWidth));
  }
  const fps = asNumber(message['fps']);
  if (fps !== undefined && fps > 0) {
    session.fps = fps;
  }
  const delayMs = asNumber(message['delayMs']);
  if (delayMs !== undefined && delayMs > 0) {
    session.delayMs = delayMs;
  }
}

async function readFrame(message: Record<string, unknown>, maxWidth: number): Promise<GifFrame> {
  const delayMs = asNumber(message['delayMs']) ?? DEFAULT_FRAME_DELAY_MS;
  const rgbaBase64 = asString(message['rgbaBase64']);
  const width = asNumber(message['width']);
  const height = asNumber(message['height']);
  let frame: GifFrame;
  if (rgbaBase64 !== undefined && width !== undefined && height !== undefined) {
    frame = await frameFromRgba(base64ToBytes(rgbaBase64), width, height, delayMs, maxWidth);
  } else {
    const dataBase64 = asString(message['dataBase64']);
    if (dataBase64 === undefined) {
      throw new Error('frame requires rgbaBase64 with width and height, or dataBase64');
    }
    frame = await frameFromEncodedImage(dataBase64, delayMs, maxWidth);
  }
  const cssWidth = asNumber(message['cssWidth']);
  const cssHeight = asNumber(message['cssHeight']);
  if (cssWidth !== undefined && cssWidth > 0) {
    frame.cssWidth = cssWidth;
  }
  if (cssHeight !== undefined && cssHeight > 0) {
    frame.cssHeight = cssHeight;
  }
  const action = readGifAction(message['gifAction']);
  if (action !== undefined) {
    frame.action = action;
  }
  return frame;
}

async function rescaleFrame(frame: GifFrame, maxWidth: number): Promise<GifFrame> {
  const size = gifScaledSize(frame.width, frame.height, maxWidth);
  if (size.width === frame.width && size.height === frame.height) {
    return frame;
  }
  if (typeof ImageData === 'undefined') {
    return frame;
  }
  const source = createSurface(frame.width, frame.height);
  const pixels = new Uint8ClampedArray(frame.rgba.subarray(0, frame.width * frame.height * 4));
  source.context.putImageData(new ImageData(pixels, frame.width, frame.height), 0, 0);
  const surface = createSurface(size.width, size.height);
  surface.context.drawImage(
    source.context.canvas,
    0,
    0,
    frame.width,
    frame.height,
    0,
    0,
    size.width,
    size.height,
  );
  const image = surface.context.getImageData(0, 0, size.width, size.height);
  return { ...frame, width: size.width, height: size.height, rgba: image.data };
}

async function paintFrame(
  frame: GifFrame,
  options: { showClicks: boolean; showLabels: boolean },
): Promise<GifFrame> {
  if (frame.action === undefined || (!options.showClicks && !options.showLabels)) {
    return frame;
  }
  if (typeof ImageData === 'undefined') {
    return frame;
  }
  const surface = createSurface(frame.width, frame.height);
  const pixels = new Uint8ClampedArray(frame.rgba.subarray(0, frame.width * frame.height * 4));
  surface.context.putImageData(new ImageData(pixels, frame.width, frame.height), 0, 0);
  drawGifOverlays(surface.context, frame.width, frame.height, frame.action, {
    showClicks: options.showClicks,
    showLabels: options.showLabels,
    scale: gifActionScale(frame),
  });
  const image = surface.context.getImageData(0, 0, frame.width, frame.height);
  return { ...frame, rgba: image.data };
}

function hasFramePayload(message: Record<string, unknown>): boolean {
  return asString(message['rgbaBase64']) !== undefined || asString(message['dataBase64']) !== undefined;
}

function rememberAction(session: GifSession, message: Record<string, unknown>): void {
  const action = readGifAction(message['gifAction']);
  if (action !== undefined) {
    session.actions.push(action);
  }
}

async function handleGif(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const action = asString(message['action']);
  const tabId = tabIdOf(message);

  if (action === 'start') {
    const session = blankSession();
    session.recording = true;
    applySessionOptions(session, message);
    if (hasFramePayload(message)) {
      session.frames.push(await readFrame(message, session.maxWidth));
    }
    rememberAction(session, message);
    sessions.set(tabId, session);
    return { ok: true, recording: true, tabId, frames: session.frames.length };
  }

  if (action === 'addFrame') {
    const session = sessionFor(tabId);
    if (session === undefined || !session.recording) {
      return { ok: false, error: 'gif recording has not been started' };
    }
    if (hasFramePayload(message)) {
      session.frames.push(await readFrame(message, session.maxWidth));
    }
    rememberAction(session, message);
    if (!hasFramePayload(message) && readGifAction(message['gifAction']) === undefined) {
      return { ok: false, error: 'frame requires rgbaBase64 with width and height, or dataBase64' };
    }
    return { ok: true, recording: true, tabId, frames: session.frames.length };
  }

  if (action === 'stop') {
    const session = sessionFor(tabId) ?? blankSession();
    applySessionOptions(session, message);
    if (hasFramePayload(message)) {
      session.frames.push(await readFrame(message, session.maxWidth));
    }
    rememberAction(session, message);
    session.recording = false;
    sessions.set(tabId, session);
    return { ok: true, recording: false, tabId, frames: session.frames.length };
  }

  if (action === 'export') {
    const session = sessionFor(tabId) ?? blankSession();
    applySessionOptions(session, message);
    const incoming = readGifActions(message['actions']);
    const actions = incoming.length > 0 ? incoming : session.actions;
    if (session.frames.length === 0) {
      return { ok: false, error: 'no frames to export — start recording and add frames first' };
    }
    const delayMs = resolveGifFrameDelayMs({
      fps: session.fps,
      delayMs: session.delayMs,
      fallback: DEFAULT_FRAME_DELAY_MS,
    });
    let frames = assignGifActions(session.frames, actions);
    const painted: GifFrame[] = [];
    for (const frame of frames) {
      const scaled = await rescaleFrame(frame, session.maxWidth);
      const withOverlay = await paintFrame(scaled, {
        showClicks: session.showClicks,
        showLabels: session.showLabels,
      });
      painted.push({ ...withOverlay, delayMs });
    }
    frames = painted;
    const bytes = encodeGif(frames, { quality: session.quality });
    const dataBase64 = bytesToBase64(bytes);
    session.recording = false;
    sessions.set(tabId, session);
    return {
      ok: true,
      recording: false,
      tabId,
      frames: frames.length,
      byteLength: bytes.byteLength,
      dataBase64,
      dataUrl: `data:image/gif;base64,${dataBase64}`,
    };
  }

  return { ok: false, error: 'gif_record action must be start, addFrame, stop or export' };
}

async function handleResize(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const dataBase64 = asString(message['dataBase64']);
  if (dataBase64 === undefined || dataBase64 === '') {
    return { ok: false, error: 'dataBase64 is required' };
  }
  const maxWidth = asNumber(message['maxWidth']) ?? DEFAULT_MAX_WIDTH;
  const resized = await resizeImage(dataBase64, maxWidth);
  return { ok: true, ...resized };
}

/** Handle one offscreen request. Exported for tests that stub a canvas. */
export async function handleOffscreenMessage(
  message: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const type = asString(message['type']);
  if (type === 'image_resize') {
    return handleResize(message);
  }
  if (type === 'gif_record') {
    return handleGif(message);
  }
  return { ok: false, error: `unknown offscreen message: ${String(type)}` };
}

function isOffscreenRequest(message: unknown): message is Record<string, unknown> {
  return isRecord(message) && message['target'] === 'offscreen';
}

/** Attach the runtime listener when this page is a real extension document. */
export function registerOffscreen(): void {
  if (listenerAttached) {
    return;
  }
  const runtime = typeof chrome === 'undefined' ? undefined : chrome.runtime;
  if (runtime?.onMessage?.addListener === undefined) {
    return;
  }
  listenerAttached = true;
  runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!isOffscreenRequest(message)) {
      return false;
    }
    void handleOffscreenMessage(message).then(
      (response) => {
        sendResponse(response);
        return undefined;
      },
      (cause: unknown) => {
        sendResponse({ ok: false, error: errorMessage(cause) });
        return undefined;
      },
    );
    return true;
  });
}

registerOffscreen();
