import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

// The clustered primary key makes a range scan over (index_id, key_bytes) a
// contiguous read. ROW_FORMAT=DYNAMIC keeps the 1024-byte key within the
// 3072-byte index key limit on default 16K pages.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE index_entries (
      index_id   INT UNSIGNED    NOT NULL,
      key_bytes  VARBINARY(1024) NOT NULL,
      doc_id     BINARY(16)      NOT NULL,
      version    BIGINT UNSIGNED NOT NULL,
      PRIMARY KEY (index_id, key_bytes, doc_id)
    ) ENGINE=InnoDB ROW_FORMAT=DYNAMIC
  `;
});
