import { Data } from "effect";

export const MAX_KEY_BYTES = 1024;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export class InvalidKey extends Data.TaggedError("InvalidKey")<{
  readonly message: string;
}> {}

export class KeyTooLong extends Data.TaggedError("KeyTooLong")<{
  readonly length: number;
  readonly maximum: number;
}> {}

export class EncodedId {
  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    if (bytes.length !== 16) {
      throw new InvalidKey({ message: `An id must contain 16 bytes, received ${bytes.length}` });
    }
    this.bytes = bytes.slice();
  }
}

export type KeyComponent = null | boolean | number | string | Uint8Array | EncodedId;

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
};

const escaped = (bytes: Uint8Array): Uint8Array => {
  const output: Array<number> = [];
  for (const byte of bytes) {
    if (byte === 0) output.push(0, 0xff);
    else output.push(byte);
  }
  output.push(0);
  return Uint8Array.from(output);
};

export const encodeComponent = (value: KeyComponent): Uint8Array => {
  if (value === null) return Uint8Array.of(0);
  if (value === false) return Uint8Array.of(0x10);
  if (value === true) return Uint8Array.of(0x11);

  if (typeof value === "number") {
    if (Number.isNaN(value)) throw new InvalidKey({ message: "NaN cannot be indexed" });
    const normalized = Object.is(value, -0) ? 0 : value;
    const bytes = new Uint8Array(9);
    bytes[0] = 0x20;
    new DataView(bytes.buffer).setFloat64(1, normalized, false);
    if ((bytes[1] ?? 0) & 0x80) {
      for (let index = 1; index < bytes.length; index++) bytes[index] = ~(bytes[index] ?? 0);
    } else {
      bytes[1] = (bytes[1] ?? 0) | 0x80;
    }
    return bytes;
  }

  if (typeof value === "string") {
    return concat([Uint8Array.of(0x30), escaped(textEncoder.encode(value))]);
  }

  if (value instanceof EncodedId) {
    return concat([Uint8Array.of(0x50), value.bytes]);
  }

  return concat([Uint8Array.of(0x40), escaped(value)]);
};

export const encodeKey = (components: ReadonlyArray<KeyComponent>): Uint8Array => {
  const bytes = concat(components.map(encodeComponent));
  if (bytes.length > MAX_KEY_BYTES) {
    throw new KeyTooLong({ length: bytes.length, maximum: MAX_KEY_BYTES });
  }
  return bytes;
};

const readEscaped = (
  bytes: Uint8Array,
  start: number,
): readonly [value: Uint8Array, next: number] => {
  const output: Array<number> = [];
  let position = start;
  while (position < bytes.length) {
    const byte = bytes[position++];
    if (byte !== 0) {
      output.push(byte ?? 0);
      continue;
    }
    if (bytes[position] === 0xff) {
      output.push(0);
      position++;
      continue;
    }
    return [Uint8Array.from(output), position];
  }
  throw new InvalidKey({ message: "Unterminated variable-width key component" });
};

export const decodeKey = (bytes: Uint8Array): ReadonlyArray<KeyComponent> => {
  const output: Array<KeyComponent> = [];
  let position = 0;
  while (position < bytes.length) {
    const tag = bytes[position++];
    if (tag === 0) {
      output.push(null);
    } else if (tag === 0x10) {
      output.push(false);
    } else if (tag === 0x11) {
      output.push(true);
    } else if (tag === 0x20) {
      if (position + 8 > bytes.length) throw new InvalidKey({ message: "Truncated number" });
      const encoded = bytes.slice(position, position + 8);
      position += 8;
      if ((encoded[0] ?? 0) & 0x80) {
        encoded[0] = (encoded[0] ?? 0) & 0x7f;
      } else {
        for (let index = 0; index < encoded.length; index++) {
          encoded[index] = ~(encoded[index] ?? 0);
        }
      }
      output.push(new DataView(encoded.buffer).getFloat64(0, false));
    } else if (tag === 0x30 || tag === 0x40) {
      const [value, next] = readEscaped(bytes, position);
      position = next;
      output.push(tag === 0x30 ? textDecoder.decode(value) : value);
    } else if (tag === 0x50) {
      if (position + 16 > bytes.length) throw new InvalidKey({ message: "Truncated id" });
      output.push(new EncodedId(bytes.slice(position, position + 16)));
      position += 16;
    } else {
      throw new InvalidKey({ message: `Unknown key tag 0x${tag?.toString(16)}` });
    }
  }
  return output;
};

export const successor = (bytes: Uint8Array): Uint8Array => {
  const output = bytes.slice();
  for (let index = output.length - 1; index >= 0; index--) {
    const byte = output[index] ?? 0;
    if (byte < 0xff) {
      output[index] = byte + 1;
      return output.slice(0, index + 1);
    }
  }
  throw new InvalidKey({ message: "An all-0xff byte string has no finite successor" });
};

export const compareKeys = (left: Uint8Array, right: Uint8Array): number => {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
};

export const bytesToHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
