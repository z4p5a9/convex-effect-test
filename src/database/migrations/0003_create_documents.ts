import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

/**
 * Current state only; there is no history in the document table.
 *
 * `version` is the transaction that last wrote the row — the unit of change
 * detection for subscriptions and, later, the comparison value for optimistic
 * validation.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE documents (
      collection_id INT UNSIGNED    NOT NULL,
      doc_id        BINARY(16)      NOT NULL,
      version       BIGINT UNSIGNED NOT NULL,
      body          JSON            NOT NULL,

      PRIMARY KEY (collection_id, doc_id)
    ) ENGINE = InnoDB
  `;
});
