/**
 * Framing helpers for the two transports in `docs/PROTOCOL.md` §2:
 *
 * - Chrome native messaging: 4-byte little-endian uint32 length + UTF-8 JSON.
 * - Unix socket / named pipe: NDJSON, one JSON object per `\n`-terminated line.
 */

/** Chrome's hard cap for a single native message (header excluded). */
export const MAX_NATIVE_MESSAGE_BYTES = 1_048_576;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.length === 0) {
    return right;
  }
  if (right.length === 0) {
    return left;
  }
  const combined = new Uint8Array(left.length + right.length);
  combined.set(left, 0);
  combined.set(right, left.length);
  return combined;
}

function serialise(message: unknown, context: string): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(message);
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`cannot serialise ${context} as JSON: ${reason}`, { cause });
  }
  if (json === undefined) {
    throw new Error(`cannot serialise ${context}: value produced no JSON`);
  }
  return json;
}

function parseJson(text: string, context: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`invalid JSON in ${context}: ${reason}`, { cause });
  }
}

function parseFrame(bytes: Uint8Array, length: number): unknown {
  return parseJson(textDecoder.decode(bytes.subarray(4, 4 + length)), 'native message');
}

/**
 * Encode one message as a native-messaging frame. Throws before anything is
 * written when the payload would exceed Chrome's 1 MiB cap, because Chrome
 * silently drops larger frames.
 */
export function encodeNativeMessage(message: unknown): Uint8Array {
  const json = serialise(message, 'native message');
  const payload = textEncoder.encode(json);

  if (payload.length > MAX_NATIVE_MESSAGE_BYTES) {
    throw new Error(
      `native message is ${payload.length} bytes, over the ${MAX_NATIVE_MESSAGE_BYTES}-byte limit; use a handle instead`,
    );
  }

  const frame = new Uint8Array(4 + payload.length);
  new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(
    0,
    payload.length,
    true,
  );
  frame.set(payload, 4);
  return frame;
}

/**
 * Incremental decoder for native-messaging frames. Chunks may split the length
 * header, split a message, split a multi-byte UTF-8 character, or contain
 * several whole frames.
 */
export class NativeMessageDecoder {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): unknown[] {
    this.buffer = concatBytes(this.buffer, chunk);
    const messages: unknown[] = [];

    for (;;) {
      if (this.buffer.length < 4) {
        break;
      }

      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset,
        this.buffer.byteLength,
      );
      const length = view.getUint32(0, true);

      if (length === 0) {
        throw new Error('native message frame has a zero-length payload');
      }
      if (length > MAX_NATIVE_MESSAGE_BYTES) {
        throw new Error(
          `native message frame claims ${length} bytes, over the ${MAX_NATIVE_MESSAGE_BYTES}-byte limit`,
        );
      }
      if (this.buffer.length < 4 + length) {
        break;
      }

      messages.push(parseFrame(this.buffer, length));
      this.buffer = this.buffer.slice(4 + length);
    }

    return messages;
  }

  /** Bytes held for a frame that has not arrived completely yet. */
  get bufferedBytes(): number {
    return this.buffer.length;
  }
}

/** Encode one message as an NDJSON line (the trailing `\n` is included). */
export function encodeNdjson(message: unknown): string {
  return `${serialise(message, 'NDJSON message')}\n`;
}

/**
 * Incremental NDJSON decoder. Handles arbitrary chunk splits, including a
 * multi-byte UTF-8 character split across two `Uint8Array` chunks. Empty lines
 * are ignored, as the protocol requires.
 */
export class NdjsonDecoder {
  private readonly decoder = new TextDecoder();
  private buffer = '';

  push(chunk: string | Uint8Array): unknown[] {
    this.buffer +=
      typeof chunk === 'string'
        ? chunk
        : this.decoder.decode(chunk, { stream: true });

    const messages: unknown[] = [];
    let newlineIndex = this.buffer.indexOf('\n');

    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (line.trim() !== '') {
        messages.push(parseJson(line, 'NDJSON line'));
      }

      newlineIndex = this.buffer.indexOf('\n');
    }

    return messages;
  }

  /** Text of a line that has not been terminated yet. */
  get bufferedText(): string {
    return this.buffer;
  }
}
