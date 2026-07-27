/**
 * MySQL conformance suite, PLAN.md §6.2. These tests verify the InnoDB and
 * driver behaviours the storage design assumes, before anything is built on
 * top of them. Two of them settle decisions: JSON round-trip fidelity decides
 * `documents.body`, and the BIGINT test pins the driver's integer
 * representation.
 */
import { Buffer } from "node:buffer";

import { Effect, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { expect } from "vitest";

import { must } from "#src/engine/internal";
import { encodeKeyValue } from "#src/engine/KeyEncoding";
import { testDatabaseLayer } from "#test/database";

const someDocId = (fill: number) => Buffer.alloc(16, fill);

const decodeKeyRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ keyBytes: Schema.Uint8Array })),
);

const decodeTxIdRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ txId: Schema.Union([Schema.Number, Schema.String]) })),
);

const decodeDocIdRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ docId: Schema.Uint8Array })),
);

const decodeCountRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ total: Schema.Finite })),
);

testDatabaseLayer("mysql conformance", (it) => {
  it.effect("JSON round-trips number precision — decides documents.body", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const body = {
        integer: 1748001234567,
        fraction: 0.1,
        maxSafe: Number.MAX_SAFE_INTEGER,
        negative: -0.25,
        text: "é \u{1F600} a\0b",
      };

      // @effect-diagnostics-next-line preferSchemaOverJson:off
      const bodyJson = JSON.stringify(body);
      yield* sql`
        INSERT INTO documents
        ${sql.insert({ collectionId: 1, docId: someDocId(1), version: 1, body: bodyJson })}
      `;

      const rows = yield* sql<{ body: unknown }>`
        SELECT body FROM documents WHERE collection_id = 1
      `;

      // mysql2 parses JSON columns into objects; identity here means the JSON
      // type did not normalize the numbers away.
      expect(must(rows.at(0)).body).toStrictEqual(body);
    }),
  );

  it.effect("BIGINT UNSIGNED round-trips through the driver — pins the representation", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const small = 7n;
      const large = 2n ** 60n + 123n;

      for (const txId of [small, large]) {
        yield* sql`
          INSERT INTO journal
          ${sql.insert({
            txId,
            txTime: 1,
            mutationName: Buffer.from("test"),
            mutationVersion: 1,
            changeSet: Buffer.from("{}"),
          })}
        `;
      }

      const rows = yield* decodeTxIdRows(yield* sql`SELECT tx_id FROM journal ORDER BY tx_id`);

      // supportBigNumbers without bigNumberStrings: within Number.MAX_SAFE_INTEGER
      // the driver returns a number, beyond it a string. Both must round-trip
      // exactly through BigInt, or the monotonic counter silently loses precision.
      expect(typeof must(rows.at(0)).txId).toBe("number");
      expect(typeof must(rows.at(1)).txId).toBe("string");
      expect(rows.map((row) => BigInt(row.txId))).toEqual([small, large]);
    }),
  );

  it.effect("VARBINARY comparison is bytewise over all bytes, trailing bytes significant", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // §3.1 escaping order, plus a pair differing only in a trailing 0x00:
      // if trailing zero bytes were insignificant these would collide or
      // misorder exactly where the string terminator must not.
      const keys = [
        Buffer.from(encodeKeyValue("ab")),
        Buffer.from(encodeKeyValue("a\0b")),
        Buffer.from(encodeKeyValue("a")),
        Buffer.from([0x61]),
        Buffer.from([0x61, 0x00]),
      ];

      for (const key of keys) {
        yield* sql`
          INSERT INTO index_entries
          ${sql.insert({ indexId: 1, keyBytes: key, docId: someDocId(2), version: 1 })}
        `;
      }

      const rows = yield* decodeKeyRows(
        yield* sql`SELECT key_bytes FROM index_entries ORDER BY index_id, key_bytes`,
      );

      expect(rows.map((row) => Buffer.from(row.keyBytes).toString("hex"))).toEqual([
        "306100", // enc("a")
        "306100ff6200", // enc("a\0b")
        "30616200", // enc("ab")
        "61", // raw byte 0x61 sorts after every 0x30-tagged string
        "6100", // its extension by one zero byte sorts after it, and survives
      ]);
    }),
  );

  it.effect("BINARY(16) round-trips document ids as buffers", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const docId = Buffer.from("00ff00000000000000000000000000a0", "hex");

      yield* sql`
        INSERT INTO documents
        ${sql.insert({ collectionId: 2, docId, version: 1, body: "{}" })}
      `;

      const rows = yield* decodeDocIdRows(
        yield* sql`SELECT doc_id FROM documents WHERE collection_id = 2`,
      );

      const returned = must(rows.at(0)).docId;
      expect(Buffer.isBuffer(returned)).toBe(true);
      expect(Buffer.from(returned).equals(docId)).toBe(true);
    }),
  );

  it.effect("a range scan over (index_id, key_bytes) uses the clustered primary key", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      for (let index = 0; index < 8; index += 1) {
        yield* sql`
          INSERT INTO index_entries
          ${sql.insert({
            indexId: 3,
            keyBytes: Buffer.from(encodeKeyValue(index)),
            docId: someDocId(index),
            version: 1,
          })}
        `;
      }

      const plan = yield* sql<{ type: string; key: string | null }>`
        EXPLAIN SELECT doc_id FROM index_entries
        WHERE index_id = 3
          AND key_bytes >= ${Buffer.from(encodeKeyValue(2))}
          AND key_bytes < ${Buffer.from(encodeKeyValue(6))}
      `;

      const firstRow = must(plan.at(0));
      expect(firstRow.type).toBe("range");
      expect(firstRow.key).toBe("PRIMARY");
    }),
  );

  it.effect("the index_entries primary key accepts a full 1024-byte key", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const key = Buffer.alloc(1024, 0x61);

      yield* sql`
        INSERT INTO index_entries
        ${sql.insert({ indexId: 4, keyBytes: key, docId: someDocId(4), version: 1 })}
      `;

      const rows = yield* decodeKeyRows(
        yield* sql`SELECT key_bytes FROM index_entries WHERE index_id = 4`,
      );

      expect(must(rows.at(0)).keyBytes.length).toBe(1024);
    }),
  );

  it.effect("explicit tx_id assignment survives a committer restart", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      // What the committer does at startup: re-derive the sequence head from
      // the journal itself. Two derivations with writes between them stand in
      // for a process restart.
      const nextTxId = Effect.gen(function* () {
        const rows = yield* decodeTxIdRows(
          yield* sql`SELECT COALESCE(MAX(tx_id), 0) AS tx_id FROM journal`,
        );
        return BigInt(must(rows.at(0)).txId) + 1n;
      });

      const writeOne = Effect.gen(function* () {
        const txId = yield* nextTxId;
        yield* sql`
          INSERT INTO journal
          ${sql.insert({
            txId,
            txTime: 1,
            mutationName: Buffer.from("test"),
            mutationVersion: 1,
            changeSet: Buffer.from("{}"),
          })}
        `;
      });

      yield* writeOne;
      yield* writeOne;
      yield* writeOne;
      // "Restart": nothing carried over; the next id comes from the journal.
      yield* writeOne;
      yield* writeOne;

      const rows = yield* decodeTxIdRows(yield* sql`SELECT tx_id FROM journal ORDER BY tx_id`);

      expect(rows.map((row) => BigInt(row.txId))).toEqual([1n, 2n, 3n, 4n, 5n]);
    }),
  );
});

testDatabaseLayer("mysql conformance, cross-connection", { mode: "committed" }, (it) => {
  it.effect("a committed transaction is visible to the next one on a pooled connection", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const countRows = Effect.gen(function* () {
        const rows = yield* decodeCountRows(yield* sql`SELECT COUNT(*) AS total FROM journal`);
        return must(rows.at(0)).total;
      });

      const before = yield* sql.withTransaction(countRows);

      yield* sql.withTransaction(
        sql`
          INSERT INTO journal
          ${sql.insert({
            txId: 900,
            txTime: 1,
            mutationName: Buffer.from("test"),
            mutationVersion: 1,
            changeSet: Buffer.from("{}"),
          })}
        `,
      );

      // A REPEATABLE READ snapshot held open across commits is the failure
      // mode; a *new* transaction on the pool must see the committed row.
      const after = yield* sql.withTransaction(countRows);

      expect(after).toBe(before + 1);

      yield* sql`DELETE FROM journal WHERE tx_id = 900`;
    }),
  );
});
