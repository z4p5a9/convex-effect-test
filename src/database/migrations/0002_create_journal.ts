import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE journal (
      tx_id BIGINT UNSIGNED NOT NULL,
      tx_time BIGINT NOT NULL,
      mutation_name VARBINARY(128) NOT NULL,
      mutation_version INT UNSIGNED NOT NULL,
      actor_id VARBINARY(64) NULL,
      request_id BINARY(16) NULL,
      change_set LONGBLOB NOT NULL,
      PRIMARY KEY (tx_id)
    ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_ai_ci
  `;
});
