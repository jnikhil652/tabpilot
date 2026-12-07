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

import { encodeGif, type GifFrame } from './gif-encoder';

const DEFAULT_MAX_WIDTH = 1280;
const JPEG_QUALITY = 0.7;
const DEFAULT_FRAME_DELAY_MS = 100;

interface GifSession {
  recording: boolean;
  frames: GifFrame[];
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
): Promise<GifFrame> {
  const size = scaledSize(width, height, DEFAULT_MAX_WIDTH);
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

async function frameFromEncodedImage(dataBase64: string, delayMs: number): Promise<GifFrame> {
  const bitmap = await bitmapFromBase64(dataBase64);
  try {
    const size = scaledSize(bitmap.width, bitmap.height, DEFAULT_MAX_WIDTH);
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

async function readFrame(message: Record<string, unknown>): Promise<GifFrame> {
  const delayMs = asNumber(message['delayMs']) ?? DEFAULT_FRAME_DELAY_MS;
  const rgbaBase64 = asString(message['rgbaBase64']);
  const width = asNumber(message['width']);
  const height = asNumber(message['height']);
  if (rgbaBase64 !== undefined && width !== undefined && height !== undefined) {
    return frameFromRgba(base64ToBytes(rgbaBase64), width, height, delayMs);
  }
  const dataBase64 = asString(message['dataBase64']);
  if (dataBase64 !== undefined) {
    return frameFromEncodedImage(dataBase64, delayMs);
  }
  throw new Error('frame requires rgbaBase64 with width and height, or dataBase64');
}

function hasFramePayload(message: Record<string, unknown>): boolean {
  return asString(message['rgbaBase64']) !== undefined || asString(message['dataBase64']) !== undefined;
}

async function handleGif(message: Record<string, unknown>): Promise<Record<string, unknown>> {
  const action = asString(message['action']);
  const tabId = tabIdOf(message);

  if (action === 'start') {
    const session: GifSession = { recording: true, frames: [] };
    if (hasFramePayload(message)) {
      session.frames.push(await readFrame(message));
    }
    sessions.set(tabId, session);
    return { ok: true, recording: true, tabId, frames: session.frames.length };
  }

  if (action === 'addFrame') {
    const session = sessionFor(tabId);
    if (session === undefined || !session.recording) {
      return { ok: false, error: 'gif recording has not been started' };
    }
    session.frames.push(await readFrame(message));
    return { ok: true, recording: true, tabId, frames: session.frames.length };
  }

  if (action === 'stop') {
    const session = sessionFor(tabId) ?? { recording: false, frames: [] };
    if (hasFramePayload(message)) {
      session.frames.push(await readFrame(message));
    }
    session.recording = false;
    sessions.set(tabId, session);
    return { ok: true, recording: false, tabId, frames: session.frames.length };
  }

  if (action === 'export') {
    const session = sessionFor(tabId);
    const frames = session?.frames ?? [];
    if (frames.length === 0) {
      return { ok: false, error: 'no frames to export — start recording and add frames first' };
    }
    const bytes = encodeGif(frames);
    const dataBase64 = bytesToBase64(bytes);
    if (session !== undefined) {
      session.recording = false;
    }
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
