/**
 * Acceptance tests: PLAN.md §8.3 range scans, §8.4 write correctness, and
 * §8.5 journal. Reactivity lives in Reactivity.test.ts.
 */
import { Buffer } from "node:buffer";

import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { expect } from "vitest";

import { decodeChangeSet } from "#src/engine/ChangeSet";
import { ConstraintViolation } from "#src/engine/Errors";
import { must } from "#src/engine/internal";
import { idToBytes } from "#src/engine/SchemaDef";
import {
  createCustomer,
  deleteOrder,
  failingOrder,
  IntentionalFailure,
  firstOpenOrder,
  getCustomer,
  openOrders,
  openOrdersAsc,
  openOrdersBefore,
  openOrdersFrom,
  placeOrderAt,
  replaceOrder,
  setOrderStatus,
  withEngine,
} from "#src/engine/testkit";
import { testDatabaseLayer } from "#test/database";

const decodeCountRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ total: Schema.Finite })),
);

const DbBigInt = Schema.Union([Schema.Number, Schema.String]);

const decodeVersionRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ version: DbBigInt })),
);

const decodeJournalNameRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ txId: DbBigInt, mutationName: Schema.Uint8Array })),
);

const decodeChangeSetRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ changeSet: Schema.Uint8Array })),
);

const decodePaidCountRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ n: Schema.Finite })),
);

const countRows = Effect.fnUntraced(function* (
  table: "documents" | "index_entries" | "journal",
  docId?: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* decodeCountRows(
    docId === undefined
      ? yield* sql.unsafe(`SELECT COUNT(*) AS total FROM ${table}`)
      : yield* sql.unsafe(`SELECT COUNT(*) AS total FROM ${table} WHERE doc_id = ?`, [
          idToBytes(docId),
        ]),
  );
  return must(rows.at(0)).total;
});

testDatabaseLayer("engine: range scans (§8.3)", (it) => {
  it.effect("half-open bounds: lo included, hi excluded; order and take behave", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        for (const placedAt of [100, 200, 300]) {
          yield* engine.runMutation(placeOrderAt, {
            customerId,
            total: placedAt,
            placedAt,
            status: "open",
          });
        }

        // gte: an entry whose key is exactly lo is included.
        const from200 = yield* engine.runQuery(openOrdersFrom, { customerId, from: 200 });
        expect(from200.map((order) => order.placedAt)).toEqual([200, 300]);

        // lt: an entry exactly at hi is excluded.
        const before200 = yield* engine.runQuery(openOrdersBefore, { customerId, before: 200 });
        expect(before200.map((order) => order.placedAt)).toEqual([100]);

        // Ascending returns the encoded sequence; descending its reverse.
        const ascending = yield* engine.runQuery(openOrdersAsc, { customerId });
        expect(ascending.map((order) => order.placedAt)).toEqual([100, 200, 300]);
        const descending = yield* engine.runQuery(openOrders, { customerId });
        expect(descending.map((order) => order.placedAt)).toEqual([300, 200, 100]);

        // take(n) stops at n: openOrders takes 3 out of 4.
        yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 400,
          placedAt: 400,
          status: "open",
        });
        const page = yield* engine.runQuery(openOrders, { customerId });
        expect(page.map((order) => order.placedAt)).toEqual([400, 300, 200]);

        // An empty range returns nothing rather than failing.
        const empty = yield* engine.runQuery(openOrdersFrom, { customerId, from: 10_000 });
        expect(empty).toEqual([]);

        // first is take(1).
        const first = yield* engine.runQuery(firstOpenOrder, { customerId });
        expect(Option.isSome(first)).toBe(true);
        expect(Option.getOrThrow(first).placedAt).toBe(100);
      }),
    ),
  );
});

testDatabaseLayer("engine: write correctness (§8.4)", (it) => {
  it.effect("insert writes the document, one index entry per index, version = committing tx", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 10 });

        // Customer: tx 1, indexes by_id + by_name.
        const rows = yield* decodeVersionRows(
          yield* sql`SELECT version FROM documents WHERE doc_id = ${idToBytes(customerId)}`,
        );
        expect(rows).toHaveLength(1);
        expect(BigInt(must(rows.at(0)).version)).toBe(1n);

        const entries = yield* decodeVersionRows(
          yield* sql`SELECT version FROM index_entries WHERE doc_id = ${idToBytes(customerId)}`,
        );
        expect(entries).toHaveLength(2);
        for (const entry of entries) {
          expect(BigInt(entry.version)).toBe(1n);
        }

        const fetched = yield* engine.runQuery(getCustomer, { customerId });
        expect(fetched).toMatchObject({ id: customerId, name: "A", credit: 10 });
      }),
    ),
  );

  it.effect("delete removes index entries: the range it was in no longer yields it", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 5,
          placedAt: 100,
          status: "open",
        });

        expect(yield* countRows("index_entries", orderId)).toBe(3);

        yield* engine.runMutation(deleteOrder, { orderId });

        const open = yield* engine.runQuery(openOrders, { customerId });
        expect(open).toEqual([]);
        expect(yield* countRows("index_entries", orderId)).toBe(0);
        expect(yield* countRows("documents", orderId)).toBe(0);
      }),
    ),
  );

  it.effect("patching an indexed field removes the old entry, not merely adds the new one", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 5,
          placedAt: 100,
          status: "open",
        });

        yield* engine.runMutation(setOrderStatus, { orderId, status: "paid" });

        // The old key must be gone: the order appears in neither the "open"
        // range nor twice anywhere — still exactly one entry per index.
        const open = yield* engine.runQuery(openOrders, { customerId });
        expect(open).toEqual([]);
        expect(yield* countRows("index_entries", orderId)).toBe(3);

        // And the by_status entries hold exactly one row, under "paid".
        const paid = yield* decodePaidCountRows(
          yield* sql`
            SELECT COUNT(*) AS n FROM index_entries ie
            WHERE ie.doc_id = ${idToBytes(orderId)}
              AND ie.key_bytes LIKE CONCAT(X'30', 'paid', X'00', '%')
          `,
        );
        expect(must(paid.at(0)).n).toBe(1);
      }),
    ),
  );

  it.effect("replace maintains every index at once", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerA = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const customerB = yield* engine.runMutation(createCustomer, { name: "B", credit: 0 });
        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId: customerA,
          total: 5,
          placedAt: 100,
          status: "open",
        });

        yield* engine.runMutation(replaceOrder, {
          orderId,
          customerId: customerB,
          status: "paid",
          total: 7,
          placedAt: 200,
        });

        expect(yield* engine.runQuery(openOrders, { customerId: customerA })).toEqual([]);
        expect(yield* countRows("index_entries", orderId)).toBe(3);

        const forB = yield* engine.runQuery(openOrdersAsc, { customerId: customerB });
        expect(forB).toEqual([]); // status paid, not open

        yield* engine.runMutation(setOrderStatus, { orderId, status: "open" });
        const reopened = yield* engine.runQuery(openOrdersAsc, { customerId: customerB });
        expect(reopened).toHaveLength(1);
        expect(reopened[0]).toMatchObject({ id: orderId, total: 7, placedAt: 200 });
      }),
    ),
  );

  it.effect("a failing mutation writes nothing: no document, no index entry, no journal row", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const journalBefore = yield* countRows("journal");
        const documentsBefore = yield* countRows("documents");
        const entriesBefore = yield* countRows("index_entries");

        const outcome = yield* Effect.flip(engine.runMutation(failingOrder, { customerId }));
        expect(outcome).toBeInstanceOf(IntentionalFailure);

        expect(yield* countRows("journal")).toBe(journalBefore);
        expect(yield* countRows("documents")).toBe(documentsBefore);
        expect(yield* countRows("index_entries")).toBe(entriesBefore);
      }),
    ),
  );

  it.effect(
    "a write producing an index key over 1024 bytes is rejected with ConstraintViolation",
    () =>
      withEngine((engine) =>
        Effect.gen(function* () {
          const journalBefore = yield* countRows("journal");

          const outcome = yield* Effect.flip(
            engine.runMutation(createCustomer, { name: "x".repeat(1100), credit: 0 }),
          );

          expect(outcome).toBeInstanceOf(ConstraintViolation);
          expect(yield* countRows("journal")).toBe(journalBefore);
        }),
      ),
  );

  it.effect("a write putting NaN into an indexed field is rejected with ConstraintViolation", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });

        const outcome = yield* Effect.flip(
          engine.runMutation(placeOrderAt, {
            customerId,
            total: 1,
            placedAt: Number.NaN,
            status: "open",
          }),
        );

        expect(outcome).toBeInstanceOf(ConstraintViolation);
      }),
    ),
  );
});

testDatabaseLayer("engine: journal (§8.5)", (it) => {
  it.effect("one entry per mutation, ids dense from 1, each exactly once, in order", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 5,
          placedAt: 100,
          status: "open",
        });
        yield* engine.runMutation(setOrderStatus, { orderId, status: "paid" });
        yield* engine.runMutation(deleteOrder, { orderId });

        const rows = yield* decodeJournalNameRows(
          yield* sql`SELECT tx_id, mutation_name FROM journal ORDER BY tx_id`,
        );
        expect(rows.map((row) => BigInt(row.txId))).toEqual([1n, 2n, 3n, 4n]);
        expect(rows.map((row) => Buffer.from(row.mutationName).toString("utf8"))).toEqual([
          "customers.createCustomer",
          "orders.placeOrderAt",
          "orders.setOrderStatus",
          "orders.deleteOrder",
        ]);
      }),
    ),
  );

  it.effect("the stored change set reproduces the document and index changes applied", () =>
    withEngine((engine) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const customerId = yield* engine.runMutation(createCustomer, { name: "A", credit: 0 });
        const orderId = yield* engine.runMutation(placeOrderAt, {
          customerId,
          total: 5,
          placedAt: 100,
          status: "open",
        });
        yield* engine.runMutation(setOrderStatus, { orderId, status: "paid" });

        const rows = yield* decodeChangeSetRows(
          yield* sql`SELECT change_set FROM journal WHERE tx_id = 3`,
        );
        const changeSet = decodeChangeSet(3n, must(rows.at(0)).changeSet);

        expect(changeSet.documents).toHaveLength(1);
        const change = must(changeSet.documents.at(0));
        expect(change.docId).toBe(orderId);
        expect(Option.getOrThrow(change.before)).toMatchObject({ status: "open" });
        expect(Option.getOrThrow(change.after)).toMatchObject({ status: "paid" });

        // status is a column of both by_customer_status and by_status: each
        // gets a remove of the old key and an insert of the new one; by_id is
        // untouched.
        const operations = changeSet.indexDeltas.map((delta) => delta.operation).toSorted();
        expect(operations).toEqual(["insert", "insert", "remove", "remove"]);
        for (const delta of changeSet.indexDeltas) {
          expect(delta.docId).toBe(orderId);
        }
      }),
    ),
  );
});
