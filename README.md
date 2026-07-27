# Convex-style Effect engine

An embedded transactional backend engine for one application, built on Effect v4 and MySQL 8.4.
The MVP provides declared schemas and indexes, deterministic query and mutation handlers, an
immutable transaction journal, and precise in-process live queries.

## Getting started

```sh
mise install                 # Node version pinned by mise.toml
pnpm install                 # also patches TypeScript with the Effect LS
cp .env.example .env         # then edit the passwords
pnpm db:up                   # start MySQL
pnpm db:migrate              # apply migrations to the dev database
pnpm check                   # format, lint, typecheck, test
```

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

`src/database/Database.test.ts` verifies layer 3 by having two tests insert the
same value into a unique column.

Tests live next to the code they cover, as `src/**/*.test.ts`. The `test/`
directory holds the harness and nothing else.

Rollback only undoes DML: MySQL commits implicitly on DDL. A test that creates
or alters a table needs `{ mode: "committed" }` and has to clean up after
itself. The same caveat makes migrations non-atomic — see
`src/database/migrations/README.md`.

The acceptance suite also pins the MySQL behavior the storage format depends on: JSON number
fidelity, exact `BIGINT UNSIGNED` handling, bytewise `VARBINARY` ordering, `BINARY(16)` ids,
clustered range scans, pooled visibility, and restart-safe transaction sequencing.

## Library surface

The public API is exported from `src/index.ts`:

```ts
import { Effect, Schema } from "effect";
import {
  Id,
  collection,
  defineApi,
  defineSchema,
  makeEngine,
  mutation,
  query,
} from "./src/index.ts";

const schema = defineSchema({
  orders: collection({
    customerId: Id("customers"),
    status: Schema.Literals(["open", "paid"]),
    placedAt: Schema.Number,
  }).index("by_customer_status", ["customerId", "status", "placedAt"]),
});

const openOrders = query({
  args: { customerId: Id("customers") },
  handler: (ctx, { customerId }) =>
    ctx.db.orders
      .withIndex("by_customer_status", (key) =>
        key.eq("customerId", customerId).eq("status", "open"),
      )
      .order("desc")
      .take(3),
});

const placeOrder = mutation({
  args: { customerId: Id("customers") },
  handler: (ctx, { customerId }) =>
    ctx.db.orders.insert({
      customerId,
      status: "open",
      placedAt: ctx.now,
    }),
});

const api = defineApi({ orders: { openOrders, placeOrder } });

const program = Effect.scoped(
  Effect.gen(function* () {
    const engine = yield* makeEngine(schema, api);
    // engine.query(...), engine.mutation(...), engine.subscribe(...)
  }),
);
```

Queries expose only bounded terminals (`take` and `first`); there is no unbounded scan operation.
Mutation writes are validated before storage and commit together with index maintenance and one
journal row. A subscription records its dynamic point/range read set, re-executes only when a
committed change intersects it, and emits positional added/removed/updated deltas.
