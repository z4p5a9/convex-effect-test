/**
 * Result diffing (§3.6).
 *
 * Every case asserts both the shape of the delta and that applying it to the
 * previous result reconstructs the new one. Counts alone would let a wrong
 * position through.
 */
import { describe, expect, it } from "vitest";

import type { Id } from "#src/engine/Definition";
import * as Diff from "#src/engine/Diff";
import { coerce } from "#src/engine/Unsafe";

const entry = (id: string, version: number) => ({
  id: coerce<Id>(id),
  version: BigInt(version),
  value: `${id}@${version}`,
});

const check = (
  previous: ReadonlyArray<ReturnType<typeof entry>>,
  next: ReadonlyArray<ReturnType<typeof entry>>,
) => {
  const delta = Diff.diff(7n, previous, next);

  expect(
    Diff.apply(
      previous.map((row) => row.value),
      delta,
    ),
  ).toEqual(next.map((row) => row.value));

  return delta;
};

describe("Diff", () => {
  it("reports nothing when nothing changed", () => {
    const rows = [entry("a", 1), entry("b", 1)];
    expect(Diff.isEmpty(check(rows, rows))).toBe(true);
  });

  it("reports an addition at its new position", () => {
    const delta = check([entry("a", 1)], [entry("a", 1), entry("b", 2)]);

    expect(delta.added).toEqual([{ at: 1, value: "b@2" }]);
    expect(delta.removed).toEqual([]);
    expect(delta.updated).toEqual([]);
  });

  it("reports a removal at its old position", () => {
    const delta = check([entry("a", 1), entry("b", 1)], [entry("a", 1)]);

    expect(delta.removed).toEqual([{ at: 1, id: "b" }]);
    expect(delta.added).toEqual([]);
  });

  it("reports a version change as an update at the same position", () => {
    const delta = check([entry("a", 1), entry("b", 1)], [entry("a", 1), entry("b", 2)]);

    expect(delta.updated).toEqual([{ at: 1, id: "b", value: "b@2" }]);
    expect(delta.added).toEqual([]);
    expect(delta.removed).toEqual([]);
  });

  it("reports a reorder as one removal and one addition, not a move", () => {
    const delta = check(
      [entry("a", 1), entry("b", 1), entry("c", 1)],
      [entry("a", 1), entry("c", 1), entry("b", 1)],
    );

    expect(delta.added).toHaveLength(1);
    expect(delta.removed).toHaveLength(1);
    expect(delta.updated).toEqual([]);
  });

  it("charges a head insertion under a limit as one addition and one removal", () => {
    // §8.8: three matching rows, take(3), a fourth arrives that sorts first.
    const delta = check(
      [entry("a", 1), entry("b", 1), entry("c", 1)],
      [entry("d", 2), entry("a", 1), entry("b", 1)],
    );

    expect(delta.added).toEqual([{ at: 0, value: "d@2" }]);
    expect(delta.removed).toEqual([{ at: 2, id: "c" }]);
  });

  it("charges a refill under a limit as one removal and one addition", () => {
    // §8.8: one of three leaves, and the page refills from beyond the limit.
    const delta = check(
      [entry("a", 1), entry("b", 1), entry("c", 1)],
      [entry("a", 1), entry("c", 1), entry("d", 2)],
    );

    expect(delta.removed).toEqual([{ at: 1, id: "b" }]);
    expect(delta.added).toEqual([{ at: 2, value: "d@2" }]);
  });

  it("handles a result that empties and one that fills", () => {
    expect(check([entry("a", 1)], []).removed).toEqual([{ at: 0, id: "a" }]);
    expect(check([], [entry("a", 1)]).added).toEqual([{ at: 0, value: "a@1" }]);
  });

  it("reconstructs the new result for a wholesale replacement", () => {
    const delta = check(
      [entry("a", 1), entry("b", 1)],
      [entry("c", 2), entry("d", 2), entry("e", 2)],
    );

    expect(delta.added).toHaveLength(3);
    expect(delta.removed).toHaveLength(2);
  });

  it("reconstructs the new result over many shuffles", () => {
    // A deterministic sweep rather than random input: every subset of five ids,
    // in a rotated order, against every other.
    const ids = ["a", "b", "c", "d", "e"];
    const subsets = Array.from({ length: 32 }, (_unused, mask) =>
      ids.filter((_id, position) => (mask & (1 << position)) !== 0),
    );

    for (const from of subsets) {
      for (const to of subsets) {
        check(
          from.map((id) => entry(id, 1)),
          to.toReversed().map((id) => entry(id, id === "a" ? 2 : 1)),
        );
      }
    }
  });
});
