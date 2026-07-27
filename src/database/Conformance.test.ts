import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { expect } from "vitest";

import { testDatabaseLayer } from "#test/database";

type JsonRow = {
  readonly body: Readonly<{ large: number; fraction: number }>;
};

type BigintRow = {
  readonly value: number | string;
};

type BinaryRow = {
  readonly value: Uint8Array;
};

type ExplainRow = {
  readonly key: string;
  readonly type: string;
};

testDatabaseLayer("MySQL conformance", { mode: "committed" }, (it) => {
  it.effect("preserves JSON numbers and binary document ids", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const id = Buffer.from("00112233445566778899aabbccddeeff", "hex");
      yield* sql`
        INSERT INTO documents (collection_id, doc_id, version, body)
        VALUES (1, ${id}, 1, ${'{"large":1748001234567,"fraction":0.1}'})
      `;

      const json = yield* sql<JsonRow>`SELECT body FROM documents`;
      expect(json[0]?.body).toEqual({ large: 1_748_001_234_567, fraction: 0.1 });

      const binary = yield* sql<BinaryRow>`SELECT doc_id AS value FROM documents`;
      expect(Buffer.from(binary[0]?.value ?? new Uint8Array()).equals(id)).toBe(true);
    }),
  );

  it.effect("returns safe BIGINT values exactly and large ones as strings", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const maximum = "18446744073709551615";
      const safe = yield* sql.unsafe<BigintRow>(
        "SELECT CAST(? AS UNSIGNED) AS value",
        [1_748_001_234_567],
      );
      const large = yield* sql.unsafe<BigintRow>(`SELECT CAST('${maximum}' AS UNSIGNED) AS value`);
      expect(safe[0]?.value).toBe(1_748_001_234_567);
      expect(large[0]?.value).toBe(maximum);
    }),
  );

  it.effect("orders VARBINARY keys bytewise without trimming trailing zeroes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const entries = [
        Buffer.from("306100", "hex"),
        Buffer.from("306100ff6200", "hex"),
        Buffer.from("30616200", "hex"),
      ];
      for (const [index, key] of entries.entries()) {
        const id = Buffer.alloc(16);
        id.writeUInt32BE(index + 1, 12);
        yield* sql`
          INSERT INTO index_entries (index_id, key_bytes, doc_id, version)
          VALUES (1, ${key}, ${id}, 1)
        `;
      }
      const ordered = yield* sql<BinaryRow>`
        SELECT key_bytes AS value
        FROM index_entries
        WHERE index_id = 1
        ORDER BY key_bytes
      `;
      expect(ordered.map((row) => Buffer.from(row.value).toString("hex"))).toEqual([
        "306100",
        "306100ff6200",
        "30616200",
      ]);
    }),
  );

  it.effect("uses the clustered primary key for an index range", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const explained = yield* sql.unsafe<ExplainRow>(
        `EXPLAIN SELECT doc_id FROM index_entries
         WHERE index_id = ? AND key_bytes >= ? AND key_bytes < ?`,
        [1, Buffer.from("30", "hex"), Buffer.from("31", "hex")],
      );
      expect(explained[0]?.key).toBe("PRIMARY");
      expect(explained[0]?.type).toBe("range");
    }),
  );

  it.effect("makes a committed write visible to a subsequent pooled transaction", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.withTransaction(
        sql`
          INSERT INTO journal
            (tx_id, tx_time, mutation_name, mutation_version, change_set)
          VALUES (1, 1, 'test', 1, ${Buffer.from("{}")})
        `,
      );
      const rows = yield* sql<BigintRow>`SELECT MAX(tx_id) AS value FROM journal`;
      expect(rows[0]?.value).toBe(1);
    }),
  );
});
