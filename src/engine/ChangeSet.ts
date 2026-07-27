/**
 * Change sets (§3.5).
 *
 * Every successful mutation produces exactly one of these. The journal stores
 * them as immutable, totally ordered facts, and everything after the commit —
 * subscriptions today, indexes and aggregates and search later — reacts to this
 * and nothing else.
 */
import { Effect, Option, Schema } from "effect";

import type { Id } from "#src/engine/Definition";
import { fromHex, toHex } from "#src/engine/Key";
import { fromJsonString, toJsonString } from "#src/engine/Sql";
import { coerce } from "#src/engine/Unsafe";

/** A document body: the user-declared fields, exactly as stored. */
export type Body = { readonly [field: string]: unknown };

export type DocumentChange = {
  readonly collectionId: number;
  readonly docId: Id;
  readonly before: Option.Option<Body>;
  readonly after: Option.Option<Body>;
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

/**
 * The stored form.
 *
 * Byte strings become hex and `txId` a decimal string, so a change set is
 * readable in the journal with nothing but a JSON viewer. `null` for `before`
 * or `after` is unambiguous: a document body is always an object.
 */
const Wire = Schema.Struct({
  txId: Schema.String,
  documents: Schema.Array(
    Schema.Struct({
      collectionId: Schema.Number,
      docId: Schema.String,
      before: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
      after: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
  indexDeltas: Schema.Array(
    Schema.Struct({
      indexId: Schema.Number,
      key: Schema.String,
      docId: Schema.String,
      operation: Schema.Literals(["insert", "remove"]),
    }),
  ),
});

const decodeWire = Schema.decodeUnknownEffect(Wire);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const encode = (changeSet: ChangeSet): Uint8Array =>
  textEncoder.encode(
    toJsonString({
      txId: changeSet.txId.toString(),
      documents: changeSet.documents.map((change) => ({
        collectionId: change.collectionId,
        docId: change.docId,
        before: Option.getOrNull(change.before),
        after: Option.getOrNull(change.after),
      })),
      indexDeltas: changeSet.indexDeltas.map((delta) => ({
        indexId: delta.indexId,
        key: toHex(delta.key),
        docId: delta.docId,
        operation: delta.operation,
      })),
    }),
  );

/** Decodes a change set the engine itself wrote; a mismatch is a defect. */
export const decode = (bytes: Uint8Array): Effect.Effect<ChangeSet> =>
  Effect.orDie(
    Effect.map(decodeWire(fromJsonString(textDecoder.decode(bytes))), (wire) => ({
      txId: BigInt(wire.txId),
      documents: wire.documents.map((change) => ({
        collectionId: change.collectionId,
        docId: coerce<Id>(change.docId),
        before: Option.fromNullishOr(change.before),
        after: Option.fromNullishOr(change.after),
      })),
      indexDeltas: wire.indexDeltas.map((delta) => ({
        indexId: delta.indexId,
        key: fromHex(delta.key),
        docId: coerce<Id>(delta.docId),
        operation: delta.operation,
      })),
    })),
  );
