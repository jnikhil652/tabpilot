import { describe, expect, it } from 'vitest';

import { encodeGif, type GifFrame } from '../src/offscreen/gif-encoder';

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

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let text = '';
  for (let index = 0; index < length; index += 1) {
    text += String.fromCharCode(bytes[offset + index] ?? 0);
  }
  return text;
}

function includesAscii(bytes: Uint8Array, needle: string): boolean {
  const encoded = new TextEncoder().encode(needle);
  for (let index = 0; index <= bytes.length - encoded.length; index += 1) {
    let matched = true;
    for (let cursor = 0; cursor < encoded.length; cursor += 1) {
      if (bytes[index + cursor] !== encoded[cursor]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return true;
    }
  }
  return false;
}

function expectGif(bytes: Uint8Array): void {
  expect(bytes.length).toBeGreaterThan(32);
  expect(asciiAt(bytes, 0, 6)).toBe('GIF89a');
  expect(includesAscii(bytes, 'NETSCAPE2.0')).toBe(true);
  expect(bytes[bytes.length - 1]).toBe(0x3b);
  expect(bytes.includes(0x21)).toBe(true);
  expect(bytes.includes(0x2c)).toBe(true);
}

describe('encodeGif', () => {
  it('writes a multi-frame GIF89a for 2x2 and 8x8 frames', () => {
    const tiny = encodeGif([
      solidFrame(2, 2, [220, 40, 40, 255], 100),
      solidFrame(2, 2, [40, 80, 220, 255], 200),
    ]);
    const larger = encodeGif([
      solidFrame(8, 8, [20, 180, 90, 255], 80),
      solidFrame(8, 8, [240, 200, 40, 255], 80),
      solidFrame(8, 8, [20, 40, 80, 255], 120),
    ]);

    expectGif(tiny);
    expectGif(larger);
    expect(larger.length).toBeGreaterThan(tiny.length);
    expect(larger.byteLength).toBeGreaterThan(0);
    expect(tiny.byteLength).toBeGreaterThan(0);
  });
});
