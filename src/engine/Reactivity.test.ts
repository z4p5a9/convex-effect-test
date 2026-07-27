/**
 * Reactivity: positive (§8.6), negative (§8.7), under `take` (§8.8), and
 * lifecycle (§8.9).
 *
 * The negative cases are what distinguish precise range matching from
 * invalidating everything on every write, which would pass every positive case.
 * Re-execution against unchanged data produces an empty delta and so emits
 * nothing either way — so each negative case asserts that the query was *not
 * re-executed*, which only precise matching achieves.
 */
import { Effect, Queue, Schema } from "effect";
import { expect } from "vitest";

import type { Id } from "#src/engine/Definition";
import * as Engine from "#src/engine/Engine";
import type { Subscription } from "#src/engine/Subscriptions";
import { api, schema } from "#src/example/schema";
import { testDatabaseLayer } from "#test/database";

const openOrdersBefore = schema.query({
  args: { customerId: schema.collections.orders.fields.customerId, before: Schema.Number },
  handler: (ctx, args) =>
    ctx.db.orders
      .withIndex("by_customer_status", (k) =>
        k.eq("customerId", args.customerId).eq("status", "open").lt("placedAt", args.before),
      )
      .take(10),
});

const openOrdersUpTo = schema.query({
  args: { customerId: schema.collections.orders.fields.customerId, upTo: Schema.Number },
  handler: (ctx, args) =>
    ctx.db.orders
      .withIndex("by_customer_status", (k) =>
        k.eq("customerId", args.customerId).eq("status", "open").lte("placedAt", args.upTo),
      )
      .take(10),
});

type Order = { readonly _id: Id<"orders">; readonly placedAt: number; readonly total: number };

/** Every delta buffered so far. Deltas are queued before `settled` resolves. */
const drain = <A>(subscription: Subscription<A>) => Queue.clear(subscription.deltas);

const setup = Effect.gen(function* () {
  const engine = yield* Engine.make(schema);

  const alice = yield* engine.mutation(api.customers.addCustomer, { name: "Alice", credit: 10 });
  const bob = yield* engine.mutation(api.customers.addCustomer, { name: "Bob", credit: 10 });

  const place = (customerId: Id<"customers">, placedAt: number) =>
    engine.mutation(api.orders.placeOrder, { customerId, total: placedAt, placedAt });

  const settle = <A, E>(effect: Effect.Effect<A, E>) => Effect.tap(effect, () => engine.settled);

  return { engine, alice, bob, place, settle };
});

testDatabaseLayer("Reactivity", (it) => {
  // -----------------------------------------------------------------------------------
  // §8.6 positive
  // -----------------------------------------------------------------------------------

  it.effect("reports an insertion into the range as one addition", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;
      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });

      expect(live.initial).toEqual([]);

      const id = yield* settle(place(alice, 100));
      const [delta, ...rest] = yield* drain(live);

      expect(rest).toEqual([]);
      expect(delta?.added).toHaveLength(1);
      expect(delta?.added[0]?.at).toBe(0);
      expect(delta?.added[0]?.value._id).toBe(id);
      expect(delta?.removed).toEqual([]);
      expect(delta?.updated).toEqual([]);
    }),
  );

  it.effect("reports a change to an unindexed field as one update at the same position", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;
      const id = yield* place(alice, 100);
      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });

      yield* settle(engine.mutation(api.orders.setOrderTotal, { id, total: 999 }));
      const [delta] = yield* drain(live);

      expect(delta?.updated).toHaveLength(1);
      expect(delta?.updated[0]?.at).toBe(0);
      expect(delta?.updated[0]?.value.total).toBe(999);
      expect(delta?.added).toEqual([]);
      expect(delta?.removed).toEqual([]);
    }),
  );

  it.effect("reports a document leaving the range as one removal", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;
      const id = yield* place(alice, 100);
      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });

      yield* settle(engine.mutation(api.orders.setOrderStatus, { id, status: "paid" }));
      const [delta] = yield* drain(live);

      expect(delta?.removed).toEqual([{ at: 0, id }]);
      expect(delta?.added).toEqual([]);
    }),
  );

  it.effect("reports a document entering the range as one addition", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;
      const id = yield* place(alice, 100);
      yield* engine.mutation(api.orders.setOrderStatus, { id, status: "paid" });

      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });
      expect(live.initial).toEqual([]);

      yield* settle(engine.mutation(api.orders.setOrderStatus, { id, status: "open" }));
      const [delta] = yield* drain(live);

      expect(delta?.added).toHaveLength(1);
      expect(delta?.added[0]?.value._id).toBe(id);
      expect(delta?.removed).toEqual([]);
    }),
  );

  it.effect("reports a move within the range as a removal and an addition", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;

      yield* place(alice, 300);
      yield* place(alice, 200);
      const last = yield* place(alice, 100);

      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });
      expect(live.initial.map((order: Order) => order.placedAt)).toEqual([300, 200, 100]);

      // Move the last order between the first two.
      yield* settle(engine.mutation(api.orders.setOrderPlacedAt, { id: last, placedAt: 250 }));
      const [delta] = yield* drain(live);

      expect(delta?.removed).toHaveLength(1);
      expect(delta?.added).toHaveLength(1);
      expect(delta?.removed[0]?.at).not.toBe(delta?.added[0]?.at);

      const after = yield* engine.query(api.orders.openOrders, { customerId: alice });
      expect(after.map((order) => order.placedAt)).toEqual([300, 250, 200]);
    }),
  );

  it.effect("reports a deletion from the result as one removal", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;
      yield* place(alice, 200);
      const id = yield* place(alice, 100);

      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });

      yield* settle(engine.mutation(api.orders.deleteOrder, { id }));
      const [delta] = yield* drain(live);

      expect(delta?.removed).toEqual([{ at: 1, id }]);
      expect(delta?.added).toEqual([]);
    }),
  );

  // -----------------------------------------------------------------------------------
  // §8.7 negative
  // -----------------------------------------------------------------------------------

  it.effect("ignores an insertion for another customer", () =>
    Effect.gen(function* () {
      const { alice, bob, engine, place, settle } = yield* setup;
      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });

      yield* settle(place(bob, 100));

      expect(yield* drain(live)).toEqual([]);
      expect(yield* live.reexecutions).toBe(0);
    }),
  );

  it.effect("ignores an insertion whose status is outside the range", () =>
    Effect.gen(function* () {
      const { alice, engine, settle } = yield* setup;
      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });

      // Same customer, same index, key outside the range.
      yield* settle(
        engine.mutation(api.orders.recordOrder, {
          customerId: alice,
          status: "paid",
          total: 1,
          placedAt: 100,
        }),
      );

      expect(yield* drain(live)).toEqual([]);
      expect(yield* live.reexecutions).toBe(0);
    }),
  );

  it.effect("ignores a deletion of a document that was never in the result", () =>
    Effect.gen(function* () {
      const { alice, bob, engine, place, settle } = yield* setup;
      const other = yield* place(bob, 100);

      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });

      yield* settle(engine.mutation(api.orders.deleteOrder, { id: other }));

      expect(yield* drain(live)).toEqual([]);
      expect(yield* live.reexecutions).toBe(0);
    }),
  );

  it.effect("ignores a row whose key is exactly the excluded upper bound", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;
      yield* place(alice, 100);

      // `lt` excludes 200; `lte` includes it. Same data, one boundary apart.
      const excluding = yield* engine.subscribe(openOrdersBefore, {
        customerId: alice,
        before: 200,
      });
      const including = yield* engine.subscribe(openOrdersUpTo, { customerId: alice, upTo: 200 });

      yield* settle(place(alice, 200));

      expect(yield* drain(excluding)).toEqual([]);
      expect(yield* excluding.reexecutions).toBe(0);

      const [delta] = yield* drain(including);
      expect(delta?.added).toHaveLength(1);
    }),
  );

  // -----------------------------------------------------------------------------------
  // §8.8 under take
  // -----------------------------------------------------------------------------------

  it.effect("charges a head insertion under the limit as one addition and one removal", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;

      yield* place(alice, 100);
      yield* place(alice, 200);
      yield* place(alice, 300);

      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });
      expect(live.initial.map((order: Order) => order.placedAt)).toEqual([300, 200, 100]);

      // A fourth that sorts first: only one document changed, but the page moved.
      yield* settle(place(alice, 400));
      const [delta] = yield* drain(live);

      expect(delta?.added).toHaveLength(1);
      expect(delta?.added[0]?.at).toBe(0);
      expect(delta?.added[0]?.value.placedAt).toBe(400);
      expect(delta?.removed).toHaveLength(1);
      expect(delta?.removed[0]?.at).toBe(2);
      expect(delta?.updated).toEqual([]);
    }),
  );

  it.effect("refills the page from beyond the limit when a row leaves it", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;

      yield* place(alice, 100);
      const middle = yield* place(alice, 300);
      yield* place(alice, 200);
      yield* place(alice, 400);

      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });
      expect(live.initial.map((order: Order) => order.placedAt)).toEqual([400, 300, 200]);

      // Deleting one of the three pulls the fourth — which was never in the
      // result — into the page.
      yield* settle(engine.mutation(api.orders.deleteOrder, { id: middle }));
      const [delta] = yield* drain(live);

      expect(delta?.removed).toEqual([{ at: 1, id: middle }]);
      expect(delta?.added).toHaveLength(1);
      expect(delta?.added[0]?.at).toBe(2);
      expect(delta?.added[0]?.value.placedAt).toBe(100);
    }),
  );

  // -----------------------------------------------------------------------------------
  // point reads
  // -----------------------------------------------------------------------------------

  it.effect("matches a document a query fetched by id, and nothing else", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;
      const watched = yield* place(alice, 100);
      const other = yield* place(alice, 200);

      // This query records a point read and no range at all.
      const live = yield* engine.subscribe(api.orders.orderById, { id: watched });
      expect(live.initial).toHaveLength(1);

      yield* settle(engine.mutation(api.orders.setOrderTotal, { id: other, total: 5 }));
      expect(yield* drain(live)).toEqual([]);
      expect(yield* live.reexecutions).toBe(0);

      yield* settle(engine.mutation(api.orders.setOrderTotal, { id: watched, total: 5 }));
      const [delta] = yield* drain(live);
      expect(delta?.updated).toHaveLength(1);

      yield* settle(engine.mutation(api.orders.deleteOrder, { id: watched }));
      const [removal] = yield* drain(live);
      expect(removal?.removed).toEqual([{ at: 0, id: watched }]);
    }),
  );

  // -----------------------------------------------------------------------------------
  // §8.9 lifecycle
  // -----------------------------------------------------------------------------------

  it.effect("stops delivering once the subscription's scope ends", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;

      // The subscription outlives its scope as a value; what ends is delivery.
      const ended = yield* Effect.scoped(
        Effect.gen(function* () {
          const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });
          yield* settle(place(alice, 100));
          expect(yield* drain(live)).toHaveLength(1);
          return live;
        }),
      );

      const before = yield* ended.reexecutions;
      yield* settle(place(alice, 200));

      expect(yield* ended.reexecutions).toBe(before);
    }),
  );

  it.effect("delivers to each subscription only what its own arguments match", () =>
    Effect.gen(function* () {
      const { alice, bob, engine, place, settle } = yield* setup;

      const forAlice = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });
      const forBob = yield* engine.subscribe(api.orders.openOrders, { customerId: bob });

      yield* settle(place(alice, 100));

      expect(yield* drain(forAlice)).toHaveLength(1);
      expect(yield* drain(forBob)).toEqual([]);
      expect(yield* forBob.reexecutions).toBe(0);

      yield* settle(place(bob, 100));

      expect(yield* drain(forAlice)).toEqual([]);
      expect(yield* drain(forBob)).toHaveLength(1);
    }),
  );

  it.effect("delivers the same delta to two subscriptions with identical arguments", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;

      const first = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });
      const second = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });

      const id = yield* settle(place(alice, 100));

      const [left] = yield* drain(first);
      const [right] = yield* drain(second);

      expect(left?.txId).toBe(right?.txId);
      expect(left?.added[0]?.value._id).toBe(id);
      expect(right?.added[0]?.value._id).toBe(id);
    }),
  );

  it.effect("stamps each delta with the transaction that caused it", () =>
    Effect.gen(function* () {
      const { alice, engine, place, settle } = yield* setup;
      const live = yield* engine.subscribe(api.orders.openOrders, { customerId: alice });

      yield* settle(place(alice, 100));
      yield* settle(place(alice, 200));

      const deltas = yield* drain(live);
      expect(deltas.map((delta) => delta.txId)).toEqual([3n, 4n]);
    }),
  );
});
