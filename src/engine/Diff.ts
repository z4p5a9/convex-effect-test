/**
 * Result diffing (§3.6).
 *
 * Given the previous result as an ordered list of `(id, version)` and the new
 * result likewise:
 *
 * - **removed** — ids present in old, absent from new, reported at their old
 *   position.
 * - **added** — ids present in new, absent from old, reported at their new
 *   position.
 * - **updated** — ids in both whose `version` changed, reported at their new
 *   position.
 * - **reorder** — an id in both at a different position is reported as a
 *   removal at the old position plus an addition at the new one. There is no
 *   move operation.
 *
 * "In both" is decided by a longest common subsequence, not by position. That
 * distinction is the whole of §8.8: inserting one row at the head of a
 * three-row page shifts every other row down, and the delta for it has to be
 * one addition and one removal rather than three of each.
 */
import type { Id } from "#src/engine/Definition";

export type ResultEntry<A> = {
  readonly id: Id;
  readonly version: bigint;
  readonly value: A;
};

export type ResultDelta<A> = {
  readonly txId: bigint;
  readonly added: ReadonlyArray<{ readonly at: number; readonly value: A }>;
  readonly removed: ReadonlyArray<{ readonly at: number; readonly id: Id }>;
  readonly updated: ReadonlyArray<{ readonly at: number; readonly id: Id; readonly value: A }>;
};

type Pair = { readonly previous: number; readonly next: number };

/** Longest common subsequence over ids, as aligned index pairs. */
const align = <A>(
  previous: ReadonlyArray<ResultEntry<A>>,
  next: ReadonlyArray<ResultEntry<A>>,
): ReadonlyArray<Pair> => {
  const rows = previous.length;
  const columns = next.length;

  // lengths[i][j] is the LCS length of previous[i..] and next[j..].
  const lengths: Array<Array<number>> = Array.from({ length: rows + 1 }, () =>
    Array.from<number>({ length: columns + 1 }).fill(0),
  );

  for (let i = rows - 1; i >= 0; i -= 1) {
    const row = lengths[i] ?? [];
    const below = lengths[i + 1] ?? [];
    for (let j = columns - 1; j >= 0; j -= 1) {
      row[j] =
        previous[i]?.id === next[j]?.id
          ? (below[j + 1] ?? 0) + 1
          : Math.max(below[j] ?? 0, row[j + 1] ?? 0);
    }
  }

  const pairs: Array<Pair> = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < columns) {
    if (previous[i]?.id === next[j]?.id) {
      pairs.push({ previous: i, next: j });
      i += 1;
      j += 1;
    } else if ((lengths[i + 1]?.[j] ?? 0) >= (lengths[i]?.[j + 1] ?? 0)) {
      i += 1;
    } else {
      j += 1;
    }
  }

  return pairs;
};

export const diff = <A>(
  txId: bigint,
  previous: ReadonlyArray<ResultEntry<A>>,
  next: ReadonlyArray<ResultEntry<A>>,
): ResultDelta<A> => {
  const pairs = align(previous, next);

  const keptPrevious = new Set(pairs.map((pair) => pair.previous));
  const keptNext = new Set(pairs.map((pair) => pair.next));

  const removed = previous.flatMap((entry, at) =>
    keptPrevious.has(at) ? [] : [{ at, id: entry.id }],
  );

  const added = next.flatMap((entry, at) => (keptNext.has(at) ? [] : [{ at, value: entry.value }]));

  const updated = pairs.flatMap((pair) => {
    const before = previous[pair.previous];
    const after = next[pair.next];
    if (before === undefined || after === undefined || before.version === after.version) return [];
    return [{ at: pair.next, id: after.id, value: after.value }];
  });

  return { txId, added, removed, updated };
};

export const isEmpty = <A>(delta: ResultDelta<A>): boolean =>
  delta.added.length === 0 && delta.removed.length === 0 && delta.updated.length === 0;

/**
 * Applies a delta to the list it was computed against.
 *
 * The engine never needs this — a client does, and so do the tests, which prove
 * that a delta reconstructs the new result rather than merely having plausible
 * counts.
 */
export const apply = <A>(previous: ReadonlyArray<A>, delta: ResultDelta<A>): ReadonlyArray<A> => {
  const removedAt = new Set(delta.removed.map((entry) => entry.at));
  const result: Array<A> = previous.filter((_, at) => !removedAt.has(at));

  for (const addition of delta.added.toSorted((left, right) => left.at - right.at)) {
    result.splice(addition.at, 0, addition.value);
  }

  for (const update of delta.updated) {
    result[update.at] = update.value;
  }

  return result;
};
