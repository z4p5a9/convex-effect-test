/**
 * Read sets (§3.4).
 *
 * Every read a query or mutation performs appends to the current execution's
 * read set. Read sets are dynamic — a query that reads an order and then its
 * customer produces a different read set per execution — so they are captured
 * per execution and recaptured on every re-execution. There is no static
 * analysis anywhere in this design.
 *
 * Nothing validates read sets in the MVP. They are recorded anyway:
 * subscriptions match against them, and optimistic concurrency will use the
 * same structure.
 */
import type { Option } from "effect";

import type { ChangeSet } from "#src/engine/ChangeSet";
import type { Id } from "#src/engine/Definition";
import { KeyRange } from "#src/engine/Key";

export type RangeRead = {
  readonly indexId: number;
  readonly lo: Uint8Array;
  readonly hi: Uint8Array;
};

/**
 * `version` is `None` when the document did not exist, so "created since I
 * looked" is a change rather than a miss.
 */
export type PointRead = {
  readonly collectionId: number;
  readonly docId: Id;
  readonly version: Option.Option<bigint>;
};

/**
 * Always `"none"` in the MVP, and the field exists anyway: it is what keys a
 * subscription per user once identity is implemented, and retrofitting a cache
 * key is where cross-user data leaks live.
 */
export type IdentityDependency = "none" | "presence" | { readonly principal: string };

export type ReadSet = {
  readonly ranges: ReadonlyArray<RangeRead>;
  readonly points: ReadonlyArray<PointRead>;
  readonly identity: IdentityDependency;
};

export const empty: ReadSet = { ranges: [], points: [], identity: "none" };

export interface Recorder {
  readonly range: (read: RangeRead) => void;
  readonly point: (read: PointRead) => void;
  readonly identity: (dependency: IdentityDependency) => void;
  readonly snapshot: () => ReadSet;
}

/**
 * Accumulates one execution's reads.
 *
 * Deliberately a plain mutable object rather than a `Ref`: it is created per
 * execution, written only by the fiber running that execution, and read once
 * afterwards. Handlers must require nothing, so nothing here can be a service.
 */
export const makeRecorder = (): Recorder => {
  const ranges: Array<RangeRead> = [];
  const points: Array<PointRead> = [];
  let identity: IdentityDependency = "none";

  return {
    range: (read) => {
      ranges.push(read);
    },
    point: (read) => {
      points.push(read);
    },
    identity: (dependency) => {
      // Presence is the weaker dependency; observing the principal subsumes it.
      if (identity === "none") identity = dependency;
      else if (identity === "presence" && dependency !== "none") identity = dependency;
    },
    snapshot: () => ({ ranges: [...ranges], points: [...points], identity }),
  };
};

/**
 * Whether a committed change set touches anything this read set observed.
 *
 * A linear walk is correct and fine for the MVP. The interval structure that
 * makes fan-out sublinear is a later optimization and changes nothing
 * observable.
 */
export const matches = (readSet: ReadSet, changeSet: ChangeSet): boolean => {
  for (const delta of changeSet.indexDeltas) {
    for (const range of readSet.ranges) {
      if (range.indexId === delta.indexId && KeyRange.contains(range, delta.key)) return true;
    }
  }

  for (const change of changeSet.documents) {
    for (const point of readSet.points) {
      if (point.collectionId === change.collectionId && point.docId === change.docId) return true;
    }
  }

  return false;
};
