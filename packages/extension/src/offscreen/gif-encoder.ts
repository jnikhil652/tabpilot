/**
 * GIF89a encoder: 256-colour median-cut palette and LZW.
 * Pure TypeScript, no DOM and no network, so Vitest can import it in Node.
 */

export interface GifFrame {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  delayMs: number;
}

const PALETTE_SIZE = 256;
const HISTOGRAM_BITS = 5;
const HISTOGRAM_SIZE = 1 << (HISTOGRAM_BITS * 3);
const LZW_MAX_BITS = 12;
const LZW_MAX_CODE = (1 << LZW_MAX_BITS) - 1;

interface Bucket {
  r: number;
  g: number;
  b: number;
  count: number;
}

interface Palette {
  /** 256 × RGB. Unused slots repeat the first colour. */
  rgb: Uint8Array;
  /** How many leading entries are real quantised colours. */
  used: number;
  /** 15-bit colour → palette index. */
  cache: Uint8Array;
}

class ByteWriter {
  #bytes = new Uint8Array(1024);
  #length = 0;

  u8(value: number): void {
    if (this.#length >= this.#bytes.length) {
      const next = new Uint8Array(this.#bytes.length * 2);
      next.set(this.#bytes);
      this.#bytes = next;
    }
    this.#bytes[this.#length] = value & 0xff;
    this.#length += 1;
  }

  u16(value: number): void {
    this.u8(value);
    this.u8(value >> 8);
  }

  ascii(value: string): void {
    for (let index = 0; index < value.length; index += 1) {
      this.u8(value.charCodeAt(index));
    }
  }

  bytes(value: Uint8Array): void {
    for (let index = 0; index < value.length; index += 1) {
      this.u8(value[index] ?? 0);
    }
  }

  toUint8Array(): Uint8Array {
    return this.#bytes.slice(0, this.#length);
  }
}

function clampByte(value: number): number {
  if (value <= 0) {
    return 0;
  }
  if (value >= 255) {
    return 255;
  }
  return Math.round(value);
}

function histogramKey(red: number, green: number, blue: number): number {
  return ((red >> 3) << 10) | ((green >> 3) << 5) | (blue >> 3);
}

function channelRange(colors: readonly Bucket[], channel: 'r' | 'g' | 'b'): number {
  let min = 255;
  let max = 0;
  for (const color of colors) {
    const value = color[channel];
    if (value < min) {
      min = value;
    }
    if (value > max) {
      max = value;
    }
  }
  return max - min;
}

function splitBox(colors: Bucket[]): [Bucket[], Bucket[]] {
  const red = channelRange(colors, 'r');
  const green = channelRange(colors, 'g');
  const blue = channelRange(colors, 'b');
  const channel: 'r' | 'g' | 'b' =
    red >= green && red >= blue ? 'r' : green >= blue ? 'g' : 'b';
  colors.sort((left, right) => left[channel] - right[channel]);

  let total = 0;
  for (const color of colors) {
    total += color.count;
  }
  let acc = 0;
  let mid = colors.length - 1;
  for (let index = 0; index < colors.length - 1; index += 1) {
    acc += colors[index]?.count ?? 0;
    if (acc >= total / 2) {
      mid = index + 1;
      break;
    }
  }
  if (mid < 1) {
    mid = 1;
  }
  if (mid > colors.length - 1) {
    mid = colors.length - 1;
  }
  return [colors.slice(0, mid), colors.slice(mid)];
}

function medianCut(colors: Bucket[], maxBoxes: number): Bucket[][] {
  const boxes: Bucket[][] = [colors];
  while (boxes.length < maxBoxes) {
    let splitAt = -1;
    let widest = 0;
    for (let index = 0; index < boxes.length; index += 1) {
      const box = boxes[index];
      if (box === undefined || box.length < 2) {
        continue;
      }
      const range = Math.max(
        channelRange(box, 'r'),
        channelRange(box, 'g'),
        channelRange(box, 'b'),
      );
      if (range > widest) {
        widest = range;
        splitAt = index;
      }
    }
    const target = splitAt >= 0 ? boxes[splitAt] : undefined;
    if (target === undefined || widest === 0) {
      break;
    }
    const [left, right] = splitBox(target);
    boxes.splice(splitAt, 1, left, right);
  }
  return boxes;
}

function averageBox(box: readonly Bucket[]): { r: number; g: number; b: number } {
  let red = 0;
  let green = 0;
  let blue = 0;
  let count = 0;
  for (const color of box) {
    red += color.r * color.count;
    green += color.g * color.count;
    blue += color.b * color.count;
    count += color.count;
  }
  if (count === 0) {
    return { r: 0, g: 0, b: 0 };
  }
  return {
    r: clampByte(red / count),
    g: clampByte(green / count),
    b: clampByte(blue / count),
  };
}

function buildPalette(rgba: Uint8ClampedArray, pixelCount: number): Palette {
  const counts = new Uint32Array(HISTOGRAM_SIZE);
  const sumR = new Float64Array(HISTOGRAM_SIZE);
  const sumG = new Float64Array(HISTOGRAM_SIZE);
  const sumB = new Float64Array(HISTOGRAM_SIZE);

  for (let index = 0; index < pixelCount; index += 1) {
    const offset = index * 4;
    const red = rgba[offset] ?? 0;
    const green = rgba[offset + 1] ?? 0;
    const blue = rgba[offset + 2] ?? 0;
    const key = histogramKey(red, green, blue);
    counts[key] = (counts[key] ?? 0) + 1;
    sumR[key] = (sumR[key] ?? 0) + red;
    sumG[key] = (sumG[key] ?? 0) + green;
    sumB[key] = (sumB[key] ?? 0) + blue;
  }

  const buckets: Bucket[] = [];
  for (let key = 0; key < HISTOGRAM_SIZE; key += 1) {
    const count = counts[key] ?? 0;
    if (count === 0) {
      continue;
    }
    buckets.push({
      r: (sumR[key] ?? 0) / count,
      g: (sumG[key] ?? 0) / count,
      b: (sumB[key] ?? 0) / count,
      count,
    });
  }

  const boxes = buckets.length <= PALETTE_SIZE ? buckets.map((bucket) => [bucket]) : medianCut(buckets, PALETTE_SIZE);
  const colors: Array<{ r: number; g: number; b: number }> = [];
  for (const box of boxes) {
    if (box.length === 0) {
      continue;
    }
    colors.push(averageBox(box));
    if (colors.length === PALETTE_SIZE) {
      break;
    }
  }
  if (colors.length === 0) {
    colors.push({ r: 0, g: 0, b: 0 });
  }

  const used = colors.length;
  const first = colors[0] ?? { r: 0, g: 0, b: 0 };
  while (colors.length < PALETTE_SIZE) {
    colors.push(first);
  }

  const rgb = new Uint8Array(PALETTE_SIZE * 3);
  for (let index = 0; index < PALETTE_SIZE; index += 1) {
    const color = colors[index] ?? first;
    rgb[index * 3] = color.r;
    rgb[index * 3 + 1] = color.g;
    rgb[index * 3 + 2] = color.b;
  }

  const cache = new Uint8Array(HISTOGRAM_SIZE);
  for (let key = 0; key < HISTOGRAM_SIZE; key += 1) {
    const red = ((key >> 10) & 31) << 3;
    const green = ((key >> 5) & 31) << 3;
    const blue = (key & 31) << 3;
    let best = 0;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let index = 0; index < used; index += 1) {
      const color = colors[index] ?? first;
      const dr = red - color.r;
      const dg = green - color.g;
      const db = blue - color.b;
      const distance = dr * dr + dg * dg + db * db;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = index;
      }
    }
    cache[key] = best;
  }

  return { rgb, used, cache };
}

function indexPixels(rgba: Uint8ClampedArray, pixelCount: number, palette: Palette): Uint8Array {
  const indices = new Uint8Array(pixelCount);
  for (let index = 0; index < pixelCount; index += 1) {
    const offset = index * 4;
    const key = histogramKey(rgba[offset] ?? 0, rgba[offset + 1] ?? 0, rgba[offset + 2] ?? 0);
    indices[index] = palette.cache[key] ?? 0;
  }
  return indices;
}

/**
 * GIF LZW. Variable code size starts at `minCodeSize + 1` and grows to 12 bits.
 * A clear code resets the table, matching the GIF89a decompressor.
 */
function lzwEncode(indices: Uint8Array, minCodeSize: number): Uint8Array {
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  const dict = new Map<string, number>();
  let output = new Uint8Array(Math.max(64, indices.length));
  let outLength = 0;
  let bitBuffer = 0;
  let bitCount = 0;

  const pushByte = (value: number): void => {
    if (outLength >= output.length) {
      const next = new Uint8Array(output.length * 2);
      next.set(output);
      output = next;
    }
    output[outLength] = value & 0xff;
    outLength += 1;
  };

  const writeBits = (code: number, size: number): void => {
    bitBuffer |= code << bitCount;
    bitCount += size;
    while (bitCount >= 8) {
      pushByte(bitBuffer);
      bitBuffer >>= 8;
      bitCount -= 8;
    }
  };

  const outputCode = (code: number): void => {
    const size = codeSize;
    writeBits(code, size);
    if (nextCode > (1 << codeSize) - 1 && codeSize < LZW_MAX_BITS) {
      codeSize += 1;
    }
  };

  const resetTable = (): void => {
    dict.clear();
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
  };

  outputCode(clearCode);

  if (indices.length === 0) {
    outputCode(eoiCode);
    if (bitCount > 0) {
      pushByte(bitBuffer);
    }
    return output.slice(0, outLength);
  }

  let prefix = indices[0] ?? 0;
  for (let index = 1; index < indices.length; index += 1) {
    const byte = indices[index] ?? 0;
    const key = `${prefix},${byte}`;
    const found = dict.get(key);
    if (found !== undefined) {
      prefix = found;
      continue;
    }
    outputCode(prefix);
    if (nextCode <= LZW_MAX_CODE) {
      dict.set(key, nextCode);
      nextCode += 1;
    } else {
      outputCode(clearCode);
      resetTable();
    }
    prefix = byte;
  }

  outputCode(prefix);
  outputCode(eoiCode);
  if (bitCount > 0) {
    pushByte(bitBuffer);
  }
  return output.slice(0, outLength);
}

function writeSubBlocks(writer: ByteWriter, minCodeSize: number, compressed: Uint8Array): void {
  writer.u8(minCodeSize);
  let offset = 0;
  while (offset < compressed.length) {
    const size = Math.min(255, compressed.length - offset);
    writer.u8(size);
    writer.bytes(compressed.subarray(offset, offset + size));
    offset += size;
  }
  writer.u8(0);
}

function writeNetscapeLoop(writer: ByteWriter): void {
  writer.u8(0x21);
  writer.u8(0xff);
  writer.u8(0x0b);
  writer.ascii('NETSCAPE2.0');
  writer.u8(0x03);
  writer.u8(0x01);
  writer.u16(0);
  writer.u8(0);
}

function writeGraphicControl(writer: ByteWriter, delayMs: number): void {
  const centiseconds = Math.max(0, Math.min(65535, Math.round(delayMs / 10)));
  writer.u8(0x21);
  writer.u8(0xf9);
  writer.u8(0x04);
  // Disposal 2 (restore to background), no transparency.
  writer.u8(0x08);
  writer.u16(centiseconds);
  writer.u8(0);
  writer.u8(0);
}

function assertFrame(frame: GifFrame, index: number): void {
  if (!Number.isInteger(frame.width) || frame.width <= 0 || !Number.isInteger(frame.height) || frame.height <= 0) {
    throw new Error(`frame ${index} width and height must be positive integers`);
  }
  const expected = frame.width * frame.height * 4;
  if (frame.rgba.length < expected) {
    throw new Error(`frame ${index} rgba is shorter than width * height * 4`);
  }
}

/**
 * Encode RGBA frames as a looping GIF89a.
 * Each frame gets a 256-colour local palette. Delay is stored in centiseconds.
 */
export function encodeGif(frames: GifFrame[]): Uint8Array {
  if (frames.length === 0) {
    throw new Error('encodeGif requires at least one frame');
  }

  let screenWidth = 0;
  let screenHeight = 0;
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    if (frame === undefined) {
      throw new Error(`frame ${index} is missing`);
    }
    assertFrame(frame, index);
    if (frame.width > screenWidth) {
      screenWidth = frame.width;
    }
    if (frame.height > screenHeight) {
      screenHeight = frame.height;
    }
  }

  const writer = new ByteWriter();
  writer.ascii('GIF89a');
  writer.u16(screenWidth);
  writer.u16(screenHeight);
  // No global colour table. Colour resolution is 8 bits.
  writer.u8(0x70);
  writer.u8(0);
  writer.u8(0);
  writeNetscapeLoop(writer);

  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    if (frame === undefined) {
      continue;
    }
    const pixelCount = frame.width * frame.height;
    const palette = buildPalette(frame.rgba, pixelCount);
    const indices = indexPixels(frame.rgba, pixelCount, palette);
    // 256 colours → minimum LZW code size 8.
    const minCodeSize = 8;
    const compressed = lzwEncode(indices, minCodeSize);

    writeGraphicControl(writer, frame.delayMs);
    writer.u8(0x2c);
    writer.u16(0);
    writer.u16(0);
    writer.u16(frame.width);
    writer.u16(frame.height);
    // Local colour table, 256 entries.
    writer.u8(0x87);
    writer.bytes(palette.rgb);
    writeSubBlocks(writer, minCodeSize, compressed);
  }

  writer.u8(0x3b);
  return writer.toUint8Array();
}
