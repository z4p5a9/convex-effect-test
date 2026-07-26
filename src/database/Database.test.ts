/**
 * Starter test against the placeholder `example` table. It exists to prove the
 * database and test harness work end to end; replace it once the engine has
 * real tables and real behavior to assert.
 *
 * Both tests write the same primary key and the same unique name into the same
 * database. The second only succeeds if the first one's row was rolled back,
 * which is what makes it a check on per-test isolation rather than a duplicate.
 */
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { expect } from "vitest";

import { testDatabaseLayer } from "#test/database";

const ExamplePayload = Schema.Struct({ note: Schema.String });

const encodePayload = Schema.encodeSync(Schema.fromJsonString(ExamplePayload));

const decodeOneExample = Schema.decodeUnknownEffect(
  Schema.Tuple([
    Schema.Struct({
      exampleId: Schema.String,
      name: Schema.String,
      payload: ExamplePayload,
      createdAt: Schema.Date,
    }),
  ]),
);

const decodeCount = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ total: Schema.Finite })]),
);

testDatabaseLayer("database", (it) => {
  it.effect("migrations produce a table that stores and returns a row", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`
        INSERT INTO example
        ${sql.insert({
          exampleId: "00000000-0000-7000-8000-000000000001",
          name: "contested",
          payload: encodePayload({ note: "hello" }),
        })}
      `;

      const [row] = yield* decodeOneExample(yield* sql`SELECT * FROM example`);

      expect(row).toMatchObject({
        exampleId: "00000000-0000-7000-8000-000000000001",
        name: "contested",
        payload: { note: "hello" },
      });
      expect(row.createdAt).toBeInstanceOf(Date);
    }),
  );

  it.effect("starts from a database without the previous test's row", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`
        INSERT INTO example
        ${sql.insert({
          exampleId: "00000000-0000-7000-8000-000000000001",
          name: "contested",
          payload: encodePayload({ note: "hello again" }),
        })}
      `;

      const [counted] = yield* decodeCount(yield* sql`SELECT COUNT(*) AS total FROM example`);

      expect(counted.total).toBe(1);
    }),
  );
});
