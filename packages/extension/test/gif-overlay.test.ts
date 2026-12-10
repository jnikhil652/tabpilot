import { describe, expect, it } from 'vitest';

import {
  GIF_LABEL_MAX_CHARS,
  GifActionLog,
  gifActionLabel,
  gifExportFilename,
  readGifRecordOptions,
} from '../src/background/gif-log';
import {
  assignGifActions,
  drawGifOverlays,
  encodeGif,
  gifScaledSize,
  mapGifQuality,
  resolveGifFrameDelayMs,
  type GifDrawContext,
  type GifFrame,
  type GifOverlayAction,
} from '../src/offscreen/gif-encoder';

const SECRET = 'correct-horse-battery-staple';

function solidFrame(width: number, height: number, rgba: [number, number, number, number], delayMs: number): GifFrame {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    const offset = index * 4;
    pixels[offset] = rgba[0];
    pixels[offset + 1] = rgba[1];
    pixels[offset + 2] = rgba[2];
    pixels[offset + 3] = rgba[3];
  }
  return { width, height, rgba: pixels, delayMs };
}

function gradientFrame(width: number, height: number): GifFrame {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 4;
      pixels[offset] = Math.round((x / Math.max(1, width - 1)) * 255);
      pixels[offset + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
      pixels[offset + 2] = 80;
      pixels[offset + 3] = 255;
    }
  }
  return { width, height, rgba: pixels, delayMs: 100 };
}

interface DrawCall {
  method: string;
  args: unknown[];
}

function mockContext(): { ctx: GifDrawContext; calls: DrawCall[] } {
  const calls: DrawCall[] = [];
  const spy =
    (method: string) =>
    (...args: unknown[]): void => {
      calls.push({ method, args });
    };
  const ctx: GifDrawContext = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    globalAlpha: 1,
    textBaseline: 'alphabetic',
    textAlign: 'start',
    beginPath: spy('beginPath'),
    arc: spy('arc'),
    fill: spy('fill'),
    stroke: spy('stroke'),
    fillRect: spy('fillRect'),
    fillText: spy('fillText'),
    measureText(text: string) {
      calls.push({ method: 'measureText', args: [text] });
      return { width: text.length * 7 };
    },
  };
  return { ctx, calls };
}

describe('gif action log', () => {
  it('labels clicks and typing, and never stores a password', () => {
    expect(gifActionLabel({ kind: 'click', name: 'Sign in' })).toBe('click "Sign in"');
    expect(gifActionLabel({ kind: 'type', text: 'hello' })).toBe('type "hello"');

    const log = new GifActionLog();
    log.begin(7);
    const hidden = log.record(
      7,
      { kind: 'type', text: SECRET, password: true, x: 12, y: 40 },
      1_700_000_000_000,
    );
    const click = log.record(7, { kind: 'click', name: 'Sign in', x: 80, y: 24 }, 1_700_000_000_100);

    expect(hidden).toEqual({
      kind: 'type',
      t: 1_700_000_000_000,
      x: 12,
      y: 40,
      label: 'type "(password)"',
    });
    expect(click?.label).toBe('click "Sign in"');
    const serialized = JSON.stringify(log.list(7));
    expect(serialized).not.toContain(SECRET);
    expect(log.list(7).map((entry) => entry.label)).toEqual(['type "(password)"', 'click "Sign in"']);
    expect(log.record(99, { kind: 'key', key: 'Enter' }, 1)).toBeUndefined();
  });

  it('truncates captions to 40 characters', () => {
    const label = gifActionLabel({ kind: 'type', text: 'x'.repeat(80) });
    expect(Array.from(label).length).toBe(GIF_LABEL_MAX_CHARS);
    expect(label.endsWith('…')).toBe(true);
    expect(label).not.toContain('x'.repeat(40));
  });

  it('reads option defaults and builds a safe download name', () => {
    const parsed = readGifRecordOptions({ action: 'export' });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.options.showClicks).toBe(true);
    expect(parsed.options.showLabels).toBe(true);
    expect(parsed.options.quality).toBe('medium');
    expect(parsed.options.maxWidth).toBe(1280);
    expect(gifExportFilename(undefined, 12)).toBe('tabpilot/recording-12.gif');
    expect(gifExportFilename('../secret.gif', 12)).toBe('tabpilot/secret.gif');
    expect(gifExportFilename('my take', 12)).toBe('tabpilot/my-take.gif');
  });
});

describe('gif quality and overlays', () => {
  it('maps named and numeric quality onto palette size and dither', () => {
    expect(mapGifQuality(undefined)).toEqual({
      quality: 10,
      sampleStep: 10,
      paletteSize: 256,
      dither: true,
    });
    expect(mapGifQuality('medium')).toEqual(mapGifQuality(undefined));
    expect(mapGifQuality('high')).toEqual({
      quality: 1,
      sampleStep: 1,
      paletteSize: 256,
      dither: true,
    });
    expect(mapGifQuality('low')).toEqual({
      quality: 30,
      sampleStep: 30,
      paletteSize: 32,
      dither: false,
    });
    expect(mapGifQuality(15)).toEqual({
      quality: 15,
      sampleStep: 15,
      paletteSize: 64,
      dither: false,
    });
    expect(mapGifQuality(1).dither).toBe(true);
    expect(mapGifQuality(30).paletteSize).toBe(32);
  });

  it('prefers delayMs over fps and downscales wide frames', () => {
    expect(resolveGifFrameDelayMs({})).toBe(100);
    expect(resolveGifFrameDelayMs({ fps: 10 })).toBe(100);
    expect(resolveGifFrameDelayMs({ fps: 5, delayMs: 40 })).toBe(40);
    expect(gifScaledSize(2000, 1000, 1000)).toEqual({ width: 1000, height: 500 });
    expect(gifScaledSize(800, 600, 1280)).toEqual({ width: 800, height: 600 });
  });

  it('draws a ripple at scaled click coordinates and a caption, and skips them when disabled', () => {
    const action: GifOverlayAction = { kind: 'click', x: 10, y: 20, label: 'click "Sign in"' };
    const shown = mockContext();
    drawGifOverlays(shown.ctx, 120, 80, action, { showClicks: true, showLabels: true, scale: 2 });

    const arcs = shown.calls.filter((call) => call.method === 'arc');
    expect(arcs.length).toBeGreaterThanOrEqual(3);
    expect(arcs[0]?.args[0]).toBe(20);
    expect(arcs[0]?.args[1]).toBe(40);
    expect(shown.calls.some((call) => call.method === 'fillText' && call.args[0] === 'click "Sign in"')).toBe(
      true,
    );
    expect(shown.calls.some((call) => call.method === 'fillRect')).toBe(true);

    const hidden = mockContext();
    drawGifOverlays(hidden.ctx, 120, 80, action, { showClicks: false, showLabels: false, scale: 2 });
    expect(hidden.calls.some((call) => call.method === 'arc' || call.method === 'fillText')).toBe(false);

    const hover = mockContext();
    drawGifOverlays(
      hover.ctx,
      120,
      80,
      { kind: 'hover', x: 4, y: 4, label: 'hover "Menu"' },
      { showClicks: true, showLabels: true, scale: 1 },
    );
    expect(hover.calls.some((call) => call.method === 'arc')).toBe(false);
    expect(hover.calls.some((call) => call.method === 'fillText' && call.args[0] === 'hover "Menu"')).toBe(true);
  });

  it('attaches actions to the before/after frame list and encodes with the chosen quality', () => {
    const frames = [solidFrame(4, 4, [10, 10, 10, 255], 100), solidFrame(4, 4, [200, 20, 20, 255], 100)];
    const actions = [{ kind: 'click', x: 1, y: 1, label: 'click "Go"' }];
    const assigned = assignGifActions(frames, actions);
    expect(assigned[0]?.action).toBeUndefined();
    expect(assigned[1]?.action?.label).toBe('click "Go"');

    const gradient = [gradientFrame(8, 8)];
    const fine = encodeGif(gradient, { quality: 'high' });
    const coarse = encodeGif(gradient, { quality: 'low' });
    expect(fine[0]).toBe('G'.charCodeAt(0));
    expect(String.fromCharCode(...fine.subarray(0, 6))).toBe('GIF89a');
    expect(String.fromCharCode(...coarse.subarray(0, 6))).toBe('GIF89a');
    expect(coarse).not.toEqual(fine);
  });
});
