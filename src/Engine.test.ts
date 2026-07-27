import { expect } from "@effect/vitest";
import { Effect, Option, Schema, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";

import { testDatabaseLayer } from "#test/database";

import { Id, collection, defineApi, defineSchema, makeEngine, mutation, query } from "./index.ts";

const appSchema = defineSchema({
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

const createCustomer = mutation({
  args: { name: Schema.String },
  handler: (context, { name }) =>
    context.db.customers.insert({
      name,
      credit: 0,
    }),
});

const createOrder = mutation({
  args: {
    customerId: Id("customers"),
    status: Schema.Literals(["open", "paid", "cancelled"]),
    total: Schema.Number,
    placedAt: Schema.Number,
  },
  handler: (context, args) => context.db.orders.insert(args),
});

const patchOrder = mutation({
  args: {
    id: Id("orders"),
    status: Schema.optional(Schema.Literals(["open", "paid", "cancelled"])),
    total: Schema.optional(Schema.Number),
    placedAt: Schema.optional(Schema.Number),
  },
  handler: (context, { id, ...partial }) => context.db.orders.patch(id, partial),
});

const replaceOrder = mutation({
  args: {
    id: Id("orders"),
    customerId: Id("customers"),
    status: Schema.Literals(["open", "paid", "cancelled"]),
    total: Schema.Number,
    placedAt: Schema.Number,
  },
  handler: (context, { id, ...document }) => context.db.orders.replace(id, document),
});

const deleteOrder = mutation({
  args: { id: Id("orders") },
  handler: (context, { id }) => context.db.orders.delete(id),
});

const openOrders = query({
  args: { customerId: Id("customers"), count: Schema.Number },
  handler: (context, { customerId, count }) =>
    context.db.orders
      .withIndex("by_customer_status", (key) =>
        key.eq("customerId", customerId).eq("status", "open"),
      )
      .order("desc")
      .take(count),
});

const appApi = defineApi({
  customers: { create: createCustomer },
  orders: {
    create: createOrder,
    patch: patchOrder,
    replace: replaceOrder,
    delete: deleteOrder,
    open: openOrders,
  },
});

testDatabaseLayer("engine", { mode: "committed" }, (it) => {
  it.effect("maintains documents, indexes, versions, and a dense journal", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngine(appSchema, appApi);
        const customer = yield* engine.mutation(createCustomer, { name: "Ada" });
        const order = yield* engine.mutation(createOrder, {
          customerId: customer,
          status: "open",
          total: 100,
          placedAt: 10,
        });

        const initial = yield* engine.query(openOrders, { customerId: customer, count: 10 });
        expect(initial.map((document) => document._id)).toEqual([order]);
        expect(initial[0]?._version).toBe(2n);

        yield* engine.mutation(patchOrder, { id: order, status: "paid" });
        expect(yield* engine.query(openOrders, { customerId: customer, count: 10 })).toEqual([]);

        yield* engine.mutation(replaceOrder, {
          id: order,
          customerId: customer,
          status: "open",
          total: 200,
          placedAt: 20,
        });
        expect(
          (yield* engine.query(openOrders, { customerId: customer, count: 10 }))[0]?.["total"],
        ).toBe(200);

        yield* engine.mutation(deleteOrder, { id: order });
        expect(yield* engine.query(openOrders, { customerId: customer, count: 10 })).toEqual([]);

        const journal = yield* engine.tail(0n);
        expect(journal.map((changeSet) => changeSet.txId)).toEqual([1n, 2n, 3n, 4n, 5n]);
        expect(journal[1]?.documents[0]?.docId).toBe(order);

        const sql = yield* SqlClient.SqlClient;
        const stale = yield* sql<{ readonly total: number }>`
          SELECT COUNT(*) AS total FROM index_entries
          WHERE doc_id = ${Buffer.from(order.replaceAll("-", ""), "hex")}
        `;
        expect(stale[0]?.total).toBe(0);
      }),
    ),
  );

  it.effect("emits precise live deltas and refills bounded results", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const engine = yield* makeEngine(appSchema, appApi);
        const customerA = yield* engine.mutation(createCustomer, { name: "A" });
        const customerB = yield* engine.mutation(createCustomer, { name: "B" });
        const oldest = yield* engine.mutation(createOrder, {
          customerId: customerA,
          status: "open",
          total: 10,
          placedAt: 1,
        });
        const middle = yield* engine.mutation(createOrder, {
          customerId: customerA,
          status: "open",
          total: 20,
          placedAt: 2,
        });
        const newest = yield* engine.mutation(createOrder, {
          customerId: customerA,
          status: "open",
          total: 30,
          placedAt: 3,
        });
        const subscription = yield* engine.subscribe(openOrders, {
          customerId: customerA,
          count: 3,
        });
        expect(subscription.initial.map((document) => document._id)).toEqual([
          newest,
          middle,
          oldest,
        ]);

        const outsider = yield* engine.mutation(createOrder, {
          customerId: customerB,
          status: "open",
          total: 99,
          placedAt: 99,
        });

        const first = yield* engine.mutation(createOrder, {
          customerId: customerA,
          status: "open",
          total: 40,
          placedAt: 4,
        });
        const inserted = yield* Stream.runHead(subscription.changes);
        expect(Option.getOrThrow(inserted).added.map((item) => item.value._id)).toEqual([first]);
        expect(Option.getOrThrow(inserted).removed.map((item) => item.id)).toEqual([oldest]);
        expect(Option.getOrThrow(inserted).txId).toBe(12n);

        yield* engine.mutation(patchOrder, { id: middle, total: 21 });
        const updated = Option.getOrThrow(yield* Stream.runHead(subscription.changes));
        expect(updated.updated.map((item) => item.id)).toEqual([middle]);

        yield* engine.mutation(createOrder, {
          customerId: customerA,
          status: "paid",
          total: 88,
          placedAt: 88,
        });
        yield* engine.mutation(deleteOrder, { id: outsider });
        yield* engine.mutation(deleteOrder, { id: newest });
        const refilled = Option.getOrThrow(yield* Stream.runHead(subscription.changes));
        expect(refilled.txId).toBe(16n);
        expect(refilled.removed.map((item) => item.id)).toEqual([newest]);
        expect(refilled.added.map((item) => item.value._id)).toEqual([oldest]);

        yield* engine.mutation(patchOrder, { id: middle, status: "paid" });
        const leftRange = Option.getOrThrow(yield* Stream.runHead(subscription.changes));
        expect(leftRange.removed.map((item) => item.id)).toEqual([middle]);

        yield* engine.mutation(patchOrder, { id: middle, status: "open" });
        const enteredRange = Option.getOrThrow(yield* Stream.runHead(subscription.changes));
        expect(enteredRange.added.map((item) => item.value._id)).toEqual([middle]);

        yield* engine.mutation(patchOrder, { id: oldest, placedAt: 5 });
        const moved = Option.getOrThrow(yield* Stream.runHead(subscription.changes));
        expect(moved.removed.map((item) => item.id)).toEqual([oldest]);
        expect(moved.added.map((item) => item.value._id)).toEqual([oldest]);
      }),
    ),
  );
});
