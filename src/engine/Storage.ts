/**
 * Storage primitives over the four MVP tables: document point reads, index
 * range scans, journal rows, and `applyChangeSet` — the one function through
 * which all index maintenance flows (PLAN.md Part 5).
 */
import { Buffer } from "node:buffer";

import { Effect, Option, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql";
import type { SqlError } from "effect/unstable/sql/SqlError";

import type { CatalogMeta, IndexMeta } from "#src/engine/Catalog";
import { encodeChangeSet, type ChangeSet } from "#src/engine/ChangeSet";
import { ConstraintViolation } from "#src/engine/Errors";
import { asRecord, must } from "#src/engine/internal";
import {
  encodeKey,
  idValue,
  KeyEncodingError,
  MAX_KEY_BYTES,
  type KeyRange,
  type KeyValue,
} from "#src/engine/KeyEncoding";
import { idToBytes } from "#src/engine/SchemaDef";

/** BIGINT UNSIGNED comes back as a number within 2^53 and a string beyond it (pinned by the conformance suite). */
const DbBigInt = Schema.Union([Schema.Number, Schema.String]);

const decodeDocumentRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ version: DbBigInt, body: Schema.Unknown })),
);

const decodeScanRows = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      keyBytes: Schema.Uint8Array,
      docId: Schema.Uint8Array,
      docVersion: DbBigInt,
      body: Schema.Unknown,
    }),
  ),
);

const decodeJournalRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ txId: DbBigInt, changeSet: Schema.Uint8Array })),
);

const decodeMaxRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ txId: DbBigInt, txTime: DbBigInt })),
);

export type StoredDocument = {
  readonly version: bigint;
  readonly body: Record<string, unknown>;
};

export const readDocument = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  collectionId: number,
  docId: string,
) {
  const rows = yield* decodeDocumentRows(
    yield* sql`
      SELECT version, body FROM documents
      WHERE collection_id = ${collectionId} AND doc_id = ${idToBytes(docId)}
    `,
  );

  const [row] = rows;
  if (row === undefined) return Option.none<StoredDocument>();
  return Option.some<StoredDocument>({
    version: BigInt(row.version),
    body: asRecord(row.body, "document body"),
  });
});

export type ScanRow = {
  readonly keyBytes: Uint8Array;
  readonly docId: string;
  readonly version: bigint;
  readonly body: Record<string, unknown>;
};

export const scanIndex = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  args: {
    readonly collectionId: number;
    readonly indexId: number;
    readonly range: KeyRange;
    readonly direction: "asc" | "desc";
    readonly limit: number;
  },
) {
  const direction = args.direction === "asc" ? "ASC" : "DESC";
  if (!Number.isSafeInteger(args.limit) || args.limit < 0) {
    return yield* Effect.die(
      new Error(`scan limit must be a non-negative integer, got ${args.limit}`),
    );
  }

  const params: Array<unknown> = [args.collectionId, args.indexId, Buffer.from(args.range.lo)];
  let hiClause = "";
  if (args.range.hi !== null) {
    hiClause = " AND ie.key_bytes < ?";
    params.push(Buffer.from(args.range.hi));
  }

  // LIMIT is inlined: mysql2 prepared statements send number parameters as
  // DOUBLE, which MySQL rejects for LIMIT. The value is a validated integer.
  const rows = yield* decodeScanRows(
    yield* sql.unsafe(
      `SELECT ie.key_bytes AS key_bytes, ie.doc_id AS doc_id,
              d.version AS doc_version, d.body AS body
       FROM index_entries ie
       JOIN documents d ON d.collection_id = ? AND d.doc_id = ie.doc_id
       WHERE ie.index_id = ? AND ie.key_bytes >= ?${hiClause}
       ORDER BY ie.key_bytes ${direction}, ie.doc_id ${direction}
       LIMIT ${args.limit}`,
      params,
    ),
  );

  return rows.map(
    (row): ScanRow => ({
      keyBytes: row.keyBytes,
      docId: Buffer.from(row.docId).toString("hex"),
      version: BigInt(row.docVersion),
      body: asRecord(row.body, "document body"),
    }),
  );
});

/** Converts one document field into a key component, per the column's declared kind. */
export function columnKeyValue(index: IndexMeta, at: number, raw: unknown): KeyValue {
  const column = must(index.columns[at], "index column");
  if (raw === undefined || raw === null) return null;

  if (index.columnKinds[at] === "id") {
    if (typeof raw !== "string") {
      throw new KeyEncodingError({
        reason: `index "${index.qualifiedName}" column "${column}" expects a document id`,
      });
    }
    return idValue(idToBytes(raw));
  }

  if (typeof raw === "boolean" || typeof raw === "number" || typeof raw === "string") {
    return raw;
  }
  throw new KeyEncodingError({
    reason: `index "${index.qualifiedName}" column "${column}" holds a non-indexable value`,
  });
}

/**
 * The encoded key of `doc` in `index`. Rejects NaN, non-scalar values, and
 * keys over 1024 bytes — at write time, with `ConstraintViolation`.
 */
export function indexKeyFor(
  index: IndexMeta,
  docId: string,
  body: Record<string, unknown>,
): Effect.Effect<Uint8Array, ConstraintViolation> {
  return Effect.try({
    try: () => {
      const key = encodeKey(
        index.columns.map((column, at) =>
          columnKeyValue(index, at, column === "id" ? docId : body[column]),
        ),
      );
      if (key.length > MAX_KEY_BYTES) {
        throw new KeyEncodingError({
          reason: `index "${index.qualifiedName}" key is ${key.length} bytes; the limit is ${MAX_KEY_BYTES}`,
        });
      }
      return key;
    },
    catch: (error) =>
      new ConstraintViolation({
        reason: error instanceof KeyEncodingError ? error.reason : String(error),
      }),
  });
}

const jsonBody = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * Applies a change set inside the committing transaction: document upserts and
 * deletes, index entry removals for vanished keys, and upserts that both add
 * new keys and bump `version` on surviving ones. This is the transactional
 * consumer of the MVP; extracting the consumer interface later refactors this
 * one call site.
 */
export const applyChangeSet = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  catalog: CatalogMeta,
  changeSet: ChangeSet,
) {
  const version = changeSet.txId;

  for (const change of changeSet.documents) {
    const collection = must(
      catalog.collectionsById.get(change.collectionId),
      `collection id ${change.collectionId} in the catalog`,
    );
    const docId = idToBytes(change.docId);

    if (Option.isSome(change.after)) {
      const body = asRecord(change.after.value, "document body");
      yield* sql`
        INSERT INTO documents (collection_id, doc_id, version, body)
        VALUES (${collection.id}, ${docId}, ${version}, ${jsonBody(body)})
        AS incoming
        ON DUPLICATE KEY UPDATE version = incoming.version, body = incoming.body
      `;

      for (const index of collection.indexes) {
        const key = yield* indexKeyFor(index, change.docId, body);
        yield* sql`
          INSERT INTO index_entries (index_id, key_bytes, doc_id, version)
          VALUES (${index.id}, ${Buffer.from(key)}, ${docId}, ${version})
          AS incoming
          ON DUPLICATE KEY UPDATE version = incoming.version
        `;
      }
    } else {
      yield* sql`
        DELETE FROM documents
        WHERE collection_id = ${collection.id} AND doc_id = ${docId}
      `;
    }
  }

  for (const delta of changeSet.indexDeltas) {
    if (delta.operation === "remove") {
      yield* sql`
        DELETE FROM index_entries
        WHERE index_id = ${delta.indexId}
          AND key_bytes = ${Buffer.from(delta.key)}
          AND doc_id = ${idToBytes(delta.docId)}
      `;
    }
  }
});

export const insertJournalRow = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  args: {
    readonly txId: bigint;
    readonly txTime: bigint;
    readonly mutationName: string;
    readonly mutationVersion: number;
    readonly changeSet: ChangeSet;
  },
) {
  yield* sql`
    INSERT INTO journal
    ${sql.insert({
      txId: args.txId,
      txTime: args.txTime,
      mutationName: Buffer.from(args.mutationName, "utf8"),
      mutationVersion: args.mutationVersion,
      actorId: null,
      requestId: null,
      changeSet: encodeChangeSet(args.changeSet),
    })}
  `;
});

export type JournalEntry = {
  readonly txId: bigint;
  readonly changeSetBlob: Uint8Array;
};

/** The journal tail's read side: rows strictly after the checkpoint, in order. */
export const readJournalAfter = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  checkpoint: bigint,
) {
  const rows = yield* decodeJournalRows(
    yield* sql`
      SELECT tx_id, change_set FROM journal
      WHERE tx_id > ${checkpoint}
      ORDER BY tx_id
    `,
  );

  return rows.map(
    (row): JournalEntry => ({ txId: BigInt(row.txId), changeSetBlob: row.changeSet }),
  );
});

/** The committer's startup read: last committed transaction id and time. */
export const readJournalHead = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const rows = yield* decodeMaxRows(
    yield* sql`
      SELECT COALESCE(MAX(tx_id), 0) AS tx_id,
             COALESCE(MAX(tx_time), 0) AS tx_time
      FROM journal
    `,
  );

  const [row = { txId: 0, txTime: 0 }] = rows;
  return { lastTxId: BigInt(row.txId), lastTxTime: BigInt(row.txTime) };
});

export type { SqlError };
