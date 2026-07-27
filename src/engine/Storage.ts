/**
 * The four tables, and nothing above them.
 *
 * Every statement here is a single round trip that MySQL executes atomically,
 * which is why a scan joins `index_entries` to `documents` rather than reading
 * the entries and then fetching the bodies: a two-statement read outside a
 * transaction could observe a document that the second statement no longer
 * finds.
 *
 * SQL failures are defects. A statement the engine itself composed against
 * tables it created cannot fail for a reason the caller could act on, and the
 * handler contract has no room for `SqlError`.
 */
import { Effect, Option, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql";

import type { Body, ChangeSet } from "#src/engine/ChangeSet";
import * as ChangeSetCodec from "#src/engine/ChangeSet";
import type { Id } from "#src/engine/Definition";
import { bytesToId, idToBytes } from "#src/engine/Key";
import { DbBigInt, DbBytes, decodeRows, toBigInt, toJsonString, toText } from "#src/engine/Sql";
import { coerce } from "#src/engine/Unsafe";

export type StoredDocument = {
  readonly docId: Id;
  readonly version: bigint;
  readonly body: Body;
};

export type JournalEntry = {
  readonly txId: bigint;
  readonly txTime: number;
  readonly mutationName: string;
  readonly mutationVersion: number;
  readonly changeSet: ChangeSet;
};

export type ScanOptions = {
  readonly indexId: number;
  readonly collectionId: number;
  readonly lo: Uint8Array;
  readonly hi: Uint8Array;
  readonly direction: "asc" | "desc";
  readonly limit: number;
};

const readDocumentRows = decodeRows(
  Schema.Struct({
    doc_id: DbBytes,
    version: DbBigInt,
    body: Schema.Record(Schema.String, Schema.Unknown),
  }),
);

const readJournalRows = decodeRows(
  Schema.Struct({
    tx_id: DbBigInt,
    tx_time: DbBigInt,
    mutation_name: DbBytes,
    mutation_version: Schema.Number,
    change_set: DbBytes,
  }),
);

const readLastCommitted = decodeRows(
  Schema.Struct({
    tx_id: Schema.NullOr(DbBigInt),
    tx_time: Schema.NullOr(DbBigInt),
  }),
);

const toStoredDocument = (row: {
  readonly doc_id: Uint8Array;
  readonly version: number | string | bigint;
  readonly body: Body;
}): StoredDocument => ({
  docId: coerce<Id>(bytesToId(row.doc_id)),
  version: toBigInt(row.version),
  body: row.body,
});

export interface Storage {
  readonly readDocument: (
    collectionId: number,
    docId: Id,
  ) => Effect.Effect<Option.Option<StoredDocument>>;

  readonly scanIndex: (options: ScanOptions) => Effect.Effect<ReadonlyArray<StoredDocument>>;

  readonly writeDocument: (
    collectionId: number,
    docId: Id,
    version: bigint,
    body: Body,
  ) => Effect.Effect<void>;

  readonly deleteDocument: (collectionId: number, docId: Id) => Effect.Effect<void>;

  readonly writeIndexEntry: (
    indexId: number,
    key: Uint8Array,
    docId: Id,
    version: bigint,
  ) => Effect.Effect<void>;

  readonly deleteIndexEntry: (indexId: number, key: Uint8Array, docId: Id) => Effect.Effect<void>;

  readonly appendJournal: (entry: JournalEntry) => Effect.Effect<void>;

  /** The journal tail: the ordered source everything after commit derives from. */
  readonly readJournal: (
    afterTxId: bigint,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<JournalEntry>>;

  readonly lastCommitted: Effect.Effect<{ readonly txId: bigint; readonly txTime: number }>;
}

export const make = (client: SqlClient.SqlClient): Storage => {
  const sql = client.withoutTransforms();

  /**
   * `LIMIT` is inlined rather than bound.
   *
   * mysql2 sends prepared-statement parameters as strings, and MySQL rejects a
   * string in `LIMIT` with `ER_WRONG_ARGUMENTS`. The value is forced to a
   * non-negative integer first, so nothing but digits reaches the statement.
   */
  const limit = (rows: number) => sql.literal(String(Math.max(0, Math.trunc(rows))));

  return {
    readDocument: (collectionId, docId) =>
      sql`
        SELECT doc_id, version, body FROM documents
        WHERE collection_id = ${collectionId} AND doc_id = ${idToBytes(docId)}
      `.pipe(
        Effect.orDie,
        Effect.flatMap(readDocumentRows),
        Effect.map((rows) => Option.map(Option.fromNullishOr(rows[0]), toStoredDocument)),
      ),

    scanIndex: (options) =>
      (options.direction === "asc"
        ? sql`
          SELECT entry.doc_id AS doc_id, document.version AS version, document.body AS body
          FROM index_entries AS entry
          JOIN documents AS document
            ON document.collection_id = ${options.collectionId}
            AND document.doc_id = entry.doc_id
          WHERE entry.index_id = ${options.indexId}
            AND entry.key_bytes >= ${options.lo}
            AND entry.key_bytes < ${options.hi}
          ORDER BY entry.key_bytes ASC, entry.doc_id ASC
          LIMIT ${limit(options.limit)}
        `
        : sql`
          SELECT entry.doc_id AS doc_id, document.version AS version, document.body AS body
          FROM index_entries AS entry
          JOIN documents AS document
            ON document.collection_id = ${options.collectionId}
            AND document.doc_id = entry.doc_id
          WHERE entry.index_id = ${options.indexId}
            AND entry.key_bytes >= ${options.lo}
            AND entry.key_bytes < ${options.hi}
          ORDER BY entry.key_bytes DESC, entry.doc_id DESC
          LIMIT ${limit(options.limit)}
        `
      ).pipe(
        Effect.orDie,
        Effect.flatMap(readDocumentRows),
        Effect.map((rows) => rows.map(toStoredDocument)),
      ),

    writeDocument: (collectionId, docId, version, body) =>
      sql`
        INSERT INTO documents (collection_id, doc_id, version, body)
        VALUES (${collectionId}, ${idToBytes(docId)}, ${version}, ${toJsonString(body)}) AS incoming
        ON DUPLICATE KEY UPDATE version = incoming.version, body = incoming.body
      `.pipe(Effect.orDie, Effect.asVoid),

    deleteDocument: (collectionId, docId) =>
      sql`
        DELETE FROM documents
        WHERE collection_id = ${collectionId} AND doc_id = ${idToBytes(docId)}
      `.pipe(Effect.orDie, Effect.asVoid),

    writeIndexEntry: (indexId, key, docId, version) =>
      sql`
        INSERT INTO index_entries (index_id, key_bytes, doc_id, version)
        VALUES (${indexId}, ${key}, ${idToBytes(docId)}, ${version}) AS incoming
        ON DUPLICATE KEY UPDATE version = incoming.version
      `.pipe(Effect.orDie, Effect.asVoid),

    deleteIndexEntry: (indexId, key, docId) =>
      sql`
        DELETE FROM index_entries
        WHERE index_id = ${indexId} AND key_bytes = ${key} AND doc_id = ${idToBytes(docId)}
      `.pipe(Effect.orDie, Effect.asVoid),

    appendJournal: (entry) =>
      sql`
        INSERT INTO journal (
          tx_id, tx_time, mutation_name, mutation_version, actor_id, request_id, change_set
        )
        VALUES (
          ${entry.txId}, ${entry.txTime}, ${entry.mutationName}, ${entry.mutationVersion},
          ${null}, ${null}, ${ChangeSetCodec.encode(entry.changeSet)}
        )
      `.pipe(Effect.orDie, Effect.asVoid),

    readJournal: (afterTxId, rows) =>
      sql`
        SELECT tx_id, tx_time, mutation_name, mutation_version, change_set FROM journal
        WHERE tx_id > ${afterTxId}
        ORDER BY tx_id ASC
        LIMIT ${limit(rows)}
      `.pipe(
        Effect.orDie,
        Effect.flatMap(readJournalRows),
        Effect.flatMap((journalRows) =>
          Effect.forEach(journalRows, (row) =>
            Effect.map(ChangeSetCodec.decode(row.change_set), (changeSet) => ({
              txId: toBigInt(row.tx_id),
              txTime: Number(toBigInt(row.tx_time)),
              mutationName: toText(row.mutation_name),
              mutationVersion: row.mutation_version,
              changeSet,
            })),
          ),
        ),
      ),

    lastCommitted: sql`
      SELECT MAX(tx_id) AS tx_id, MAX(tx_time) AS tx_time FROM journal
    `.pipe(
      Effect.orDie,
      Effect.flatMap(readLastCommitted),
      Effect.map((rows) => {
        const txId = rows[0]?.tx_id;
        const txTime = rows[0]?.tx_time;
        return {
          txId: txId === null || txId === undefined ? 0n : toBigInt(txId),
          txTime: txTime === null || txTime === undefined ? 0 : Number(toBigInt(txTime)),
        };
      }),
    ),
  };
};
