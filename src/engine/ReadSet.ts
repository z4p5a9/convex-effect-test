/**
 * Read sets, PLAN.md §3.4: every read an execution performs, captured per
 * execution and recaptured on every re-execution. Subscriptions match change
 * sets against these; optimistic concurrency will validate against the same
 * structure later.
 */
import { Option } from "effect";

import type { ChangeSet } from "#src/engine/ChangeSet";
import { keyInRange } from "#src/engine/KeyEncoding";

export type RangeRead = {
  readonly indexId: number;
  readonly lo: Uint8Array;
  readonly hi: Uint8Array | null;
};

export type PointRead = {
  readonly collectionId: number;
  /** Document id as 32 hex characters. */
  readonly docId: string;
  /** `None` when the document did not exist, so "created since I looked" is a change. */
  readonly version: Option.Option<bigint>;
};

/** Always `"none"` in the MVP; the field exists so identity can become a cache key without a retrofit. */
export type IdentityDependency = "none" | "presence" | { readonly principal: string };

export type ReadSet = {
  readonly ranges: ReadonlyArray<RangeRead>;
  readonly points: ReadonlyArray<PointRead>;
  readonly identity: IdentityDependency;
};

export class ReadSetBuilder {
  private readonly ranges: Array<RangeRead> = [];
  private readonly points: Array<PointRead> = [];
  private readonly versions = new Map<string, bigint>();

  addRange(range: RangeRead): void {
    this.ranges.push(range);
  }

  addPoint(point: PointRead): void {
    this.points.push(point);
    if (Option.isSome(point.version)) {
      this.versions.set(point.docId, point.version.value);
    }
  }

  /** The version of a document observed during this execution, for result diffing. */
  versionOf(docId: string): bigint | undefined {
    return this.versions.get(docId);
  }

  build(): ReadSet {
    return { ranges: [...this.ranges], points: [...this.points], identity: "none" };
  }
}

/**
 * Subscription matching, PLAN.md §4.5: does any index delta's key fall within
 * a recorded range for the same index, or did any point-read document change?
 */
export function readSetMatches(readSet: ReadSet, changeSet: ChangeSet): boolean {
  for (const delta of changeSet.indexDeltas) {
    for (const range of readSet.ranges) {
      if (range.indexId === delta.indexId && keyInRange(delta.key, range)) {
        return true;
      }
    }
  }

  for (const change of changeSet.documents) {
    for (const point of readSet.points) {
      if (point.collectionId === change.collectionId && point.docId === change.docId) {
        return true;
      }
    }
  }

  return false;
}
