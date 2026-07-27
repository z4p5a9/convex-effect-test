# convex-effect-test

A Convex-style embedded backend engine experiment, built on Effect v4 and MySQL.
The design and acceptance criteria live in `PLAN.md`; the engine lives in
`src/engine/`.

## The engine

Every successful mutation produces one change set; the journal stores those as
immutable, totally ordered facts, and everything downstream — index
maintenance, subscriptions — consumes them. Handlers are Effect programs of
shape `(ctx, args) => Effect<A, E, never>`: the empty requirements channel is
the determinism sandbox.

| Module                | What it is                                                             |
| --------------------- | ---------------------------------------------------------------------- |
| `KeyEncoding.ts`      | Order-preserving byte encoding for index keys. Frozen by test vectors. |
| `SchemaDef.ts`        | `defineSchema` / `collection` / `Id`, the implicit `by_id` index.      |
| `Catalog.ts`          | Startup bootstrap: stable entity ids, refusal on changed definitions.  |
| `Storage.ts`          | The four tables; scans, point reads, `applyChangeSet`, journal rows.   |
| `Committer.ts`        | The serial committer: explicit `tx_id`, buffered writes, change sets.  |
| `Functions.ts`        | `query` / `mutation` constructors and `defineApi` naming.              |
| `Engine.ts`           | Query execution with read sets, journal tail, subscriptions, diffing.  |
| `Conformance.test.ts` | The §6.2 MySQL conformance suite the storage design rests on.          |
| `Engine.test.ts`      | Acceptance: range scans, write correctness, journal (§8.3–8.5).        |
| `Reactivity.test.ts`  | Acceptance: subscription deltas, negative cases, `take` (§8.6–8.9).    |

`src/engine/testkit.ts` holds the example schema and api from PLAN.md §3.3 and
is the quickest way to see the surface in use.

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
