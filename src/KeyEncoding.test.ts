import { expect, it } from "@effect/vitest";
import { Effect } from "effect";

import {
  EncodedId,
  KeyTooLong,
  bytesToHex,
  compareKeys,
  decodeKey,
  encodeComponent,
  encodeKey,
  successor,
  type KeyComponent,
} from "./KeyEncoding.ts";

const compactHex = (value: string): string => value.replaceAll(" ", "");

const vectors: ReadonlyArray<readonly [KeyComponent, string]> = [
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
  [1_748_001_234_567, "20 c2 79 6f cf e1 e8 70 00"],
  ["", "30 00"],
  ["a", "30 61 00"],
  ["ab", "30 61 62 00"],
  ["b", "30 62 00"],
  ["a\0b", "30 61 00 ff 62 00"],
  ["é", "30 c3 a9 00"],
];

it.effect("matches every frozen key-encoding vector", () =>
  Effect.sync(() => {
    for (const [value, expected] of vectors) {
      expect(bytesToHex(encodeComponent(value))).toBe(compactHex(expected));
    }
    expect(bytesToHex(encodeKey(["cust_01", "open", 1_748_001_234_567]))).toBe(
      compactHex("30 63 75 73 74 5f 30 31 00 30 6f 70 65 6e 00 20 c2 79 6f cf e1 e8 70 00"),
    );
  }),
);

it.effect("round-trips, escapes, orders, and separates composite prefixes", () =>
  Effect.sync(() => {
    const values = [null, false, true, -2, -1, 0, 1, "", "a", "a\0b", "ab", "b"] as const;
    const encoded = values.map((value) => encodeComponent(value));
    for (let index = 1; index < encoded.length; index++) {
      expect(
        compareKeys(encoded[index - 1] ?? new Uint8Array(), encoded[index] ?? new Uint8Array()),
      ).toBeLessThan(0);
    }
    expect(
      decodeKey(encodeKey(["a\0b", Uint8Array.of(0, 1), new EncodedId(new Uint8Array(16))])),
    ).toEqual(["a\0b", Uint8Array.of(0, 1), new EncodedId(new Uint8Array(16))]);
    expect(bytesToHex(encodeKey(["a", "b"]))).not.toBe(bytesToHex(encodeKey(["ab"])));
    expect(compareKeys(encodeKey(["a"]), encodeKey(["a\0b"]))).toBeLessThan(0);
    expect(compareKeys(encodeKey(["a\0b"]), encodeKey(["ab"]))).toBeLessThan(0);
  }),
);

it.effect("implements exact prefix successors and rejects invalid keys", () =>
  Effect.sync(() => {
    const prefix = encodeKey(["a"]);
    const upper = successor(prefix);
    expect(compareKeys(encodeKey(["a"]), prefix)).toBeGreaterThanOrEqual(0);
    expect(compareKeys(encodeKey(["a", "z"]), upper)).toBeLessThan(0);
    expect(compareKeys(encodeKey(["ab"]), upper)).toBeGreaterThanOrEqual(0);
    expect(bytesToHex(encodeComponent(-0))).toBe(bytesToHex(encodeComponent(0)));
    expect(() => encodeComponent(Number.NaN)).toThrow();
    expect(() => encodeKey(["x".repeat(1023)])).toThrow(KeyTooLong);
  }),
);
