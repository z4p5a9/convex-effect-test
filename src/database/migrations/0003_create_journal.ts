import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

// `tx_id` is assigned explicitly by the committer, never AUTO_INCREMENT:
// AUTO_INCREMENT assigns before commit, so a later transaction can become
// visible first and journal consumers would skip rows permanently.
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
    ) ENGINE=InnoDB
  `;
});
