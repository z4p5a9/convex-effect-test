import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

/**
 * One row per committed transaction.
 *
 * `tx_id` is assigned explicitly by the committer and is never an
 * `AUTO_INCREMENT`: auto-increment assigns before commit, so transaction 7 can
 * become visible while 6 is still in flight, and a consumer reading
 * `WHERE tx_id > checkpoint ORDER BY tx_id` would skip 6 permanently.
 *
 * `actor_id` and `request_id` are always null in the MVP. The columns exist
 * because adding them later is a migration and adding them now is free.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE journal (
      tx_id            BIGINT UNSIGNED NOT NULL,
      tx_time          BIGINT          NOT NULL,
      mutation_name    VARBINARY(128)  NOT NULL,
      mutation_version INT UNSIGNED    NOT NULL,
      actor_id         VARBINARY(64)   NULL,
      request_id       BINARY(16)      NULL,
      change_set       LONGBLOB        NOT NULL,

      PRIMARY KEY (tx_id)
    ) ENGINE = InnoDB
  `;
});
