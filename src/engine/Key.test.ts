/**
 * The key encoding contract (§3.1, §8.1).
 *
 * The vectors here are copied from the plan verbatim. They are frozen: changing
 * one means rebuilding every stored index.
 */
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { describe, expect } from "vitest";

import {
  compareKeys,
  decodeKeyUnsafe,
  encodeKey,
  encodeKeyUnsafe,
  KeyEncodingError,
  KeyRange,
  type KeyValue,
  maxKeyBytes,
  successor,
} from "#src/engine/Key";

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(" ");

const encodeHex = (value: KeyValue) => hex(encodeKeyUnsafe([value]));

const key = (placedAt: number) => encodeKeyUnsafe(["cust_01", "open", placedAt]);

describe("Key", () => {
  describe("test vectors", () => {
    const vectors: ReadonlyArray<readonly [KeyValue, string]> = [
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

    it.each(vectors)("encodes %o", (value, expected) => {
      expect(encodeHex(value)).toBe(expected);
    });

    it("encodes the composite from the plan", () => {
      expect(hex(encodeKeyUnsafe(["cust_01", "open", 1748001234567]))).toBe(
        "30 63 75 73 74 5f 30 31 00 30 6f 70 65 6e 00 20 c2 79 6f cf e1 e8 70 00",
      );
    });

    it("encodes an id as 16 raw bytes under tag 0x50", () => {
      expect(hex(encodeKeyUnsafe(["000102030405060708090a0b0c0d0e0f"], ["id"]))).toBe(
        "50 00 01 02 03 04 05 06 07 08 09 0a 0b 0c 0d 0e 0f",
      );
    });
  });

  describe("ordering", () => {
    it("orders null < false < true < -2 < -1 < 0 < 1 < '' < 'a' < 'a\\0b' < 'ab' < 'b'", () => {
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

      const encoded = ordered.map((value) => encodeKeyUnsafe([value]));
      const comparisons = encoded
        .slice(1)
        .map((right, index) => compareKeys(encoded[index] ?? right, right));

      expect(comparisons).toEqual(encoded.slice(1).map(() => -1));
    });

    it("sorts infinities at the extremes", () => {
      const negative = encodeKeyUnsafe([Number.NEGATIVE_INFINITY]);
      const positive = encodeKeyUnsafe([Number.POSITIVE_INFINITY]);

      expect(compareKeys(negative, encodeKeyUnsafe([-1e308]))).toBe(-1);
      expect(compareKeys(encodeKeyUnsafe([1e308]), positive)).toBe(-1);
    });

    it("encodes -0 and 0 identically", () => {
      expect(encodeKeyUnsafe([-0])).toEqual(encodeKeyUnsafe([0]));
    });

    it("keeps bytes ordered like strings", () => {
      const left = encodeKeyUnsafe([Uint8Array.of(0x61)]);
      const right = encodeKeyUnsafe([Uint8Array.of(0x61, 0x62)]);
      expect(compareKeys(left, right)).toBe(-1);
    });
  });

  describe("round trip", () => {
    const values: ReadonlyArray<KeyValue> = [
      null,
      undefined,
      false,
      true,
      0,
      -0.5,
      1748001234567,
      Number.MAX_SAFE_INTEGER,
      "",
      "a",
      "a\0b",
      "é 𝄞",
      Uint8Array.of(0x00, 0xff, 0x00, 0x01),
    ];

    it.each(values)("round trips %o", (value) => {
      expect(decodeKeyUnsafe(encodeKeyUnsafe([value]))).toEqual([value ?? null]);
    });

    it("round trips an id", () => {
      const id = "0f0e0d0c0b0a09080706050403020100";
      expect(decodeKeyUnsafe(encodeKeyUnsafe([id], ["id"]))).toEqual([id]);
    });

    it("round trips a composite of every type", () => {
      const components: ReadonlyArray<KeyValue> = [
        null,
        true,
        -12.5,
        "a\0b",
        Uint8Array.of(0x00, 0xff),
        "ffffffffffffffffffffffffffffffff",
      ];

      expect(
        decodeKeyUnsafe(
          encodeKeyUnsafe(components, ["auto", "auto", "auto", "auto", "auto", "id"]),
        ),
      ).toEqual(components);
    });

    it("decodes escaped strings unambiguously", () => {
      for (const value of ["a", "a\0b", "ab"]) {
        expect(decodeKeyUnsafe(encodeKeyUnsafe([value]))).toEqual([value]);
      }
    });
  });

  describe("composite separation", () => {
    it("does not collide ['a','b'] with ['ab']", () => {
      expect(hex(encodeKeyUnsafe(["a", "b"]))).not.toBe(hex(encodeKeyUnsafe(["ab"])));
    });

    it("keeps ['a','b'] outside the eq(['ab']) range", () => {
      const range = KeyRange.eq(encodeKeyUnsafe(["ab"]));
      expect(KeyRange.contains(range, encodeKeyUnsafe(["a", "b"]))).toBe(false);
    });
  });

  describe("successor", () => {
    it("increments the last byte below 0xFF", () => {
      expect(hex(successor(Uint8Array.of(0x30, 0x61, 0x00)))).toBe("30 61 01");
    });

    it("drops trailing 0xFF bytes", () => {
      expect(hex(successor(Uint8Array.of(0x20, 0x3f, 0xff, 0xff)))).toBe("20 40");
    });

    it("is undefined for an all-0xFF string", () => {
      expect(() => successor(Uint8Array.of(0xff, 0xff))).toThrow();
    });
  });

  describe("ranges", () => {
    const prefix = encodeKeyUnsafe(["cust_01", "open"]);

    it("eq covers exactly the entries with that prefix", () => {
      const range = KeyRange.eq(prefix);

      expect(KeyRange.contains(range, key(0))).toBe(true);
      expect(KeyRange.contains(range, key(1748001234567))).toBe(true);
      expect(KeyRange.contains(range, prefix)).toBe(true);
      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_01", "opeo"]))).toBe(false);
      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_01", "open2"]))).toBe(false);
      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_02", "open"]))).toBe(false);
    });

    it("is half open", () => {
      const range = KeyRange.gte(prefix, encodeKeyUnsafe([10]));

      expect(compareKeys(range.lo, key(10))).toBe(0);
      expect(KeyRange.contains(range, range.lo)).toBe(true);
      expect(KeyRange.contains(range, range.hi)).toBe(false);
    });

    it("gt excludes the equal key even with columns after it", () => {
      const collectionPrefix = encodeKeyUnsafe(["cust_01"]);
      const range = KeyRange.gt(collectionPrefix, encodeKeyUnsafe(["open"]));

      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_01", "open", 5]))).toBe(false);
      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_01", "open"]))).toBe(false);
      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_01", "paid", 5]))).toBe(true);
    });

    it("lt excludes the equal key and everything after it", () => {
      const collectionPrefix = encodeKeyUnsafe(["cust_01"]);
      const range = KeyRange.lt(collectionPrefix, encodeKeyUnsafe(["open"]));

      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_01", "cancelled", 5]))).toBe(true);
      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_01", "open"]))).toBe(false);
      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_01", "open", 5]))).toBe(false);
    });

    it("lte includes the equal key and everything under it", () => {
      const collectionPrefix = encodeKeyUnsafe(["cust_01"]);
      const range = KeyRange.lte(collectionPrefix, encodeKeyUnsafe(["open"]));

      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_01", "open"]))).toBe(true);
      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_01", "open", 5]))).toBe(true);
      expect(KeyRange.contains(range, encodeKeyUnsafe(["cust_01", "paid", 5]))).toBe(false);
    });
  });

  describe("rejection", () => {
    it.effect("rejects NaN", () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(encodeKey([Number.NaN]));
        expect(error).toBeInstanceOf(KeyEncodingError);
        expect(error.reason).toBe("not-a-number");
      }),
    );

    it.effect("rejects keys over 1024 bytes", () =>
      Effect.gen(function* () {
        yield* encodeKey(["x".repeat(maxKeyBytes - 2)]);

        const error = yield* Effect.flip(encodeKey(["x".repeat(maxKeyBytes)]));
        expect(error.reason).toBe("too-long");
      }),
    );

    it.effect("rejects a malformed id", () =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(encodeKey(["not-hex"], ["id"]));
        expect(error.reason).toBe("malformed-id");
      }),
    );
  });
});
