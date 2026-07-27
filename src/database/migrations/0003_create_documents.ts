import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE documents (
      collection_id INT UNSIGNED NOT NULL,
      doc_id BINARY(16) NOT NULL,
      version BIGINT UNSIGNED NOT NULL,
      body JSON NOT NULL,
      PRIMARY KEY (collection_id, doc_id)
    ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci
  `;
});
