/**
 * Order-preserving key encoding.
 *
 * Composite keys encode to a single byte string ordered under `memcmp`, with a
 * one-byte type tag per component. Range scans, subscription matching, and
 * ordering are all byte comparisons over these keys.
 *
 * This encoding is frozen. The test vectors in `Key.test.ts` are the contract:
 * changing them means rebuilding every stored index.
 */
import { Data, Effect } from "effect";

/**
 * Tag order defines cross-type order. Null sorts before everything, and a
 * missing field encodes as null.
 */
export const Tag = {
  null: 0x00,
  false: 0x10,
  true: 0x11,
  number: 0x20,
  string: 0x30,
  bytes: 0x40,
  id: 0x50,
} as const;

/** Encoded keys longer than this are rejected at write time. */
export const maxKeyBytes = 1024;

/**
 * A value that can appear in a key.
 *
 * `undefined` and `null` both encode as the null tag, so a missing field and an
 * explicit null are the same key.
 */
export type KeyValue = null | undefined | boolean | number | string | Uint8Array;

/**
 * How to encode a component whose runtime type is ambiguous.
 *
 * Document ids are 32-character hex strings at runtime — the same JavaScript
 * type as an ordinary string — so the schema tells the encoder which columns
 * are ids. Everything else is dispatched on the runtime type.
 */
export type KeyKind = "auto" | "id";

export class KeyEncodingError extends Data.TaggedError("KeyEncodingError")<{
  readonly reason: "not-a-number" | "too-long" | "unsupported" | "malformed-id";
  readonly message: string;
}> {}

export class KeyDecodingError extends Data.TaggedError("KeyDecodingError")<{
  readonly message: string;
}> {}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

/** Indexing is checked, but every read here is inside a length we control. */
const byteAt = (bytes: Uint8Array, index: number): number => bytes[index] ?? 0;

function encodeNumber(value: number): Uint8Array {
  const bytes = new Uint8Array(9);
  bytes[0] = Tag.number;

  const view = new DataView(bytes.buffer, 1, 8);
  // `-0` and `0` encode identically by design.
  view.setFloat64(0, value === 0 ? 0 : value, false);

  // Total-order transform: if the sign bit is set, invert all 64 bits;
  // otherwise set the high bit.
  if ((byteAt(bytes, 1) & 0x80) !== 0) {
    for (let index = 1; index <= 8; index += 1) {
      bytes[index] = ~byteAt(bytes, index) & 0xff;
    }
  } else {
    bytes[1] = byteAt(bytes, 1) | 0x80;
  }

  return bytes;
}

function decodeNumber(bytes: Uint8Array, offset: number): number {
  const payload = bytes.slice(offset, offset + 8);

  if ((byteAt(payload, 0) & 0x80) !== 0) {
    payload[0] = byteAt(payload, 0) & 0x7f;
  } else {
    for (let index = 0; index < 8; index += 1) {
      payload[index] = ~byteAt(payload, index) & 0xff;
    }
  }

  return new DataView(payload.buffer, payload.byteOffset, 8).getFloat64(0, false);
}

/** Raw bytes with `0x00` escaped as `0x00 0xFF`, terminated by a lone `0x00`. */
function encodeEscaped(tag: number, payload: Uint8Array): Uint8Array {
  let zeroes = 0;
  for (const byte of payload) {
    if (byte === 0x00) zeroes += 1;
  }

  const bytes = new Uint8Array(1 + payload.length + zeroes + 1);
  bytes[0] = tag;

  let cursor = 1;
  for (const byte of payload) {
    bytes[cursor] = byte;
    cursor += 1;
    if (byte === 0x00) {
      bytes[cursor] = 0xff;
      cursor += 1;
    }
  }

  bytes[cursor] = 0x00;
  return bytes;
}

function decodeEscaped(
  bytes: Uint8Array,
  offset: number,
): { readonly payload: Uint8Array; readonly next: number } {
  const payload: Array<number> = [];
  let cursor = offset;

  while (cursor < bytes.length) {
    const byte = byteAt(bytes, cursor);
    if (byte !== 0x00) {
      payload.push(byte);
      cursor += 1;
      continue;
    }

    if (bytes[cursor + 1] === 0xff) {
      payload.push(0x00);
      cursor += 2;
      continue;
    }

    return { payload: Uint8Array.from(payload), next: cursor + 1 };
  }

  throw new KeyDecodingError({ message: "unterminated component" });
}

const hexDigits = "0123456789abcdef";

const idPattern = /^[0-9a-f]{32}$/;

/** Lowercase hex, the representation ids and change sets travel in. */
export function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) {
    hex += hexDigits[byte >> 4];
    hex += hexDigits[byte & 0x0f];
  }
  return hex;
}

export function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** 16 raw bytes from a 32-character lowercase hex string. */
export function idToBytes(id: string): Uint8Array {
  if (!idPattern.test(id)) {
    throw new KeyEncodingError({
      reason: "malformed-id",
      message: `expected a 32-character hex id, got ${id.length} characters`,
    });
  }

  return fromHex(id);
}

/** A 32-character lowercase hex string from 16 raw bytes. */
export const bytesToId = toHex;

function encodeComponentUnsafe(value: KeyValue, kind: KeyKind): Uint8Array {
  if (value === null || value === undefined) return Uint8Array.of(Tag.null);
  if (typeof value === "boolean") return Uint8Array.of(value ? Tag.true : Tag.false);

  if (typeof value === "number") {
    if (Number.isNaN(value)) {
      throw new KeyEncodingError({ reason: "not-a-number", message: "NaN cannot be a key" });
    }
    return encodeNumber(value);
  }

  if (typeof value === "string") {
    if (kind === "id") {
      const bytes = new Uint8Array(17);
      bytes[0] = Tag.id;
      bytes.set(idToBytes(value), 1);
      return bytes;
    }
    return encodeEscaped(Tag.string, textEncoder.encode(value));
  }

  if (value instanceof Uint8Array) return encodeEscaped(Tag.bytes, value);

  throw new KeyEncodingError({
    reason: "unsupported",
    message: `${typeof value} cannot be a key component`,
  });
}

function concat(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;

  const bytes = new Uint8Array(length);
  let cursor = 0;
  for (const part of parts) {
    bytes.set(part, cursor);
    cursor += part.length;
  }
  return bytes;
}

/**
 * Encodes a composite key. Throws `KeyEncodingError`; use {@link encodeKey}
 * inside `Effect`.
 */
export function encodeKeyUnsafe(
  values: ReadonlyArray<KeyValue>,
  kinds?: ReadonlyArray<KeyKind>,
): Uint8Array {
  const bytes = concat(
    values.map((value, index) => encodeComponentUnsafe(value, kinds?.[index] ?? "auto")),
  );

  if (bytes.length > maxKeyBytes) {
    throw new KeyEncodingError({
      reason: "too-long",
      message: `encoded key is ${bytes.length} bytes, limit is ${maxKeyBytes}`,
    });
  }

  return bytes;
}

/** Encodes a composite key, failing with `KeyEncodingError`. */
export const encodeKey = (
  values: ReadonlyArray<KeyValue>,
  kinds?: ReadonlyArray<KeyKind>,
): Effect.Effect<Uint8Array, KeyEncodingError> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(encodeKeyUnsafe(values, kinds));
    } catch (caught) {
      return caught instanceof KeyEncodingError ? Effect.fail(caught) : Effect.die(caught);
    }
  });

/**
 * Decodes a composite key back to its components.
 *
 * Ids come back as hex strings, so a decoded key is not distinguishable from
 * one containing that string — the caller knows its own columns.
 */
export function decodeKeyUnsafe(bytes: Uint8Array): ReadonlyArray<KeyValue> {
  const values: Array<KeyValue> = [];
  let cursor = 0;

  while (cursor < bytes.length) {
    const tag = byteAt(bytes, cursor);
    cursor += 1;

    switch (tag) {
      case Tag.null:
        values.push(null);
        break;
      case Tag.false:
        values.push(false);
        break;
      case Tag.true:
        values.push(true);
        break;
      case Tag.number:
        values.push(decodeNumber(bytes, cursor));
        cursor += 8;
        break;
      case Tag.string: {
        const { payload, next } = decodeEscaped(bytes, cursor);
        values.push(textDecoder.decode(payload));
        cursor = next;
        break;
      }
      case Tag.bytes: {
        const { payload, next } = decodeEscaped(bytes, cursor);
        values.push(payload);
        cursor = next;
        break;
      }
      case Tag.id:
        values.push(bytesToId(bytes.subarray(cursor, cursor + 16)));
        cursor += 16;
        break;
      default:
        throw new KeyDecodingError({ message: `unknown type tag 0x${tag.toString(16)}` });
    }
  }

  return values;
}

/** Byte comparison, the same order MySQL applies to `VARBINARY`. */
export function compareKeys(left: Uint8Array, right: Uint8Array): number {
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const difference = byteAt(left, index) - byteAt(right, index);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}

/**
 * The smallest byte string greater than every string having `bytes` as a
 * prefix.
 *
 * Increments the last byte less than `0xFF`, dropping trailing `0xFF` bytes. It
 * is undefined for an all-`0xFF` string, which cannot occur because every
 * component ends in a terminator or a fixed-width payload.
 */
export function successor(bytes: Uint8Array): Uint8Array {
  for (let index = bytes.length - 1; index >= 0; index -= 1) {
    if (bytes[index] !== 0xff) {
      const next = bytes.slice(0, index + 1);
      next[index] = byteAt(next, index) + 1;
      return next;
    }
  }

  throw new KeyDecodingError({ message: "successor is undefined for an all-0xFF key" });
}

/**
 * An upper bound above every encodable key, for a range with no prefix at all.
 * `successor` is undefined for the empty string, and a scan over a whole index
 * still has to have one.
 */
export const maxKey: Uint8Array = new Uint8Array(maxKeyBytes + 1).fill(0xff);

const upperBound = (prefix: Uint8Array): Uint8Array =>
  prefix.length === 0 ? maxKey : successor(prefix);

/** A half-open range `[lo, hi)` over encoded keys. */
export type KeyRange = {
  readonly lo: Uint8Array;
  readonly hi: Uint8Array;
};

export const KeyRange = {
  /** Every key with this exact prefix. */
  eq: (prefix: Uint8Array): KeyRange => ({ lo: prefix, hi: upperBound(prefix) }),

  gte: (prefix: Uint8Array, value: Uint8Array): KeyRange => ({
    lo: concat([prefix, value]),
    hi: upperBound(prefix),
  }),

  /**
   * Note: §3.1 of the plan writes this bound as `prefix ++ enc(v) ++ 00`, which
   * only excludes the equal key when the constrained column is the last one in
   * the index. With further columns, every key whose component equals `v` is
   * followed by a tag byte `>= 0x00` and so would fall inside the range.
   * `successor(prefix ++ enc(v))` is the same bound when the column is last and
   * the correct one when it is not — it is exactly the complement of `lte`.
   */
  gt: (prefix: Uint8Array, value: Uint8Array): KeyRange => ({
    lo: successor(concat([prefix, value])),
    hi: upperBound(prefix),
  }),

  lt: (prefix: Uint8Array, value: Uint8Array): KeyRange => ({
    lo: prefix,
    hi: concat([prefix, value]),
  }),

  lte: (prefix: Uint8Array, value: Uint8Array): KeyRange => ({
    lo: prefix,
    hi: successor(concat([prefix, value])),
  }),

  contains: (range: KeyRange, key: Uint8Array): boolean =>
    compareKeys(range.lo, key) <= 0 && compareKeys(key, range.hi) < 0,
};

/** Concatenates already-encoded key fragments. */
export const concatKeys = concat;
