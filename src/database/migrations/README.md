# Migration conventions

The engine's own tables — `catalog`, `journal`, `documents`, `index_entries` —
follow §3.2 of `PLAN.md` verbatim rather than the conventions below. Their shape
is part of the storage design and is quoted there as DDL, down to the plural
names and the explicit `ROW_FORMAT`. The conventions apply to everything else.

Files are named `<id>_<name>.ts` and are discovered from disk by
`MysqlMigrator.fromFileSystem`. Each one default-exports an `Effect` that runs
against the current `SqlClient`.

- Table names are singular, e.g. `example`, `journal`, `document`
- Primary key columns are named after the table, e.g. `example.example_id`
- Foreign key columns reuse the referenced primary key's name, e.g.
  `example_id REFERENCES example (example_id)`
- Use UUID v7 for identifiers, generated in application code via
  `Crypto.randomUUIDv7`. MySQL has no UUID v7 function, and `UUID()` produces
  v1, which does not sort by creation time.
- Store UUIDs as `CHAR(36)`
- Use `TIMESTAMP(6)` for timestamps. MySQL stores `TIMESTAMP` in UTC and
  converts on read; `DATETIME` does not, so it carries no zone at all.
- Tables should have `created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)`
- Tables whose rows can be updated should also have an `updated_at` column
- Prefer explicit constraint and index names when code or error handling needs
  to reference them
- Specify `ENGINE = InnoDB` explicitly. It is the default, but transactions
  depend on it and nothing else should silently take its place.

## MySQL caveat: migrations are not atomic

The migrator wraps each run in a transaction, but MySQL commits implicitly on
every DDL statement. A migration that fails halfway leaves the statements before
the failure applied and the migration itself unrecorded. Keep each migration to
a single DDL statement where you can, and expect to repair by hand rather than
by rerunning.
