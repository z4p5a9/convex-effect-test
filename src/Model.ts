import { Data, type Option } from "effect";

import type { Id } from "./Schema.ts";

export type StoredDocument = Readonly<Record<string, unknown>> & {
  readonly _id: Id;
  readonly _version: bigint;
};

export type IdentityDependency = "none" | "presence" | { readonly principal: string };

export type RangeRead = {
  readonly indexId: number;
  readonly lo: Uint8Array;
  readonly hi: Uint8Array;
};

export type PointRead = {
  readonly collectionId: number;
  readonly docId: Id;
  readonly version: Option.Option<bigint>;
};

export type ReadSet = {
  readonly ranges: ReadonlyArray<RangeRead>;
  readonly points: ReadonlyArray<PointRead>;
  readonly identity: IdentityDependency;
};

export type DocumentChange = {
  readonly collectionId: number;
  readonly docId: Id;
  readonly before: Option.Option<Readonly<Record<string, unknown>>>;
  readonly after: Option.Option<Readonly<Record<string, unknown>>>;
};

export type IndexDelta = {
  readonly indexId: number;
  readonly key: Uint8Array;
  readonly docId: Id;
  readonly operation: "insert" | "remove";
};

export type ChangeSet = {
  readonly txId: bigint;
  readonly documents: ReadonlyArray<DocumentChange>;
  readonly indexDeltas: ReadonlyArray<IndexDelta>;
};

export type ResultDelta<A> = {
  readonly txId: bigint;
  readonly added: ReadonlyArray<{ readonly at: number; readonly value: A }>;
  readonly removed: ReadonlyArray<{ readonly at: number; readonly id: Id }>;
  readonly updated: ReadonlyArray<{ readonly at: number; readonly id: Id; readonly value: A }>;
};

export class ConstraintViolation extends Data.TaggedError("ConstraintViolation")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class DocumentNotFound extends Data.TaggedError("DocumentNotFound")<{
  readonly collection: string;
  readonly id: Id;
}> {}

export class CatalogMismatch extends Data.TaggedError("CatalogMismatch")<{
  readonly entity: string;
  readonly expected: string;
  readonly actual: string;
}> {}

export class InvalidRange extends Data.TaggedError("InvalidRange")<{
  readonly message: string;
}> {}

export class StorageConformanceError extends Data.TaggedError("StorageConformanceError")<{
  readonly message: string;
}> {}

export class ConflictDetected extends Data.TaggedError("ConflictDetected")<{
  readonly message: string;
}> {}

export interface ConflictValidator {
  readonly hasConflict: (readSet: ReadSet) => boolean;
}

export const noConflictValidator: ConflictValidator = {
  hasConflict: () => false,
};
