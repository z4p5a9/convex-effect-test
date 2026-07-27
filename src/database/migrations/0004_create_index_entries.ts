import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE index_entries (
      index_id INT UNSIGNED NOT NULL,
      key_bytes VARBINARY(1024) NOT NULL,
      doc_id BINARY(16) NOT NULL,
      version BIGINT UNSIGNED NOT NULL,
      PRIMARY KEY (index_id, key_bytes, doc_id)
    ) ENGINE = InnoDB ROW_FORMAT = DYNAMIC
  `;
});
