/**
 * Catalog bootstrap (§3.2, §4.2).
 *
 * Stable entity ids, and a startup refusal when a stored definition disagrees
 * with the code.
 */
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { expect } from "vitest";

import * as Catalog from "#src/engine/Catalog";
import type { CollectionSpec } from "#src/engine/Definition";
import { collection, defineSchema, Id, idColumn, primaryIndexName } from "#src/engine/Definition";
import { raw } from "#src/engine/Sql";
import { testDatabaseLayer } from "#test/database";

const original = defineSchema({
  customers: collection({ name: Schema.String, credit: Schema.Number }).index("by_name", ["name"]),
  orders: collection({
    customerId: Id("customers"),
    status: Schema.Literals(["open", "paid"]),
  }).index("by_status", ["status"]),
});

const bootstrap = Effect.fnUntraced(function* (target: {
  readonly specs: ReadonlyArray<CollectionSpec>;
}) {
  const sql = raw(yield* SqlClient.SqlClient);
  return yield* Catalog.bootstrap({ sql, specs: target.specs, createdTx: 0n });
});

testDatabaseLayer("Catalog", (it) => {
  it.effect("assigns an id to every collection and index, including the implicit one", () =>
    Effect.gen(function* () {
      const catalog = yield* bootstrap(original);

      const customers = catalog.byName.get("customers");
      const orders = catalog.byName.get("orders");

      expect(customers?.collectionId).toBe(1);
      expect(orders?.collectionId).toBe(2);

      // Every collection has an implicit primary index on [_id], so `get` is a
      // width-one range.
      expect([...(customers?.indexesByName.keys() ?? [])]).toEqual([primaryIndexName, "by_name"]);
      expect([...(orders?.indexesByName.keys() ?? [])]).toEqual([primaryIndexName, "by_status"]);

      const ids = catalog.collections.flatMap((entry) =>
        entry.indexes.map((index) => index.indexId),
      );
      expect(ids).toEqual([1, 2, 3, 4]);
      expect(new Set(ids).size).toBe(ids.length);
    }),
  );

  it.effect("knows which columns are ids and which are not", () =>
    Effect.gen(function* () {
      const catalog = yield* bootstrap(original);
      const orders = catalog.byName.get("orders");

      expect(orders?.indexesByName.get(primaryIndexName)?.kinds).toEqual(["id"]);
      expect(orders?.indexesByName.get("by_status")?.kinds).toEqual(["auto"]);
    }),
  );

  it.effect("reuses the ids it already assigned", () =>
    Effect.gen(function* () {
      const first = yield* bootstrap(original);
      const second = yield* bootstrap(original);

      expect(second.byName.get("orders")?.collectionId).toBe(
        first.byName.get("orders")?.collectionId,
      );
      expect(second.byName.get("orders")?.indexesByName.get("by_status")?.indexId).toBe(
        first.byName.get("orders")?.indexesByName.get("by_status")?.indexId,
      );

      const sql = raw(yield* SqlClient.SqlClient);
      const rows = yield* sql`SELECT COUNT(*) AS total FROM catalog`;
      expect(rows[0]).toMatchObject({ total: 6 });
    }),
  );

  it.effect("refuses to start when a collection gained a field", () =>
    Effect.gen(function* () {
      yield* bootstrap(original);

      const changed = defineSchema({
        customers: collection({
          name: Schema.String,
          credit: Schema.Number,
          tier: Schema.String,
        }).index("by_name", ["name"]),
        orders: original.collections.orders,
      });

      const error = yield* Effect.flip(bootstrap(changed));

      expect(error._tag).toBe("CatalogMismatch");
      expect(error.message).toContain("customers");
    }),
  );

  it.effect("refuses to start when an index gained a column", () =>
    Effect.gen(function* () {
      yield* bootstrap(original);

      const changed = defineSchema({
        customers: original.collections.customers,
        orders: collection({
          customerId: Id("customers"),
          status: Schema.Literals(["open", "paid"]),
        }).index("by_status", ["status", "customerId"]),
      });

      const error = yield* Effect.flip(bootstrap(changed));

      expect(error._tag).toBe("CatalogMismatch");
      expect(error.message).toContain("orders.by_status");
    }),
  );

  it.effect("refuses an index on a field the collection does not have", () =>
    Effect.gen(function* () {
      // `collection(...).index(...)` will not typecheck with an unknown column,
      // so the spec is built directly: this is the backstop for a caller
      // reaching the engine from JavaScript.
      const invalid = {
        specs: [
          {
            name: "orders",
            fields: { customerId: Id("customers"), status: Schema.Literals(["open", "paid"]) },
            indexes: [
              { collection: "orders", name: primaryIndexName, columns: [idColumn], unique: true },
              { collection: "orders", name: "by_missing", columns: ["placedAt"], unique: false },
            ],
          },
        ],
      };

      const error = yield* Effect.flip(bootstrap(invalid));

      expect(error._tag).toBe("SchemaInvalid");
      expect(error.message).toContain("placedAt");
    }),
  );
});

/**
 * The storage check refuses to start rather than failing on the first long key
 * in production. Dropping a table is DDL, so this needs its own committed suite.
 */
testDatabaseLayer("Catalog, committed", { mode: "committed" }, (it) => {
  const createIndexEntries = Effect.fnUntraced(function* () {
    const sql = raw(yield* SqlClient.SqlClient);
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

  it.effect("refuses to start when an engine table is missing", () =>
    Effect.gen(function* () {
      const sql = raw(yield* SqlClient.SqlClient);

      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* sql`DROP TABLE index_entries`;

          const error = yield* Effect.flip(bootstrap(original));

          expect(error._tag).toBe("StorageIncompatible");
          expect(error.message).toContain("index_entries");
          expect(error.message).toContain("migrations");
        }),
        Effect.orDie(Effect.ignore(createIndexEntries()).pipe(Effect.andThen(cleanCatalog))),
      );
    }),
  );
});

const cleanCatalog = Effect.gen(function* () {
  const sql = raw(yield* SqlClient.SqlClient);
  yield* sql`DELETE FROM catalog`;
});
