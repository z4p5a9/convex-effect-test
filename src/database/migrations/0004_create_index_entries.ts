import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

/**
 * Materialized index entries, keyed by order-preserving byte strings.
 *
 * The clustered primary key makes a range scan over `(index_id, key_bytes)` a
 * contiguous read. `version` is carried redundantly so a subscription can
 * detect that a row in range changed without joining to `documents`.
 *
 * `ROW_FORMAT = DYNAMIC` is explicit: the primary key is 1044 bytes, which fits
 * InnoDB's 3072-byte limit under `DYNAMIC` and not the 767-byte limit a
 * differently configured server applies.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE index_entries (
      index_id   INT UNSIGNED    NOT NULL,
      key_bytes  VARBINARY(1024) NOT NULL,
      doc_id     BINARY(16)      NOT NULL,
      version    BIGINT UNSIGNED NOT NULL,

      PRIMARY KEY (index_id, key_bytes, doc_id)
    ) ENGINE = InnoDB ROW_FORMAT = DYNAMIC
  `;
});
