/**
 * PLAN.md §3.1 test vectors, verbatim, plus the §8.1 acceptance criteria.
 * These are the contract: the encoding is frozen once these are green.
 */
import { describe, expect, it } from "vitest";

import { must } from "#src/engine/internal";
import {
  bytesValue,
  compareBytes,
  concatBytes,
  decodeKey,
  encodeKey,
  encodeKeyValue,
  idValue,
  KeyEncodingError,
  keyInRange,
  Ranges,
  successor,
  type KeyValue,
} from "#src/engine/KeyEncoding";

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(" ");
}

describe("test vectors", () => {
  const vectors: ReadonlyArray<[KeyValue, string]> = [
    [null, "00"],
    [false, "10"],
    [true, "11"],
    [-2, "20 3f ff ff ff ff ff ff ff"],
    [-1, "20 40 0f ff ff ff ff ff ff"],
    [-0.5, "20 40 1f ff ff ff ff ff ff"],
    [0, "20 80 00 00 00 00 00 00 00"],
    [0.5, "20 bf e0 00 00 00 00 00 00"],
    [1, "20 bf f0 00 00 00 00 00 00"],
    [2, "20 c0 00 00 00 00 00 00 00"],
    [1748001234567, "20 c2 79 6f cf e1 e8 70 00"],
    ["", "30 00"],
    ["a", "30 61 00"],
    ["ab", "30 61 62 00"],
    ["b", "30 62 00"],
    ["a\0b", "30 61 00 ff 62 00"],
    ["é", "30 c3 a9 00"],
  ];

  it.each(vectors.map(([value, expected]) => ({ value, expected })))(
    "encodes $value as $expected",
    ({ value, expected }) => {
      expect(hex(encodeKeyValue(value))).toBe(expected);
    },
  );

  it("encodes the composite vector", () => {
    expect(hex(encodeKey(["cust_01", "open", 1748001234567]))).toBe(
      "30 63 75 73 74 5f 30 31 00 30 6f 70 65 6e 00 20 c2 79 6f cf e1 e8 70 00",
    );
  });

  it("satisfies the required ordering assertion", () => {
    const ordered: ReadonlyArray<KeyValue> = [
      null,
      false,
      true,
      -2,
      -1,
      0,
      1,
      "",
      "a",
      "a\0b",
      "ab",
      "b",
    ];
    const encoded = ordered.map(encodeKeyValue);

    for (let index = 1; index < encoded.length; index += 1) {
      expect(compareBytes(must(encoded[index - 1]), must(encoded[index]))).toBe(-1);
    }
  });
});

describe("round-trips", () => {
  const id = idValue(Uint8Array.from({ length: 16 }, (_, index) => index * 15));

  const samples: ReadonlyArray<KeyValue> = [
    null,
    false,
    true,
    0,
    -0,
    1,
    -1,
    0.5,
    -2,
    1748001234567,
    Number.MAX_SAFE_INTEGER,
    -Number.MAX_SAFE_INTEGER,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "",
    "a",
    "a\0b",
    "\0",
    "\0\0",
    "é",
    "\u{1F600}",
    bytesValue(Uint8Array.of()),
    bytesValue(Uint8Array.of(0, 255, 0)),
    id,
  ];

  it("round-trips every type", () => {
    const decoded = decodeKey(encodeKey(samples));

    expect(decoded).toHaveLength(samples.length);
    samples.forEach((expected, index) => {
      // `-0` encodes as `0` by design, so it round-trips to `0`.
      expect(decoded[index]).toEqual(Object.is(expected, -0) ? 0 : expected);
    });
  });

  it("decodes escaped strings unambiguously", () => {
    for (const value of ["a", "a\0b", "ab"]) {
      expect(decodeKey(encodeKeyValue(value))).toEqual([value]);
    }
  });
});

describe("edge cases", () => {
  it("orders infinities at the extremes", () => {
    const negativeInfinity = encodeKeyValue(Number.NEGATIVE_INFINITY);
    const positiveInfinity = encodeKeyValue(Number.POSITIVE_INFINITY);

    for (const value of [-Number.MAX_VALUE, -1, 0, 1, Number.MAX_VALUE]) {
      const encoded = encodeKeyValue(value);
      expect(compareBytes(negativeInfinity, encoded)).toBe(-1);
      expect(compareBytes(encoded, positiveInfinity)).toBe(-1);
    }
  });

  it("rejects NaN", () => {
    expect(() => encodeKeyValue(Number.NaN)).toThrow(KeyEncodingError);
  });

  it("encodes -0 and 0 identically", () => {
    expect(encodeKeyValue(-0)).toEqual(encodeKeyValue(0));
  });

  it("encodes a missing component as null", () => {
    expect(encodeKey([undefined])).toEqual(encodeKeyValue(null));
  });

  it("rejects ids that are not 16 bytes", () => {
    expect(() => idValue(Uint8Array.of(1, 2, 3))).toThrow(KeyEncodingError);
  });

  it("does not collide composite prefixes", () => {
    const aThenB = encodeKey(["a", "b"]);
    const ab = encodeKey(["ab"]);

    expect(hex(aThenB)).not.toBe(hex(ab));
    expect(decodeKey(aThenB)).toEqual(["a", "b"]);
    expect(decodeKey(ab)).toEqual(["ab"]);
  });
});

describe("successor and ranges", () => {
  it("increments the last byte below 0xFF, dropping trailing 0xFF bytes", () => {
    expect(successor(Uint8Array.of(0x61, 0x00))).toEqual(Uint8Array.of(0x61, 0x01));
    expect(successor(Uint8Array.of(0x61, 0xff, 0xff))).toEqual(Uint8Array.of(0x62));
    expect(successor(Uint8Array.of(0x00))).toEqual(Uint8Array.of(0x01));
  });

  it("is undefined for an all-0xFF string", () => {
    expect(() => successor(Uint8Array.of(0xff, 0xff))).toThrow(KeyEncodingError);
  });

  it("eq(prefix) covers exactly the entries with that prefix and nothing adjacent", () => {
    const prefix = encodeKey(["cust_01", "open"]);
    const range = Ranges.eq(prefix);

    const inside = [
      encodeKey(["cust_01", "open"]),
      encodeKey(["cust_01", "open", 0]),
      encodeKey(["cust_01", "open", 1748001234567]),
      encodeKey(["cust_01", "open", "zzz"]),
    ];
    const outside = [
      encodeKey(["cust_01", "opem", 0]),
      encodeKey(["cust_01", "openx", 0]),
      encodeKey(["cust_01", "opeo"]),
      encodeKey(["cust_00", "open", 0]),
      encodeKey(["cust_02", "open", 0]),
    ];

    for (const key of inside) expect(keyInRange(key, range)).toBe(true);
    for (const key of outside) expect(keyInRange(key, range)).toBe(false);
  });

  it("builds the §3.1 range formulas", () => {
    const prefix = encodeKey(["a"]);
    const enc2 = encodeKeyValue(2);

    expect(Ranges.eq(prefix)).toEqual({ lo: prefix, hi: successor(prefix) });
    expect(Ranges.gte(prefix, 2)).toEqual({
      lo: concatBytes([prefix, enc2]),
      hi: successor(prefix),
    });
    expect(Ranges.gt(prefix, 2)).toEqual({
      lo: concatBytes([prefix, enc2, Uint8Array.of(0x00)]),
      hi: successor(prefix),
    });
    expect(Ranges.lt(prefix, 2)).toEqual({ lo: prefix, hi: concatBytes([prefix, enc2]) });
    expect(Ranges.lte(prefix, 2)).toEqual({
      lo: prefix,
      hi: successor(concatBytes([prefix, enc2])),
    });
  });

  it("treats range bounds as half-open under inequalities", () => {
    const prefix = encodeKey(["a"]);

    const gte = Ranges.gte(prefix, 2);
    expect(keyInRange(encodeKey(["a", 2]), gte)).toBe(true);
    expect(keyInRange(encodeKey(["a", 1.999]), gte)).toBe(false);

    const gt = Ranges.gt(prefix, 2);
    expect(keyInRange(encodeKey(["a", 2]), gt)).toBe(false);
    expect(keyInRange(encodeKey(["a", 2.001]), gt)).toBe(true);

    const lt = Ranges.lt(prefix, 2);
    expect(keyInRange(encodeKey(["a", 2]), lt)).toBe(false);
    expect(keyInRange(encodeKey(["a", 1.999]), lt)).toBe(true);

    const lte = Ranges.lte(prefix, 2);
    expect(keyInRange(encodeKey(["a", 2]), lte)).toBe(true);
    expect(keyInRange(encodeKey(["a", 2.001]), lte)).toBe(false);
  });

  it("keeps an unconstrained range unbounded above", () => {
    const range = Ranges.eq(new Uint8Array(0));

    expect(range.hi).toBeNull();
    expect(keyInRange(encodeKey(["zzz", Number.POSITIVE_INFINITY]), range)).toBe(true);
  });
});
