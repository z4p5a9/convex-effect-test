/**
 * Catalog bootstrap: stable entity ids across startups, insertion of missing
 * entries, and the startup refusal on a changed definition.
 */
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { bootstrapCatalog } from "#src/engine/Catalog";
import { CatalogMismatch } from "#src/engine/Errors";
import { must } from "#src/engine/internal";
import { collection, defineSchema, Id } from "#src/engine/SchemaDef";
import { testDatabaseLayer } from "#test/database";

const byNumber = (a: number, b: number) => a - b;

const baseSchema = defineSchema({
  customers: collection({
    name: Schema.NonEmptyString,
    credit: Schema.Number,
  }).index("by_name", ["name"]),

  orders: collection({
    customerId: Id("customers"),
    status: Schema.Literals(["open", "paid", "cancelled"]),
    total: Schema.Number,
    placedAt: Schema.Number,
  })
    .index("by_customer_status", ["customerId", "status", "placedAt"])
    .index("by_status", ["status", "placedAt"]),
});

testDatabaseLayer("catalog bootstrap", (it) => {
  it.effect("assigns ids, including the implicit primary index", () =>
    Effect.gen(function* () {
      const meta = yield* bootstrapCatalog(baseSchema);

      const customers = must(meta.collections.get("customers"));
      const orders = must(meta.collections.get("orders"));

      expect(customers.id).not.toBe(orders.id);
      expect(customers.indexes.map((index) => index.name)).toEqual(["by_id", "by_name"]);
      expect(orders.indexes.map((index) => index.name)).toEqual([
        "by_id",
        "by_customer_status",
        "by_status",
      ]);

      // Id-typed columns are tracked so index keys encode them as ids.
      const byCustomer = must(orders.indexesByName.get("by_customer_status"));
      expect(byCustomer.columnKinds).toEqual(["id", "value", "value"]);
      expect(must(orders.indexesByName.get("by_id")).columnKinds).toEqual(["id"]);

      const indexIds = [...meta.indexesById.keys()];
      expect(new Set(indexIds).size).toBe(indexIds.length);
    }),
  );

  it.effect("is stable across a second startup", () =>
    Effect.gen(function* () {
      const first = yield* bootstrapCatalog(baseSchema);
      const second = yield* bootstrapCatalog(baseSchema);

      expect(must(second.collections.get("orders")).id).toBe(
        must(first.collections.get("orders")).id,
      );
      expect([...second.indexesById.keys()].toSorted(byNumber)).toEqual(
        [...first.indexesById.keys()].toSorted(byNumber),
      );
    }),
  );

  it.effect("assigns fresh ids to additions while keeping existing ones", () =>
    Effect.gen(function* () {
      const before = yield* bootstrapCatalog(baseSchema);

      const grown = defineSchema({
        ...baseSchema.collections,
        invoices: collection({ total: Schema.Number }).index("by_total", ["total"]),
      });
      const after = yield* bootstrapCatalog(grown);

      expect(must(after.collections.get("orders")).id).toBe(
        must(before.collections.get("orders")).id,
      );
      expect(must(after.collections.get("invoices")).id).not.toBe(undefined);
      const existingIds = new Set(before.collectionsById.keys());
      expect(existingIds.has(must(after.collections.get("invoices")).id)).toBe(false);
    }),
  );

  it.effect("fails startup when a stored definition differs, naming the entity", () =>
    Effect.gen(function* () {
      yield* bootstrapCatalog(baseSchema);

      const changed = defineSchema({
        ...baseSchema.collections,
        orders: collection({
          customerId: Id("customers"),
          status: Schema.Literals(["open", "paid", "cancelled"]),
          total: Schema.Number,
          placedAt: Schema.Number,
        }).index("by_customer_status", ["customerId", "placedAt"]),
      });

      const result = yield* Effect.flip(bootstrapCatalog(changed));

      expect(result).toBeInstanceOf(CatalogMismatch);
      expect(result).toMatchObject({ kind: "index", name: "orders.by_customer_status" });
    }),
  );
});
