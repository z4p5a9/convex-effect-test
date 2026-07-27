import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

// Engine tables follow PLAN.md §3.2 verbatim, including the plural names the
// storage design freezes, rather than the singular convention used elsewhere.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE catalog (
      kind        ENUM('collection','index','aggregate') NOT NULL,
      entity_id   INT UNSIGNED NOT NULL,
      name        VARBINARY(128) NOT NULL,
      parent_id   INT UNSIGNED NULL,
      definition  JSON NOT NULL,
      state       ENUM('building','available','dropping') NOT NULL,
      created_tx  BIGINT UNSIGNED NOT NULL,
      PRIMARY KEY (kind, entity_id),
      UNIQUE KEY by_name (kind, name)
    ) ENGINE=InnoDB
  `;
});
