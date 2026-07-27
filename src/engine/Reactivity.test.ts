/**
 * Acceptance tests: PLAN.md §8.6 reactivity positive, §8.7 negative, §8.8
 * under `take`, §8.9 lifecycle.
 *
 * The negative tests are what distinguish precise range matching from
 * invalidating everything on every write. They use a marker technique: after
 * the write that must produce nothing, a write that must produce something is
 * committed; the journal tail processes transactions in order, so if the first
 * delta to arrive is the marker's, the earlier write produced nothing.
 */
import { Effect, Queue } from "effect";
import { expect } from "vitest";

import { must } from "#src/engine/internal";
import type { Id } from "#src/engine/SchemaDef";
import {
  collectDeltas,
  createCustomer,
  deleteOrder,
  openOrders,
  openOrdersBefore,
  placeOrderAt,
  setOrderPlacedAt,
  setOrderStatus,
  setOrderTotal,
  withEngine,
} from "#src/engine/testkit";
import { testDatabaseLayer } from "#test/database";

testDatabaseLayer("engine: reactivity, positive (§8.6)", (it) => {
  it.effect("insert an open order for A → one addition", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const subscription = yield* engine.subscribe(openOrders, { customerId });
        const deltas = yield* collectDeltas(subscription);
        expect(subscription.initial).toEqual([]);

        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 5,
          placedAt: 100,
          status: "open",
        });

        const delta = yield* Queue.take(deltas);
        expect(delta.removed).toEqual([]);
        expect(delta.updated).toEqual([]);
        expect(delta.added).toHaveLength(1);
        expect(delta.added.at(0)?.at).toBe(0);
        expect(delta.added.at(0)?.value).toMatchObject({ id: orderId, total: 5 });
      }),
    ),
  );

  it.effect("patch an unindexed field → one update, same position", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 5,
          placedAt: 100,
          status: "open",
        });
        const subscription = yield* engine.subscribe(openOrders, { customerId });
        const deltas = yield* collectDeltas(subscription);
        expect(subscription.initial).toHaveLength(1);

        yield* engine.runMutation(setOrderTotal, { orderId, total: 99 });

        const delta = yield* Queue.take(deltas);
        expect(delta.added).toEqual([]);
        expect(delta.removed).toEqual([]);
        expect(delta.updated).toHaveLength(1);
        expect(delta.updated.at(0)?.at).toBe(0);
        expect(delta.updated.at(0)?.id).toBe(orderId);
        expect(delta.updated.at(0)?.value).toMatchObject({ total: 99 });
      }),
    ),
  );

  it.effect("patch status to paid, leaving the range → one removal", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 5,
          placedAt: 100,
          status: "open",
        });
        const subscription = yield* engine.subscribe(openOrders, { customerId });
        const deltas = yield* collectDeltas(subscription);

        yield* engine.runMutation(setOrderStatus, { orderId, status: "paid" });

        const delta = yield* Queue.take(deltas);
        expect(delta.added).toEqual([]);
        expect(delta.updated).toEqual([]);
        expect(delta.removed).toEqual([{ at: 0, id: orderId }]);
      }),
    ),
  );

  it.effect("patch a paid order back to open → one addition", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 5,
          placedAt: 100,
          status: "paid",
        });
        const subscription = yield* engine.subscribe(openOrders, { customerId });
        const deltas = yield* collectDeltas(subscription);
        expect(subscription.initial).toEqual([]);

        yield* engine.runMutation(setOrderStatus, { orderId, status: "open" });

        const delta = yield* Queue.take(deltas);
        expect(delta.removed).toEqual([]);
        expect(delta.updated).toEqual([]);
        expect(delta.added).toHaveLength(1);
        expect(delta.added.at(0)?.value).toMatchObject({ id: orderId, status: "open" });
      }),
    ),
  );

  it.effect("patch placedAt to move within the range → removal at old, addition at new", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const ids: Array<Id<"orders">> = [];
        for (const placedAt of [100, 200, 300]) {
          ids.push(
            yield* engine.runMutation(placeOrderAt, {
              customerId,
              total: placedAt,
              placedAt,
              status: "open",
            }),
          );
        }
        const subscription = yield* engine.subscribe(openOrders, { customerId });
        const deltas = yield* collectDeltas(subscription);
        // Newest first: [300, 200, 100].
        expect(subscription.initial.map((order) => order.placedAt)).toEqual([300, 200, 100]);

        // Move the oldest to the front: [400(id of 100), 300, 200].
        yield* engine.runMutation(setOrderPlacedAt, { orderId: must(ids[0]), placedAt: 400 });

        const delta = yield* Queue.take(deltas);
        expect(delta.updated).toEqual([]);
        expect(delta.removed).toEqual([{ at: 2, id: must(ids[0]) }]);
        expect(delta.added).toHaveLength(1);
        expect(delta.added.at(0)?.at).toBe(0);
        expect(delta.added.at(0)?.value).toMatchObject({ id: must(ids[0]), placedAt: 400 });
      }),
    ),
  );

  it.effect("delete an order in the result → one removal", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 5,
          placedAt: 100,
          status: "open",
        });
        const subscription = yield* engine.subscribe(openOrders, { customerId });
        const deltas = yield* collectDeltas(subscription);

        yield* engine.runMutation(deleteOrder, { orderId });

        const delta = yield* Queue.take(deltas);
        expect(delta.added).toEqual([]);
        expect(delta.updated).toEqual([]);
        expect(delta.removed).toEqual([{ at: 0, id: orderId }]);
      }),
    ),
  );
});

testDatabaseLayer("engine: reactivity, negative (§8.7)", (it) => {
  it.effect("insert an open order for customer B → nothing arrives", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerA = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const customerB = yield* engine.runMutation(createCustomer, { name: "B", credit: 0 });
        const subscription = yield* engine.subscribe(openOrders, { customerId: customerA });
        const deltas = yield* collectDeltas(subscription);

        yield* engine.runMutation(placeOrderAt, {
          customerId: customerB,
          total: 5,
          placedAt: 100,
          status: "open",
        });
        const marker = yield* engine.runMutation(placeOrderAt, {
          customerId: customerA,
          total: 1,
          placedAt: 999,
          status: "open",
        });

        const delta = yield* Queue.take(deltas);
        expect(delta.added.map((a) => a.value.id)).toEqual([marker]);
        expect(delta.removed).toEqual([]);
        expect(Queue.takeUnsafe(deltas)).toBeUndefined();
      }),
    ),
  );

  it.effect("insert a paid order for customer A → nothing arrives", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerA = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const subscription = yield* engine.subscribe(openOrders, { customerId: customerA });
        const deltas = yield* collectDeltas(subscription);

        yield* engine.runMutation(placeOrderAt, {
          customerId: customerA,
          total: 5,
          placedAt: 100,
          status: "paid",
        });
        const marker = yield* engine.runMutation(placeOrderAt, {
          customerId: customerA,
          total: 1,
          placedAt: 999,
          status: "open",
        });

        const delta = yield* Queue.take(deltas);
        expect(delta.added.map((a) => a.value.id)).toEqual([marker]);
        expect(Queue.takeUnsafe(deltas)).toBeUndefined();
      }),
    ),
  );

  it.effect("delete an order that was never in the result → nothing arrives", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerA = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const customerB = yield* engine.runMutation(createCustomer, { name: "B", credit: 0 });
        const otherOrder = yield* engine.runMutation(placeOrderAt, {
          customerId: customerB,
          total: 5,
          placedAt: 100,
          status: "open",
        });
        const subscription = yield* engine.subscribe(openOrders, { customerId: customerA });
        const deltas = yield* collectDeltas(subscription);

        yield* engine.runMutation(deleteOrder, { orderId: otherOrder });
        const marker = yield* engine.runMutation(placeOrderAt, {
          customerId: customerA,
          total: 1,
          placedAt: 999,
          status: "open",
        });

        const delta = yield* Queue.take(deltas);
        expect(delta.added.map((a) => a.value.id)).toEqual([marker]);
        expect(Queue.takeUnsafe(deltas)).toBeUndefined();
      }),
    ),
  );

  it.effect("insert a row whose key is exactly the excluded upper bound → nothing arrives", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerA = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        // Half-open range: placedAt in [-inf, 200). A row at exactly 200 is the bound.
        const subscription = yield* engine.subscribe(openOrdersBefore, {
          customerId: customerA,
          before: 200,
        });
        const deltas = yield* collectDeltas(subscription);

        yield* engine.runMutation(placeOrderAt, {
          customerId: customerA,
          total: 5,
          placedAt: 200,
          status: "open",
        });
        const marker = yield* engine.runMutation(placeOrderAt, {
          customerId: customerA,
          total: 1,
          placedAt: 100,
          status: "open",
        });

        const delta = yield* Queue.take(deltas);
        expect(delta.added.map((a) => a.value.id)).toEqual([marker]);
        expect(Queue.takeUnsafe(deltas)).toBeUndefined();
      }),
    ),
  );
});

testDatabaseLayer("engine: reactivity under take (§8.8)", (it) => {
  it.effect("a fourth order sorting first: one addition plus one removal", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const ids: Array<Id<"orders">> = [];
        for (const placedAt of [100, 200, 300]) {
          ids.push(
            yield* engine.runMutation(placeOrderAt, {
              customerId,
              total: placedAt,
              placedAt,
              status: "open",
            }),
          );
        }
        const subscription = yield* engine.subscribe(openOrders, { customerId });
        const deltas = yield* collectDeltas(subscription);
        expect(subscription.initial.map((order) => order.placedAt)).toEqual([300, 200, 100]);

        const newest = yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 400,
          placedAt: 400,
          status: "open",
        });

        // Page becomes [400, 300, 200]: one addition, one removal, though
        // only one document changed.
        const delta = yield* Queue.take(deltas);
        expect(delta.updated).toEqual([]);
        expect(delta.added).toHaveLength(1);
        expect(delta.added.at(0)?.at).toBe(0);
        expect(delta.added.at(0)?.value).toMatchObject({ id: newest });
        expect(delta.removed).toEqual([{ at: 2, id: must(ids[0]) }]);
      }),
    ),
  );

  it.effect("deleting from a full page refills it: one removal plus one addition", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const idsByPlacedAt = new Map<number, Id<"orders">>();
        for (const placedAt of [100, 200, 300, 400]) {
          idsByPlacedAt.set(
            placedAt,
            yield* engine.runMutation(placeOrderAt, {
              customerId,
              total: placedAt,
              placedAt,
              status: "open",
            }),
          );
        }
        const subscription = yield* engine.subscribe(openOrders, { customerId });
        const deltas = yield* collectDeltas(subscription);
        // Page [400, 300, 200]; 100 is beyond the limit.
        expect(subscription.initial.map((order) => order.placedAt)).toEqual([400, 300, 200]);

        yield* engine.runMutation(deleteOrder, { orderId: must(idsByPlacedAt.get(300)) });

        // Page becomes [400, 200, 100]: the removal plus the refill.
        const delta = yield* Queue.take(deltas);
        expect(delta.updated).toEqual([]);
        expect(delta.removed).toEqual([{ at: 1, id: must(idsByPlacedAt.get(300)) }]);
        expect(delta.added).toHaveLength(1);
        expect(delta.added.at(0)?.at).toBe(2);
        expect(delta.added.at(0)?.value).toMatchObject({
          id: must(idsByPlacedAt.get(100)),
          placedAt: 100,
        });
      }),
    ),
  );
});

testDatabaseLayer("engine: subscription lifecycle (§8.9)", (it) => {
  it.effect("ending a subscription's scope stops delivery", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const received = yield* Queue.make<unknown>();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const subscription = yield* engine.subscribe(openOrders, { customerId });
            const deltas = yield* collectDeltas(subscription);

            // Live: a matching write arrives.
            yield* engine.runMutation(placeOrderAt, {
              customerId,
              total: 1,
              placedAt: 100,
              status: "open",
            });
            const delta = yield* Queue.take(deltas);
            yield* Queue.offer(received, delta);
          }),
        );

        // Scope ended. Another matching write must not be delivered anywhere.
        yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 2,
          placedAt: 200,
          status: "open",
        });

        // Synchronize on a fresh subscription so the tail has processed the tx.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sync = yield* engine.subscribe(openOrders, { customerId });
            const syncDeltas = yield* collectDeltas(sync);
            yield* engine.runMutation(placeOrderAt, {
              customerId,
              total: 3,
              placedAt: 300,
              status: "open",
            });
            yield* Queue.take(syncDeltas);
          }),
        );

        // Only the delta from while it was live.
        expect(Queue.takeUnsafe(received)).toBeDefined();
        expect(Queue.takeUnsafe(received)).toBeUndefined();
      }),
    ),
  );

  it.effect("two subscriptions with different arguments receive only their own deltas", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerA = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const customerB = yield* engine.runMutation(createCustomer, { name: "B", credit: 0 });

        const subscriptionA = yield* engine.subscribe(openOrders, { customerId: customerA });
        const deltasA = yield* collectDeltas(subscriptionA);
        const subscriptionB = yield* engine.subscribe(openOrders, { customerId: customerB });
        const deltasB = yield* collectDeltas(subscriptionB);

        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId: customerA,
          total: 1,
          placedAt: 100,
          status: "open",
        });

        const deltaA = yield* Queue.take(deltasA);
        expect(deltaA.added.at(0)?.value).toMatchObject({ id: orderId });
        expect(Queue.takeUnsafe(deltasB)).toBeUndefined();
      }),
    ),
  );

  it.effect("two subscriptions with identical arguments both receive the same delta", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });

        const first = yield* engine.subscribe(openOrders, { customerId });
        const firstDeltas = yield* collectDeltas(first);
        const second = yield* engine.subscribe(openOrders, { customerId });
        const secondDeltas = yield* collectDeltas(second);

        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 1,
          placedAt: 100,
          status: "open",
        });

        const deltaFirst = yield* Queue.take(firstDeltas);
        const deltaSecond = yield* Queue.take(secondDeltas);

        expect(deltaFirst.txId).toBe(deltaSecond.txId);
        expect(deltaFirst.added.at(0)?.value).toMatchObject({ id: orderId });
        expect(deltaSecond.added.at(0)?.value).toMatchObject({ id: orderId });
      }),
    ),
  );
});
