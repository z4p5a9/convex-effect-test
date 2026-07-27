/**
 * Change sets, PLAN.md §3.5: the one fact a committed mutation produces.
 * Everything after the commit reacts to this and nothing else.
 */
import { Buffer } from "node:buffer";

import { Option, Schema } from "effect";

export type DocumentChange = {
  readonly collectionId: number;
  /** Document id as 32 hex characters. */
  readonly docId: string;
  readonly before: Option.Option<unknown>;
  readonly after: Option.Option<unknown>;
};

export type IndexDelta = {
  readonly indexId: number;
  readonly key: Uint8Array;
  readonly docId: string;
  readonly operation: "insert" | "remove";
};

export type ChangeSet = {
  readonly txId: bigint;
  readonly documents: ReadonlyArray<DocumentChange>;
  readonly indexDeltas: ReadonlyArray<IndexDelta>;
};

// The stored form inside `journal.change_set`. Bodies are always objects, so
// `null` unambiguously stands for "document absent" on either side.
const StoredChangeSet = Schema.fromJsonString(
  Schema.Struct({
    documents: Schema.Array(
      Schema.Struct({
        collectionId: Schema.Int,
        docId: Schema.String,
        before: Schema.NullOr(Schema.Unknown),
        after: Schema.NullOr(Schema.Unknown),
      }),
    ),
    indexDeltas: Schema.Array(
      Schema.Struct({
        indexId: Schema.Int,
        key: Schema.String,
        docId: Schema.String,
        operation: Schema.Literals(["insert", "remove"]),
      }),
    ),
  }),
);

const encodeStored = Schema.encodeSync(StoredChangeSet);
const decodeStored = Schema.decodeUnknownSync(StoredChangeSet);

export function encodeChangeSet(changeSet: ChangeSet): Buffer {
  return Buffer.from(
    encodeStored({
      documents: changeSet.documents.map((change) => ({
        collectionId: change.collectionId,
        docId: change.docId,
        before: Option.getOrNull(change.before),
        after: Option.getOrNull(change.after),
      })),
      indexDeltas: changeSet.indexDeltas.map((delta) => ({
        indexId: delta.indexId,
        key: Buffer.from(delta.key).toString("base64"),
        docId: delta.docId,
        operation: delta.operation,
      })),
    }),
    "utf8",
  );
}

export function decodeChangeSet(txId: bigint, blob: Uint8Array): ChangeSet {
  const stored = decodeStored(Buffer.from(blob).toString("utf8"));
  return {
    txId,
    documents: stored.documents.map((change) => ({
      collectionId: change.collectionId,
      docId: change.docId,
      before: Option.fromNullishOr(change.before),
      after: Option.fromNullishOr(change.after),
    })),
    indexDeltas: stored.indexDeltas.map((delta) => ({
      indexId: delta.indexId,
      key: Uint8Array.from(Buffer.from(delta.key, "base64")),
      docId: delta.docId,
      operation: delta.operation,
    })),
  };
}
