import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

/**
 * Maps names to the stable numeric ids used in every other table.
 *
 * The engine tables follow §3.2 of `PLAN.md` verbatim rather than the naming
 * conventions in this directory's README: their shape is part of the storage
 * design and is quoted in the plan as DDL.
 */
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
    ) ENGINE = InnoDB
  `;
});
