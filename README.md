# convex-effect-test

A Convex-style embedded backend engine experiment, built on Effect v4 and MySQL.

## Getting started

```sh
mise install                 # Node version pinned by mise.toml
pnpm install                 # also patches TypeScript with the Effect LS
cp .env.example .env         # then edit the passwords
pnpm db:up                   # start MySQL
pnpm db:migrate              # apply migrations to the dev database
pnpm check                   # format, lint, typecheck, test
```

`PLAN.md` is the design this implements: what the engine is, the storage layout,
and the acceptance tests. The MVP is complete against it.

## The engine

Write queries and mutations; never think about transactions, journals, index
maintenance, or invalidation.

```ts
export const schema = defineSchema({
  orders: collection({
    customerId: Id("customers"),
    status: Schema.Literals(["open", "paid", "cancelled"]),
    total: Schema.Number,
    placedAt: Schema.Number,
  }).index("by_customer_status", ["customerId", "status", "placedAt"]),
});

export const { defineApi, mutation, query } = schema;

export const openOrders = query({
  args: { customerId: Id("customers") },
  handler: (ctx, { customerId }) =>
    ctx.db.orders
      .withIndex("by_customer_status", (k) => k.eq("customerId", customerId).eq("status", "open"))
      .order("desc")
      .take(3),
});

export const api = defineApi({ orders: { openOrders } });
```

A handler has the shape `(ctx, args) => Effect<A, E, never>`. The `never` is the
sandbox: a handler that requires nothing can only use what its context hands it,
so there is no ambient clock, randomness, filesystem, or network to reach for.
`ctx.now` is the transaction timestamp and `ctx.db.id()` draws from a per-attempt
seeded stream. Enforcement is the type checker, not a runtime.

```ts
const program = Effect.gen(function* () {
  const engine = yield* Engine.make(schema); // scoped; needs a SqlClient

  yield* engine.mutation(api.orders.placeOrder, { customerId, total: 10 });
  const rows = yield* engine.query(api.orders.openOrders, { customerId });

  const live = yield* engine.subscribe(api.orders.openOrders, { customerId });
  live.initial; // the result now
  live.changes; // a Stream of positional deltas, in commit order
});
```

Every successful mutation produces one change set; the journal stores those as
immutable, totally ordered facts; subscriptions consume the journal tail, match
committed index deltas against each live read set, re-execute what matched, and
push the difference. A write that cannot affect a subscription produces nothing
for it — not an empty delta, but no re-execution at all.

Module map, in the order `PLAN.md` builds them:

| Module                    | What it owns                                              |
| ------------------------- | --------------------------------------------------------- |
| `engine/Key.ts`           | Order-preserving key encoding and ranges. Frozen.         |
| `engine/Definition.ts`    | `defineSchema`, `collection`, `Id`, contexts, handles.    |
| `engine/Catalog.ts`       | Stable entity ids; startup refusal on a changed schema.   |
| `engine/Storage.ts`       | The four tables, one statement at a time.                 |
| `engine/Db.ts`            | Read path, read-set capture, buffered writes, `apply`.    |
| `engine/Committer.ts`     | Serial commit: `tx_id`, one transaction, one journal row. |
| `engine/ChangeSet.ts`     | The change set and its stored form.                       |
| `engine/Subscriptions.ts` | Matching, re-execution, delta emission.                   |
| `engine/Diff.ts`          | Result diffing.                                           |
| `engine/Engine.ts`        | Assembly, plus the journal tail.                          |

Out of scope for the MVP, and deliberately so: optimistic concurrency, actions,
aggregates, scheduling, pagination, `filter`, unique constraints, identity beyond
an unused field, and any network transport. `src/engine/Conflicts.ts` is the
seam the first of those will land on.

## Scripts

| Script            | What it does                                                   |
| ----------------- | -------------------------------------------------------------- |
| `check`           | Everything below that verifies, in one go. Run before pushing. |
| `fix`             | Safe lint fixes, then formatting.                              |
| `typecheck`       | `tsc --noEmit`, including Effect Language Service diagnostics. |
| `test`            | Vitest. Needs MySQL running.                                   |
| `db:up`/`db:down` | Start and stop the MySQL container.                            |
| `db:reset`        | Destroy the data volume, restart, and re-migrate.              |
| `db:migrate`      | Apply migrations to the development database.                  |
| `verify:effect`   | Report whether TypeScript is patched with the Effect LS.       |
| `setup:effect`    | Patch it.                                                      |

## Toolchain

Type checking runs on TypeScript 7 patched by `@effect/tsgo`, so `tsc --noEmit`
reports Effect-specific diagnostics — missing context, leaked requirements,
misused `Effect.provide` — alongside ordinary type errors. Effect _warnings_
fail the build; _suggestions_ do not. Every `pnpm install` restores the
unpatched binary, and the `prepare` script puts it back.

Linting is oxlint with type-aware rules via `oxlint-tsgolint`; formatting is
oxfmt with import sorting.

## Database and tests

MySQL 8.4 runs in Docker, defined in `compose.yaml` and configured entirely from
`.env`. The application connects as `${MYSQL_USER}`; the test harness connects
as `${MYSQL_USER}_test` and owns every database named `${MYSQL_DATABASE}_test_*`.

Test isolation works in three layers:

1. `globalSetup` migrates one throwaway database, reads its DDL back with
   `SHOW CREATE TABLE`, and caches it to `.cache/test-schema.json`. MySQL has no
   `CREATE DATABASE ... TEMPLATE`, so this stands in for it — and it costs one
   statement per table rather than one per accumulated migration.
2. Each test _file_ gets its own database, built by replaying that cached DDL
   and dropped afterwards. Files run in parallel.
3. Each `it.effect` runs in a transaction that is rolled back, so tests within a
   file do not see each other's rows.

Tests live next to the code they cover, as `src/**/*.test.ts`. The `test/`
directory holds the harness and nothing else.

Rollback only undoes DML: MySQL commits implicitly on DDL. A test that creates
or alters a table needs `{ mode: "committed" }` and has to clean up after
itself. The same caveat makes migrations non-atomic — see
`src/database/migrations/README.md`.
