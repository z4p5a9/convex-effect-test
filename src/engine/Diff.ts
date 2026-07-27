/**
 * Result diffing, PLAN.md §3.6: old and new results as ordered lists of
 * `(id, version)`, difference reported positionally.
 *
 * A reorder — an id whose *relative* order among the retained ids changed — is
 * reported as a removal at the old position plus an addition at the new one;
 * there is no move operation. Relative order is what matters: when an
 * insertion at the front shifts every index by one, only the inserted and
 * evicted rows are reported (§8.8), not every shifted neighbor. Stability is
 * computed as a longest common subsequence over the ids present in both
 * results, which is exact and cheap because results are bounded (§2.7).
 */

export type ResultEntry = {
  readonly id: string;
  readonly version: bigint;
  readonly value: unknown;
};

export type ResultDelta<A> = {
  readonly txId: bigint;
  readonly added: ReadonlyArray<{ readonly at: number; readonly value: A }>;
  readonly removed: ReadonlyArray<{ readonly at: number; readonly id: string }>;
  readonly updated: ReadonlyArray<{ readonly at: number; readonly id: string; readonly value: A }>;
};

/** The ids of a longest common subsequence of two id sequences. */
function longestCommonSubsequence(a: ReadonlyArray<string>, b: ReadonlyArray<string>): Set<string> {
  const width = b.length + 1;
  const lengths = Array.from({ length: (a.length + 1) * width }, () => 0);
  const lengthAt = (i: number, j: number): number => lengths[i * width + j] ?? 0;

  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        a[i] === b[j]
          ? lengthAt(i + 1, j + 1) + 1
          : Math.max(lengthAt(i + 1, j), lengthAt(i, j + 1));
    }
  }

  const stable = new Set<string>();
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const idA = a[i];
    if (idA !== undefined && idA === b[j]) {
      stable.add(idA);
      i += 1;
      j += 1;
    } else if (lengthAt(i + 1, j) >= lengthAt(i, j + 1)) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return stable;
}

export function diffResults(
  txId: bigint,
  previous: ReadonlyArray<ResultEntry>,
  next: ReadonlyArray<ResultEntry>,
): ResultDelta<unknown> {
  const previousById = new Map(previous.map((entry, at) => [entry.id, { entry, at }]));
  const nextById = new Map(next.map((entry, at) => [entry.id, { entry, at }]));

  const commonPrevious = previous.filter((entry) => nextById.has(entry.id)).map((e) => e.id);
  const commonNext = next.filter((entry) => previousById.has(entry.id)).map((e) => e.id);
  const stable = longestCommonSubsequence(commonPrevious, commonNext);

  const added: Array<{ at: number; value: unknown }> = [];
  const removed: Array<{ at: number; id: string }> = [];
  const updated: Array<{ at: number; id: string; value: unknown }> = [];

  previous.forEach((entry, at) => {
    if (!nextById.has(entry.id) || !stable.has(entry.id)) {
      removed.push({ at, id: entry.id });
    }
  });

  next.forEach((entry, at) => {
    const was = previousById.get(entry.id);
    if (was === undefined || !stable.has(entry.id)) {
      added.push({ at, value: entry.value });
    } else if (was.entry.version !== entry.version) {
      updated.push({ at, id: entry.id, value: entry.value });
    }
  });

  return { txId, added, removed, updated };
}

export function isEmptyDelta(delta: ResultDelta<unknown>): boolean {
  return delta.added.length === 0 && delta.removed.length === 0 && delta.updated.length === 0;
}
