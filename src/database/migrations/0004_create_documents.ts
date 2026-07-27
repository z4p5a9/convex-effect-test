import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

// Current state only — history lives in the journal. `version` is the tx_id
// that last wrote the row. `body` as JSON is provisional; the conformance
// suite (§6.2) is what decides it stays.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE documents (
      collection_id INT UNSIGNED    NOT NULL,
      doc_id        BINARY(16)      NOT NULL,
      version       BIGINT UNSIGNED NOT NULL,
      body          JSON            NOT NULL,
      PRIMARY KEY (collection_id, doc_id)
    ) ENGINE=InnoDB
  `;
});
