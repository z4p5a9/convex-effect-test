/**
 * Shared fixture for the acceptance tests: the example schema from PLAN.md
 * §3.3 plus the queries and mutations §8 exercises.
 */
import { Data, Effect, Queue, Schema, type Scope, Stream } from "effect";
import type { SqlClient } from "effect/unstable/sql";

import type { ResultDelta } from "#src/engine/Diff";
import { makeEngine, type Engine, type Subscription } from "#src/engine/Engine";
import { defineApi, functionsFor } from "#src/engine/Functions";
import { collection, defineSchema, Id } from "#src/engine/SchemaDef";

export const schema = defineSchema({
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

export type TestSchema = typeof schema;

const { query, mutation } = functionsFor(schema);

export const createCustomer = mutation({
  args: { name: Schema.NonEmptyString, credit: Schema.Number },
  handler: (ctx, { name, credit }) => ctx.db.customers.insert({ name, credit }),
});

export const placeOrder = mutation({
  args: { customerId: Id("customers"), total: Schema.Number },
  handler: (ctx, { customerId, total }) =>
    ctx.db.orders.insert({ customerId, status: "open", total, placedAt: ctx.now }),
});

/** Like `placeOrder` but with an explicit `placedAt`, so ordering tests are deterministic. */
export const placeOrderAt = mutation({
  args: {
    customerId: Id("customers"),
    total: Schema.Number,
    placedAt: Schema.Number,
    status: Schema.Literals(["open", "paid", "cancelled"]),
  },
  handler: (ctx, { customerId, total, placedAt, status }) =>
    ctx.db.orders.insert({ customerId, status, total, placedAt }),
});

export const setOrderStatus = mutation({
  args: { orderId: Id("orders"), status: Schema.Literals(["open", "paid", "cancelled"]) },
  handler: (ctx, { orderId, status }) => ctx.db.orders.patch(orderId, { status }),
});

export const setOrderTotal = mutation({
  args: { orderId: Id("orders"), total: Schema.Number },
  handler: (ctx, { orderId, total }) => ctx.db.orders.patch(orderId, { total }),
});

export const setOrderPlacedAt = mutation({
  args: { orderId: Id("orders"), placedAt: Schema.Number },
  handler: (ctx, { orderId, placedAt }) => ctx.db.orders.patch(orderId, { placedAt }),
});

export const replaceOrder = mutation({
  args: {
    orderId: Id("orders"),
    customerId: Id("customers"),
    status: Schema.Literals(["open", "paid", "cancelled"]),
    total: Schema.Number,
    placedAt: Schema.Number,
  },
  handler: (ctx, { orderId, ...doc }) => ctx.db.orders.replace(orderId, doc),
});

export const deleteOrder = mutation({
  args: { orderId: Id("orders") },
  handler: (ctx, { orderId }) => ctx.db.orders.delete(orderId),
});

/** A mutation that writes and then fails: §8.4 requires it to leave nothing behind. */
export const failingOrder = mutation({
  args: { customerId: Id("customers") },
  handler: (ctx, { customerId }) =>
    Effect.gen(function* () {
      yield* ctx.db.orders.insert({ customerId, status: "open", total: 1, placedAt: ctx.now });
      return yield* Effect.fail(new IntentionalFailure());
    }),
});

export class IntentionalFailure extends Data.TaggedError("IntentionalFailure") {}

/** The subscription under test in §8.6–8.8: customer's open orders, newest first, take(3). */
export const openOrders = query({
  args: { customerId: Id("customers") },
  handler: (ctx, { customerId }) =>
    ctx.db.orders
      .withIndex("by_customer_status", (k) => k.eq("customerId", customerId).eq("status", "open"))
      .order("desc")
      .take(3),
});

export const openOrdersFrom = query({
  args: { customerId: Id("customers"), from: Schema.Number },
  handler: (ctx, { customerId, from }) =>
    ctx.db.orders
      .withIndex("by_customer_status", (k) =>
        k.eq("customerId", customerId).eq("status", "open").gte("placedAt", from),
      )
      .take(10),
});

export const openOrdersBefore = query({
  args: { customerId: Id("customers"), before: Schema.Number },
  handler: (ctx, { customerId, before }) =>
    ctx.db.orders
      .withIndex("by_customer_status", (k) =>
        k.eq("customerId", customerId).eq("status", "open").lt("placedAt", before),
      )
      .take(10),
});

export const openOrdersAsc = query({
  args: { customerId: Id("customers") },
  handler: (ctx, { customerId }) =>
    ctx.db.orders
      .withIndex("by_customer_status", (k) => k.eq("customerId", customerId).eq("status", "open"))
      .take(10),
});

export const firstOpenOrder = query({
  args: { customerId: Id("customers") },
  handler: (ctx, { customerId }) =>
    ctx.db.orders.withIndex("by_customer_status", (k) =>
      k.eq("customerId", customerId).eq("status", "open"),
    ).first,
});

export const getCustomer = query({
  args: { customerId: Id("customers") },
  handler: (ctx, { customerId }) => ctx.db.customers.get(customerId),
});

export const api = defineApi({
  customers: { createCustomer, getCustomer },
  orders: {
    placeOrder,
    placeOrderAt,
    setOrderStatus,
    setOrderTotal,
    setOrderPlacedAt,
    replaceOrder,
    deleteOrder,
    failingOrder,
    openOrders,
    openOrdersFrom,
    openOrdersBefore,
    openOrdersAsc,
    firstOpenOrder,
  },
});

/** Builds an engine for one test, closing its scope (and tail fiber) at the end. */
export const withEngine = <A, E>(
  run: (engine: Engine<TestSchema>) => Effect.Effect<A, E, Scope.Scope | SqlClient.SqlClient>,
): Effect.Effect<A, E, SqlClient.SqlClient> =>
  Effect.scoped(
    Effect.gen(function* () {
      const engine = yield* Effect.orDie(makeEngine({ schema, api }));
      return yield* run(engine);
    }),
  );

/**
 * Collects a subscription's deltas into a queue the test can block on.
 * Waiting on the queue suspends the test fiber, which lets the engine's tail
 * fiber run — no sleeping, no clocks.
 */
export const collectDeltas = Effect.fnUntraced(function* <A>(subscription: Subscription<A>) {
  const deltas = yield* Queue.make<ResultDelta<A>>();
  yield* Effect.forkScoped(
    Stream.runForEach(subscription.changes, (delta) => Queue.offer(deltas, delta)),
  );
  return deltas;
});
