/**
 * The schema and functions the plan uses as its worked example (§3.3).
 *
 * This is application code, not engine code: it exists so the acceptance tests
 * exercise the surface a developer actually writes.
 */
import { Data, Effect, Option, Schema } from "effect";

import { collection, defineSchema, Id } from "#src/engine/Definition";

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

export const { defineApi, mutation, query } = schema;

export const openOrders = query({
  args: { customerId: Id("customers") },
  handler: (ctx, { customerId }) =>
    Effect.gen(function* () {
      return yield* ctx.db.orders
        .withIndex("by_customer_status", (k) => k.eq("customerId", customerId).eq("status", "open"))
        .order("desc")
        .take(3);
    }),
});

export const customersByName = query({
  args: { name: Schema.String },
  handler: (ctx, { name }) =>
    ctx.db.customers.withIndex("by_name", (k) => k.eq("name", name)).take(10),
});

export const ordersPlacedAfter = query({
  args: { status: Schema.Literals(["open", "paid", "cancelled"]), after: Schema.Number },
  handler: (ctx, { after, status }) =>
    ctx.db.orders
      .withIndex("by_status", (k) => k.eq("status", status).gt("placedAt", after))
      .take(10),
});

export const getOrder = query({
  args: { id: Id("orders") },
  handler: (ctx, { id }) => ctx.db.orders.getOption(id),
});

export const addCustomer = mutation({
  args: { name: Schema.NonEmptyString, credit: Schema.Number },
  handler: (ctx, { credit, name }) => ctx.db.customers.insert({ name, credit }),
});

/**
 * Deliberately looser than the document schema, so a rejected write is a
 * `ConstraintViolation` from storage rather than an argument decoding defect.
 */
export const addCustomerUnchecked = mutation({
  args: { name: Schema.String, credit: Schema.Number },
  handler: (ctx, { credit, name }) => ctx.db.customers.insert({ name, credit }),
});

export const placeOrder = mutation({
  args: {
    customerId: Id("customers"),
    total: Schema.Number,
    placedAt: Schema.optional(Schema.Number),
  },
  handler: (ctx, { customerId, placedAt, total }) =>
    Effect.gen(function* () {
      return yield* ctx.db.orders.insert({
        customerId,
        status: "open",
        total,
        placedAt: placedAt ?? ctx.now,
      });
    }),
});

/** Inserts an order in whatever state the caller asks for. */
export const recordOrder = mutation({
  args: {
    customerId: Id("customers"),
    status: Schema.Literals(["open", "paid", "cancelled"]),
    total: Schema.Number,
    placedAt: Schema.Number,
  },
  handler: (ctx, { customerId, placedAt, status, total }) =>
    ctx.db.orders.insert({ customerId, status, total, placedAt }),
});

export const setOrderStatus = mutation({
  args: { id: Id("orders"), status: Schema.Literals(["open", "paid", "cancelled"]) },
  handler: (ctx, { id, status }) => ctx.db.orders.patch(id, { status }),
});

export const setOrderTotal = mutation({
  args: { id: Id("orders"), total: Schema.Number },
  handler: (ctx, { id, total }) => ctx.db.orders.patch(id, { total }),
});

export const setOrderPlacedAt = mutation({
  args: { id: Id("orders"), placedAt: Schema.Number },
  handler: (ctx, { id, placedAt }) => ctx.db.orders.patch(id, { placedAt }),
});

export const replaceOrder = mutation({
  args: {
    id: Id("orders"),
    customerId: Id("customers"),
    status: Schema.Literals(["open", "paid", "cancelled"]),
    total: Schema.Number,
    placedAt: Schema.Number,
  },
  handler: (ctx, { customerId, id, placedAt, status, total }) =>
    ctx.db.orders.replace(id, { customerId, status, total, placedAt }),
});

export const deleteOrder = mutation({
  args: { id: Id("orders") },
  handler: (ctx, { id }) => ctx.db.orders.delete(id),
});

export class DeliberateFailure extends Data.TaggedError("DeliberateFailure")<{
  readonly reason: string;
}> {}

/** Writes, then fails. Nothing it wrote may survive. */
export const failAfterWriting = mutation({
  args: { customerId: Id("customers") },
  handler: (ctx, { customerId }) =>
    Effect.gen(function* () {
      yield* ctx.db.orders.insert({
        customerId,
        status: "open",
        total: 1,
        placedAt: ctx.now,
      });

      return yield* new DeliberateFailure({ reason: "deliberate" });
    }),
});

/** Observes identity, which the MVP carries but never populates. */
export const caller = query({
  args: {},
  handler: (ctx) =>
    Effect.gen(function* () {
      return {
        present: yield* ctx.identity.presence,
        principal: yield* ctx.identity.principal,
      };
    }),
});

/** Reads back a document it just wrote, inside the same mutation. */
export const placeAndRead = mutation({
  args: { customerId: Id("customers"), total: Schema.Number },
  handler: (ctx, { customerId, total }) =>
    Effect.gen(function* () {
      const id = yield* ctx.db.orders.insert({
        customerId,
        status: "open",
        total,
        placedAt: ctx.now,
      });

      return yield* ctx.db.orders.get(id);
    }),
});

/** Two patches to one document, which have to compose rather than race. */
export const patchTwice = mutation({
  args: { id: Id("orders"), total: Schema.Number, placedAt: Schema.Number },
  handler: (ctx, { id, placedAt, total }) =>
    Effect.gen(function* () {
      yield* ctx.db.orders.patch(id, { total });
      yield* ctx.db.orders.patch(id, { placedAt });
      return yield* ctx.db.orders.get(id);
    }),
});

/** Writes and unwrites in one transaction: the net effect is nothing. */
export const placeThenDelete = mutation({
  args: { customerId: Id("customers") },
  handler: (ctx, { customerId }) =>
    Effect.gen(function* () {
      const id = yield* ctx.db.orders.insert({
        customerId,
        status: "open",
        total: 1,
        placedAt: ctx.now,
      });

      yield* ctx.db.orders.delete(id);
      return yield* ctx.db.orders.getOption(id);
    }),
});

/** One order, as a list, so it can be subscribed to. */
export const orderById = query({
  args: { id: Id("orders") },
  handler: (ctx, { id }) =>
    Effect.map(
      ctx.db.orders.getOption(id),
      Option.match({ onNone: () => [], onSome: (order) => [order] }),
    ),
});

export const api = defineApi({
  customers: { addCustomer, addCustomerUnchecked, customersByName },
  system: { caller },
  orders: {
    openOrders,
    ordersPlacedAfter,
    getOrder,
    placeOrder,
    recordOrder,
    setOrderStatus,
    setOrderTotal,
    setOrderPlacedAt,
    replaceOrder,
    deleteOrder,
    failAfterWriting,
    orderById,
    placeAndRead,
    patchTwice,
    placeThenDelete,
  },
});
