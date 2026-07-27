/**
 * Order-preserving key encoding, per PLAN.md §3.1.
 *
 * Composite keys encode to a single byte string ordered under `memcmp`, with a
 * one-byte type tag per component. The test vectors in `KeyEncoding.test.ts`
 * are the contract: this encoding is frozen, because changing it would rebuild
 * every stored index.
 */
import { Data } from "effect";

import { must } from "#src/engine/internal";

export class KeyEncodingError extends Data.TaggedError("KeyEncodingError")<{
  readonly reason: string;
}> {}

/** A single key component. Ids are 16 raw bytes; `bytes` is arbitrary binary. */
export type KeyValue =
  | null
  | boolean
  | number
  | string
  | { readonly kind: "bytes"; readonly value: Uint8Array }
  | { readonly kind: "id"; readonly value: Uint8Array };

export const bytesValue = (value: Uint8Array): KeyValue => ({ kind: "bytes", value });

export const idValue = (value: Uint8Array): KeyValue => {
  if (value.length !== 16) {
    throw new KeyEncodingError({ reason: `id component must be 16 bytes, got ${value.length}` });
  }
  return { kind: "id", value };
};

const TAG_NULL = 0x00;
const TAG_FALSE = 0x10;
const TAG_TRUE = 0x11;
const TAG_NUMBER = 0x20;
const TAG_STRING = 0x30;
const TAG_BYTES = 0x40;
const TAG_ID = 0x50;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

const SIGN_BIT = 0x8000000000000000n;
const ALL_BITS = 0xffffffffffffffffn;

function encodeNumber(value: number): Uint8Array {
  if (Number.isNaN(value)) {
    throw new KeyEncodingError({ reason: "NaN is not encodable as a key component" });
  }

  const out = new Uint8Array(9);
  out[0] = TAG_NUMBER;

  const view = new DataView(out.buffer, 1, 8);
  // The total-order transform: `-0` is normalized to `0` first so both encode
  // identically, then negative doubles have every bit inverted and
  // non-negative ones get the high bit set.
  view.setFloat64(0, value === 0 ? 0 : value, false);
  const bits = view.getBigUint64(0, false);
  view.setBigUint64(0, (bits & SIGN_BIT) !== 0n ? bits ^ ALL_BITS : bits | SIGN_BIT, false);

  return out;
}

/** `0x00` escaped as `0x00 0xFF`, terminated by a lone `0x00`. */
function encodeTerminated(tag: number, content: Uint8Array): Uint8Array {
  let zeros = 0;
  for (const byte of content) {
    if (byte === 0) zeros += 1;
  }

  const out = new Uint8Array(1 + content.length + zeros + 1);
  out[0] = tag;
  let at = 1;
  for (const byte of content) {
    if (byte === 0) {
      out[at] = 0x00;
      out[at + 1] = 0xff;
      at += 2;
    } else {
      out[at] = byte;
      at += 1;
    }
  }
  out[at] = 0x00;

  return out;
}

export function encodeKeyValue(value: KeyValue): Uint8Array {
  if (value === null) return Uint8Array.of(TAG_NULL);
  if (value === false) return Uint8Array.of(TAG_FALSE);
  if (value === true) return Uint8Array.of(TAG_TRUE);
  if (typeof value === "number") return encodeNumber(value);
  if (typeof value === "string") return encodeTerminated(TAG_STRING, textEncoder.encode(value));
  if (value.kind === "bytes") return encodeTerminated(TAG_BYTES, value.value);

  if (value.value.length !== 16) {
    throw new KeyEncodingError({
      reason: `id component must be 16 bytes, got ${value.value.length}`,
    });
  }
  const out = new Uint8Array(17);
  out[0] = TAG_ID;
  out.set(value.value, 1);
  return out;
}

export function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;

  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A missing component encodes as null, so `undefined` is accepted here. */
export function encodeKey(values: ReadonlyArray<KeyValue | undefined>): Uint8Array {
  return concatBytes(values.map((value) => encodeKeyValue(value ?? null)));
}

function decodeTerminated(bytes: Uint8Array, from: number): { content: Uint8Array; next: number } {
  const content: Array<number> = [];
  let at = from;
  for (;;) {
    const byte = bytes[at];
    if (byte === undefined) {
      throw new KeyEncodingError({ reason: "unterminated string or bytes component" });
    }
    if (byte === 0x00) {
      if (bytes[at + 1] === 0xff) {
        content.push(0x00);
        at += 2;
        continue;
      }
      return { content: Uint8Array.from(content), next: at + 1 };
    }
    content.push(byte);
    at += 1;
  }
}

/** Inverse of {@link encodeKey}; exists for tests and diagnostics. */
export function decodeKey(bytes: Uint8Array): Array<KeyValue> {
  const values: Array<KeyValue> = [];
  let at = 0;

  while (at < bytes.length) {
    const tag = must(bytes[at], "component tag");
    switch (tag) {
      case TAG_NULL: {
        values.push(null);
        at += 1;
        break;
      }
      case TAG_FALSE: {
        values.push(false);
        at += 1;
        break;
      }
      case TAG_TRUE: {
        values.push(true);
        at += 1;
        break;
      }
      case TAG_NUMBER: {
        if (at + 9 > bytes.length) {
          throw new KeyEncodingError({ reason: "truncated number component" });
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset + at + 1, 8);
        const encoded = view.getBigUint64(0, false);
        const raw = (encoded & SIGN_BIT) !== 0n ? encoded ^ SIGN_BIT : encoded ^ ALL_BITS;
        const scratch = new DataView(new ArrayBuffer(8));
        scratch.setBigUint64(0, raw, false);
        values.push(scratch.getFloat64(0, false));
        at += 9;
        break;
      }
      case TAG_STRING: {
        const { content, next } = decodeTerminated(bytes, at + 1);
        values.push(textDecoder.decode(content));
        at = next;
        break;
      }
      case TAG_BYTES: {
        const { content, next } = decodeTerminated(bytes, at + 1);
        values.push(bytesValue(content));
        at = next;
        break;
      }
      case TAG_ID: {
        if (at + 17 > bytes.length) {
          throw new KeyEncodingError({ reason: "truncated id component" });
        }
        values.push(idValue(bytes.slice(at + 1, at + 17)));
        at += 17;
        break;
      }
      default:
        throw new KeyEncodingError({ reason: `unknown component tag 0x${tag.toString(16)}` });
    }
  }

  return values;
}

/** memcmp: bytewise, with a shorter string sorting before its extensions. */
export function compareBytes(a: Uint8Array, b: Uint8Array): -1 | 0 | 1 {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    if (av < bv) return -1;
    if (av > bv) return 1;
  }
  if (a.length < b.length) return -1;
  if (a.length > b.length) return 1;
  return 0;
}

/**
 * The smallest byte string greater than every string with prefix `bytes`:
 * increments the last byte less than `0xFF`, dropping trailing `0xFF` bytes.
 *
 * Undefined for an all-`0xFF` (or empty) input, which cannot occur for encoded
 * keys because every component ends in a terminator or a fixed-width payload.
 */
export function successor(bytes: Uint8Array): Uint8Array {
  for (let index = bytes.length - 1; index >= 0; index -= 1) {
    const byte = bytes[index] ?? 0xff;
    if (byte < 0xff) {
      const out = bytes.slice(0, index + 1);
      out[index] = byte + 1;
      return out;
    }
  }
  throw new KeyEncodingError({ reason: "successor is undefined for an all-0xFF string" });
}

/**
 * A half-open key range `[lo, hi)`. `hi === null` means unbounded above, which
 * arises only for a range with no equality prefix.
 */
export type KeyRange = {
  readonly lo: Uint8Array;
  readonly hi: Uint8Array | null;
};

export function keyInRange(key: Uint8Array, range: KeyRange): boolean {
  if (compareBytes(key, range.lo) < 0) return false;
  return range.hi === null || compareBytes(key, range.hi) < 0;
}

function upperBound(prefix: Uint8Array): Uint8Array | null {
  return prefix.length === 0 ? null : successor(prefix);
}

/**
 * Range formulas from PLAN.md §3.1, verbatim. `prefix` is the concatenated
 * encodings of the equality-constrained columns.
 *
 * Boundary note, inherited from the escape scheme: `enc("a")` is a byte-prefix
 * of `enc("a\0b")`, so a prefix ending in a string component also covers the
 * `"\0"`-extension values of that string. The formulas are frozen with the
 * encoding, so this is recorded rather than repaired.
 */
export const Ranges = {
  eq(prefix: Uint8Array): KeyRange {
    return { lo: prefix, hi: upperBound(prefix) };
  },
  gte(prefix: Uint8Array, value: KeyValue): KeyRange {
    return { lo: concatBytes([prefix, encodeKeyValue(value)]), hi: upperBound(prefix) };
  },
  gt(prefix: Uint8Array, value: KeyValue): KeyRange {
    return {
      lo: concatBytes([prefix, encodeKeyValue(value), Uint8Array.of(0x00)]),
      hi: upperBound(prefix),
    };
  },
  lt(prefix: Uint8Array, value: KeyValue): KeyRange {
    return { lo: prefix, hi: concatBytes([prefix, encodeKeyValue(value)]) };
  },
  lte(prefix: Uint8Array, value: KeyValue): KeyRange {
    return { lo: prefix, hi: successor(concatBytes([prefix, encodeKeyValue(value)])) };
  },
} as const;

/** Encoded keys longer than this are rejected at write time. */
export const MAX_KEY_BYTES = 1024;
