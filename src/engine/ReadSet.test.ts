/**
 * Read sets (§3.4) and subscription matching (§4.5).
 *
 * These are the units the reactivity tests exercise end to end. Here they are
 * pinned directly, including the identity dependency that nothing populates
 * yet.
 */
import { Option } from "effect";
import { describe, expect, it } from "vitest";

import type { ChangeSet } from "#src/engine/ChangeSet";
import type { Id } from "#src/engine/Definition";
import { encodeKeyUnsafe, KeyRange } from "#src/engine/Key";
import * as ReadSet from "#src/engine/ReadSet";
import { coerce } from "#src/engine/Unsafe";

const docId = coerce<Id>("00000000000000000000000000000001");
const otherId = coerce<Id>("00000000000000000000000000000002");

const range = (lo: string, hi: string) => {
  const bounds = KeyRange.eq(encodeKeyUnsafe([lo]));
  return { indexId: 1, lo: bounds.lo, hi: KeyRange.eq(encodeKeyUnsafe([hi])).lo };
};

const changeSet = (overrides: Partial<ChangeSet>): ChangeSet => ({
  txId: 1n,
  documents: [],
  indexDeltas: [],
  ...overrides,
});

describe("ReadSet", () => {
  it("starts with no dependency on identity", () => {
    expect(ReadSet.makeRecorder().snapshot()).toEqual({
      ranges: [],
      points: [],
      identity: "none",
    });
  });

  it("records identity only when a handler observes it", () => {
    const recorder = ReadSet.makeRecorder();
    recorder.identity("presence");
    expect(recorder.snapshot().identity).toBe("presence");
  });

  it("keeps the stronger identity dependency once both are observed", () => {
    const recorder = ReadSet.makeRecorder();
    recorder.identity("presence");
    recorder.identity({ principal: "alice" });
    expect(recorder.snapshot().identity).toEqual({ principal: "alice" });

    const reversed = ReadSet.makeRecorder();
    reversed.identity({ principal: "alice" });
    reversed.identity("presence");
    expect(reversed.snapshot().identity).toEqual({ principal: "alice" });
  });

  it("matches an index delta that falls inside a recorded range", () => {
    const recorder = ReadSet.makeRecorder();
    recorder.range(range("a", "c"));

    const inside = changeSet({
      indexDeltas: [{ indexId: 1, key: encodeKeyUnsafe(["b"]), docId, operation: "insert" }],
    });

    expect(ReadSet.matches(recorder.snapshot(), inside)).toBe(true);
  });

  it("ignores a delta outside the range, at the excluded bound, or on another index", () => {
    const recorder = ReadSet.makeRecorder();
    recorder.range(range("a", "c"));
    const readSet = recorder.snapshot();

    const delta = (key: string, indexId: number) =>
      changeSet({
        indexDeltas: [{ indexId, key: encodeKeyUnsafe([key]), docId, operation: "insert" }],
      });

    expect(ReadSet.matches(readSet, delta("d", 1))).toBe(false);
    // Half open: the upper bound itself is not in range.
    expect(ReadSet.matches(readSet, delta("c", 1))).toBe(false);
    expect(ReadSet.matches(readSet, delta("b", 2))).toBe(false);
  });

  it("matches a document change against a point read, present or absent", () => {
    const recorder = ReadSet.makeRecorder();
    recorder.point({ collectionId: 1, docId, version: Option.none() });
    const readSet = recorder.snapshot();

    const change = (id: Id, collectionId: number) =>
      changeSet({
        documents: [
          { collectionId, docId: id, before: Option.none(), after: Option.some({ a: 1 }) },
        ],
      });

    // `version` is None because the document did not exist, so "created since I
    // looked" is a change rather than a miss.
    expect(ReadSet.matches(readSet, change(docId, 1))).toBe(true);
    expect(ReadSet.matches(readSet, change(otherId, 1))).toBe(false);
    expect(ReadSet.matches(readSet, change(docId, 2))).toBe(false);
  });

  it("matches nothing against an empty read set", () => {
    expect(
      ReadSet.matches(
        ReadSet.empty,
        changeSet({
          indexDeltas: [{ indexId: 1, key: encodeKeyUnsafe(["b"]), docId, operation: "insert" }],
        }),
      ),
    ).toBe(false);
  });
});
