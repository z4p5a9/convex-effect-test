/**
 * Range scans (§8.3), write correctness (§8.4), and the journal (§8.5).
 */
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { expect } from "vitest";

import { indexKey } from "#src/engine/Db";
import type { Id } from "#src/engine/Definition";
import * as Engine from "#src/engine/Engine";
import { bytesToId, toHex } from "#src/engine/Key";
import { DbBigInt, DbBytes, decodeRows, raw, toBigInt } from "#src/engine/Sql";
import { coerce } from "#src/engine/Unsafe";
import { api, schema } from "#src/example/schema";
import { testDatabaseLayer } from "#test/database";

const status = Schema.Literals(["open", "paid", "cancelled"]);

const ordersByStatus = schema.query({
  args: { status, limit: Schema.Number, direction: Schema.Literals(["asc", "desc"]) },
  handler: (ctx, args) =>
    ctx.db.orders
      .withIndex("by_status", (k) => k.eq("status", args.status))
      .order(args.direction)
      .take(args.limit),
});

const ordersFrom = schema.query({
  args: { status, bound: Schema.Number, comparison: Schema.Literals(["gt", "gte", "lt", "lte"]) },
  handler: (ctx, args) =>
    ctx.db.orders
      .withIndex("by_status", (k) =>
        k.eq("status", args.status)[args.comparison]("placedAt", args.bound),
      )
      .take(10),
});

const everyOrder = schema.query({
  args: {},
  handler: (ctx) => ctx.db.orders.withIndex("by_status", (k) => k).take(100),
});

const firstOrder = schema.query({
  args: { status },
  handler: (ctx, args) =>
    ctx.db.orders.withIndex("by_status", (k) => k.eq("status", args.status)).first,
});

const readIndexEntries = decodeRows(
  Schema.Struct({
    index_id: Schema.Number,
    key_bytes: DbBytes,
    doc_id: DbBytes,
    version: DbBigInt,
  }),
);

const readDocuments = decodeRows(
  Schema.Struct({ collection_id: Schema.Number, doc_id: DbBytes, version: DbBigInt }),
);

const readJournalIds = decodeRows(Schema.Struct({ tx_id: DbBigInt }));

const entries = Effect.gen(function* () {
  const sql = raw(yield* SqlClient.SqlClient);
  return yield* readIndexEntries(
    yield* sql`SELECT index_id, key_bytes, doc_id, version FROM index_entries ORDER BY index_id, key_bytes`,
  );
});

const documents = Effect.gen(function* () {
  const sql = raw(yield* SqlClient.SqlClient);
  return yield* readDocuments(
    yield* sql`SELECT collection_id, doc_id, version FROM documents ORDER BY collection_id, doc_id`,
  );
});

const setup = Effect.gen(function* () {
  const engine = yield* Engine.make(schema);
  const customerId = yield* engine.mutation(api.customers.addCustomer, {
    name: "Ada",
    credit: 100,
  });
  return { engine, customerId };
});

testDatabaseLayer("Engine", (it) => {
  // -----------------------------------------------------------------------------------
  // §8.3 range scans
  // -----------------------------------------------------------------------------------

  it.effect("returns the encoded sequence ascending and its reverse descending", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;

      for (const placedAt of [30, 10, 20]) {
        yield* engine.mutation(api.orders.placeOrder, { customerId, total: placedAt, placedAt });
      }

      const ascending = yield* engine.query(ordersByStatus, {
        status: "open",
        limit: 10,
        direction: "asc",
      });
      const descending = yield* engine.query(ordersByStatus, {
        status: "open",
        limit: 10,
        direction: "desc",
      });

      expect(ascending.map((order) => order.placedAt)).toEqual([10, 20, 30]);
      expect(descending.map((order) => order.placedAt)).toEqual([30, 20, 10]);
    }),
  );

  it.effect("is half open: an entry at lo is included, one at hi is excluded", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;

      for (const placedAt of [10, 20, 30]) {
        yield* engine.mutation(api.orders.placeOrder, { customerId, total: placedAt, placedAt });
      }

      const at = (comparison: "gt" | "gte" | "lt" | "lte", bound: number) =>
        Effect.map(engine.query(ordersFrom, { status: "open", bound, comparison }), (orders) =>
          orders.map((order) => order.placedAt),
        );

      expect(yield* at("gte", 10)).toEqual([10, 20, 30]);
      expect(yield* at("gt", 10)).toEqual([20, 30]);
      expect(yield* at("lt", 30)).toEqual([10, 20]);
      expect(yield* at("lte", 30)).toEqual([10, 20, 30]);
    }),
  );

  it.effect("stops at the limit and returns nothing for an empty range", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;

      for (const placedAt of [10, 20, 30, 40]) {
        yield* engine.mutation(api.orders.placeOrder, { customerId, total: placedAt, placedAt });
      }

      const limited = yield* engine.query(ordersByStatus, {
        status: "open",
        limit: 2,
        direction: "asc",
      });
      expect(limited.map((order) => order.placedAt)).toEqual([10, 20]);

      // An empty range returns nothing rather than failing.
      expect(
        yield* engine.query(ordersByStatus, { status: "cancelled", limit: 10, direction: "asc" }),
      ).toEqual([]);
      expect(yield* engine.query(firstOrder, { status: "cancelled" })).toEqual(Option.none());

      expect(Option.isSome(yield* engine.query(firstOrder, { status: "open" }))).toBe(true);
    }),
  );

  it.effect("scans a whole index when no column is constrained", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;

      yield* engine.mutation(api.orders.placeOrder, { customerId, total: 1, placedAt: 1 });
      const paid = yield* engine.mutation(api.orders.placeOrder, {
        customerId,
        total: 2,
        placedAt: 2,
      });
      yield* engine.mutation(api.orders.setOrderStatus, { id: paid, status: "paid" });

      expect(yield* engine.query(everyOrder, {})).toHaveLength(2);
    }),
  );

  it.effect("looks a document up by id and reports a missing one", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;
      const id = yield* engine.mutation(api.orders.placeOrder, {
        customerId,
        total: 5,
        placedAt: 5,
      });

      const found = yield* engine.query(api.orders.getOrder, { id });
      expect(Option.map(found, (order) => order.total)).toEqual(Option.some(5));

      const absent = yield* engine.query(api.orders.getOrder, {
        id: coerce<Id<"orders">>("ffffffffffffffffffffffffffffffff"),
      });
      expect(absent).toEqual(Option.none());
    }),
  );

  // -----------------------------------------------------------------------------------
  // §8.4 write correctness
  // -----------------------------------------------------------------------------------

  it.effect("insert writes the document, one entry per index, and the committing tx_id", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;
      const id = yield* engine.mutation(api.orders.placeOrder, {
        customerId,
        total: 7,
        placedAt: 7,
      });

      const { txId } = yield* engine
        .journal(0n)
        .pipe(Effect.map((journal) => journal.at(-1) ?? { txId: 0n }));

      const orderEntries = (yield* entries).filter((entry) => bytesToId(entry.doc_id) === id);

      // orders declares by_id, by_customer_status, and by_status.
      expect(orderEntries).toHaveLength(3);
      expect(orderEntries.map((entry) => toBigInt(entry.version))).toEqual([txId, txId, txId]);

      const written = (yield* documents).find((row) => bytesToId(row.doc_id) === id);
      expect(written).toBeDefined();
      expect(toBigInt(written?.version ?? 0)).toBe(txId);
    }),
  );

  it.effect("delete removes the index entries, not just the document", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;
      const id = yield* engine.mutation(api.orders.placeOrder, {
        customerId,
        total: 9,
        placedAt: 9,
      });

      yield* engine.mutation(api.orders.deleteOrder, { id });

      // Scan the range it was in: a surviving entry would yield a document id
      // that no longer resolves.
      expect(
        yield* engine.query(ordersByStatus, { status: "open", limit: 10, direction: "asc" }),
      ).toEqual([]);

      expect((yield* entries).filter((entry) => bytesToId(entry.doc_id) === id)).toEqual([]);
      expect((yield* documents).filter((row) => bytesToId(row.doc_id) === id)).toEqual([]);
    }),
  );

  it.effect("patching an indexed field removes the old entry", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;
      const id = yield* engine.mutation(api.orders.placeOrder, {
        customerId,
        total: 3,
        placedAt: 3,
      });

      const orders = engine.catalog.byName.get("orders");
      const byStatus = orders?.indexesByName.get("by_status");
      expect(byStatus).toBeDefined();
      if (byStatus === undefined || orders === undefined) return;

      const openKey = yield* indexKey(byStatus, id, {
        customerId,
        status: "open",
        total: 3,
        placedAt: 3,
      });

      yield* engine.mutation(api.orders.setOrderStatus, { id, status: "paid" });

      const keys = (yield* entries)
        .filter((entry) => entry.index_id === byStatus.indexId)
        .map((entry) => toHex(entry.key_bytes));

      // Assert the *old* key is gone, not merely that the new one is present:
      // otherwise the order appears in both ranges permanently.
      expect(keys).not.toContain(toHex(openKey));
      expect(keys).toHaveLength(1);

      expect(
        yield* engine.query(ordersByStatus, { status: "open", limit: 10, direction: "asc" }),
      ).toEqual([]);
      expect(
        yield* engine.query(ordersByStatus, { status: "paid", limit: 10, direction: "asc" }),
      ).toHaveLength(1);
    }),
  );

  it.effect("replace maintains every index at once", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;
      const other = yield* engine.mutation(api.customers.addCustomer, { name: "Bob", credit: 0 });
      const id = yield* engine.mutation(api.orders.placeOrder, {
        customerId,
        total: 3,
        placedAt: 3,
      });

      yield* engine.mutation(api.orders.replaceOrder, {
        id,
        customerId: other,
        status: "cancelled",
        total: 11,
        placedAt: 99,
      });

      const orders = engine.catalog.byName.get("orders");
      const byCustomer = orders?.indexesByName.get("by_customer_status");
      const byStatus = orders?.indexesByName.get("by_status");
      if (byCustomer === undefined || byStatus === undefined) throw new Error("missing index");

      const expectedCustomerKey = yield* indexKey(byCustomer, id, {
        customerId: other,
        status: "cancelled",
        total: 11,
        placedAt: 99,
      });
      const expectedStatusKey = yield* indexKey(byStatus, id, {
        customerId: other,
        status: "cancelled",
        total: 11,
        placedAt: 99,
      });

      const forDoc = (yield* entries).filter((entry) => bytesToId(entry.doc_id) === id);
      expect(forDoc).toHaveLength(3);
      expect(forDoc.map((entry) => toHex(entry.key_bytes))).toContain(toHex(expectedCustomerKey));
      expect(forDoc.map((entry) => toHex(entry.key_bytes))).toContain(toHex(expectedStatusKey));
    }),
  );

  it.effect("a failing mutation writes no document, no index entry, and no journal row", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;

      const before = {
        documents: (yield* documents).length,
        entries: (yield* entries).length,
        journal: (yield* engine.journal(0n)).length,
      };

      const error = yield* Effect.flip(
        engine.mutation(api.orders.failAfterWriting, { customerId }),
      );
      expect(error._tag).toBe("DeliberateFailure");

      expect((yield* documents).length).toBe(before.documents);
      expect((yield* entries).length).toBe(before.entries);
      expect((yield* engine.journal(0n)).length).toBe(before.journal);

      // And the transaction it would have used is still available.
      yield* engine.mutation(api.orders.placeOrder, { customerId, total: 1, placedAt: 1 });
      const journal = yield* engine.journal(0n);
      expect(journal.map((entry) => entry.txId)).toEqual([1n, 2n]);
    }),
  );

  it.effect("rejects a document its schema does not accept", () =>
    Effect.gen(function* () {
      const { engine } = yield* setup;

      const error = yield* Effect.flip(
        engine.mutation(api.customers.addCustomerUnchecked, { name: "", credit: 1 }),
      );

      expect(error._tag).toBe("ConstraintViolation");
    }),
  );

  it.effect("reports a missing document rather than writing one", () =>
    Effect.gen(function* () {
      const { engine } = yield* setup;
      const absent = coerce<Id<"orders">>("00000000000000000000000000000001");

      expect(
        (yield* Effect.flip(engine.mutation(api.orders.deleteOrder, { id: absent })))._tag,
      ).toBe("DocumentNotFound");
      expect(
        (yield* Effect.flip(
          engine.mutation(api.orders.setOrderStatus, { id: absent, status: "paid" }),
        ))._tag,
      ).toBe("DocumentNotFound");
    }),
  );

  it.effect("lets a mutation read back what it wrote, by id", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;

      const written = yield* engine.mutation(api.orders.placeAndRead, { customerId, total: 12 });
      expect(written.total).toBe(12);

      // Two patches to one document compose: the second reads the first.
      const patched = yield* engine.mutation(api.orders.patchTwice, {
        id: written._id,
        total: 20,
        placedAt: 30,
      });
      expect(patched).toMatchObject({ total: 20, placedAt: 30 });

      const stored = yield* engine.query(api.orders.getOrder, { id: written._id });
      expect(Option.getOrNull(stored)).toMatchObject({ total: 20, placedAt: 30 });
    }),
  );

  it.effect("writes nothing for a document inserted and deleted in one mutation", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;

      const before = { documents: (yield* documents).length, entries: (yield* entries).length };

      expect(yield* engine.mutation(api.orders.placeThenDelete, { customerId })).toEqual(
        Option.none(),
      );

      expect((yield* documents).length).toBe(before.documents);
      expect((yield* entries).length).toBe(before.entries);

      // The transaction still happened, and its change set is empty.
      const [last] = (yield* engine.journal(0n)).slice(-1);
      expect(last?.mutationName).toBe("orders.placeThenDelete");
      expect(last?.changeSet.documents).toEqual([]);
      expect(last?.changeSet.indexDeltas).toEqual([]);
    }),
  );

  it.effect("rejects a write whose index key exceeds the size limit", () =>
    Effect.gen(function* () {
      const { engine } = yield* setup;

      const error = yield* Effect.flip(
        engine.mutation(api.customers.addCustomerUnchecked, {
          name: "x".repeat(2000),
          credit: 0,
        }),
      );

      expect(error._tag).toBe("ConstraintViolation");
      expect(error.reason).toContain("1024");
    }),
  );

  it.effect("carries identity on the context without populating it", () =>
    Effect.gen(function* () {
      const { engine } = yield* setup;

      expect(yield* engine.query(api.system.caller, {})).toEqual({
        present: false,
        principal: Option.none(),
      });
    }),
  );

  // -----------------------------------------------------------------------------------
  // §8.5 journal
  // -----------------------------------------------------------------------------------

  it.effect("writes one dense, ordered journal entry per mutation", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;

      for (let index = 0; index < 5; index += 1) {
        yield* engine.mutation(api.orders.placeOrder, {
          customerId,
          total: index,
          placedAt: index,
        });
      }

      const journal = yield* engine.journal(0n);

      // Tailing from zero yields ids dense from 1, each exactly once, in order.
      expect(journal.map((entry) => entry.txId)).toEqual([1n, 2n, 3n, 4n, 5n, 6n]);
      expect(journal[0]?.mutationName).toBe("customers.addCustomer");
      expect(journal[1]?.mutationName).toBe("orders.placeOrder");
      expect(journal.every((entry) => entry.mutationVersion === 1)).toBe(true);

      // tx_time is monotonic even if the wall clock is not.
      const times = journal.map((entry) => entry.txTime);
      expect(times).toEqual(times.toSorted((left, right) => left - right));
      expect(new Set(times).size).toBe(times.length);

      const sql = raw(yield* SqlClient.SqlClient);
      const rows = yield* readJournalIds(yield* sql`SELECT tx_id FROM journal ORDER BY tx_id`);
      expect(rows.map((row) => toBigInt(row.tx_id))).toEqual([1n, 2n, 3n, 4n, 5n, 6n]);
    }),
  );

  it.effect("stores a change set that reproduces the changes applied", () =>
    Effect.gen(function* () {
      const { customerId, engine } = yield* setup;
      const id = yield* engine.mutation(api.orders.placeOrder, {
        customerId,
        total: 4,
        placedAt: 4,
      });

      const [insert] = yield* engine.journal(1n);
      expect(insert?.changeSet.txId).toBe(2n);

      const change = insert?.changeSet.documents[0];
      expect(change?.docId).toBe(id);
      expect(change?.before).toEqual(Option.none());
      expect(Option.getOrNull(change?.after ?? Option.none())).toEqual({
        customerId,
        status: "open",
        total: 4,
        placedAt: 4,
      });

      // Every delta the change set claims is present in index_entries.
      const stored = new Set(
        (yield* entries).map(
          (entry) => `${entry.index_id}:${toHex(entry.key_bytes)}:${bytesToId(entry.doc_id)}`,
        ),
      );

      const deltas = insert?.changeSet.indexDeltas ?? [];
      expect(deltas).toHaveLength(3);
      for (const delta of deltas) {
        expect(delta.operation).toBe("insert");
        expect(stored.has(`${delta.indexId}:${toHex(delta.key)}:${delta.docId}`)).toBe(true);
      }

      // And a patch reports the entry it removed as well as the one it added.
      yield* engine.mutation(api.orders.setOrderStatus, { id, status: "paid" });
      const [patch] = yield* engine.journal(2n);

      const removals =
        patch?.changeSet.indexDeltas.filter((delta) => delta.operation === "remove") ?? [];
      const additions =
        patch?.changeSet.indexDeltas.filter((delta) => delta.operation === "insert") ?? [];

      expect(removals).toHaveLength(3);
      expect(additions).toHaveLength(3);
      expect(
        Option.getOrNull(patch?.changeSet.documents[0]?.before ?? Option.none()),
      ).toMatchObject({ status: "open" });
      expect(Option.getOrNull(patch?.changeSet.documents[0]?.after ?? Option.none())).toMatchObject(
        { status: "paid" },
      );
    }),
  );
});

/**
 * Restart survival needs real commits, so it runs in its own suite and cleans
 * up after itself.
 */
testDatabaseLayer("Engine, committed", { mode: "committed" }, (it) => {
  const clean = Effect.orDie(
    Effect.gen(function* () {
      const sql = raw(yield* SqlClient.SqlClient);
      yield* sql`DELETE FROM journal`;
      yield* sql`DELETE FROM documents`;
      yield* sql`DELETE FROM index_entries`;
      yield* sql`DELETE FROM catalog`;
    }),
  );

  it.effect("continues the tx_id sequence across a restart, with no gap and no reuse", () =>
    Effect.gen(function* () {
      const run = Effect.scoped(
        Effect.gen(function* () {
          const { customerId, engine } = yield* setup;
          yield* engine.mutation(api.orders.placeOrder, { customerId, total: 1, placedAt: 1 });
          return yield* engine.journal(0n);
        }),
      );

      yield* Effect.ensuring(
        Effect.gen(function* () {
          expect((yield* run).map((entry) => entry.txId)).toEqual([1n, 2n]);
          expect((yield* run).map((entry) => entry.txId)).toEqual([1n, 2n, 3n, 4n]);
          expect((yield* run).map((entry) => entry.txId)).toEqual([1n, 2n, 3n, 4n, 5n, 6n]);
        }),
        clean,
      );
    }),
  );
});
