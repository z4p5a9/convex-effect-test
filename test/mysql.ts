/**
 * Administrative plumbing for test databases.
 *
 * MySQL has no equivalent of Postgres' `CREATE DATABASE ... TEMPLATE`, so the
 * schema is cloned rather than copied: `globalSetup` migrates one throwaway
 * database, reads its DDL back with `SHOW CREATE TABLE`, and caches it. Each
 * test file then builds its own database by replaying that cached DDL, which
 * costs one statement per table instead of one per accumulated migration.
 *
 * All DDL runs as root. The test account deliberately holds no global
 * privileges; root grants it access to each database as that database is
 * created.
 */
import { fileURLToPath } from "node:url";

import { NodeServices } from "@effect/platform-node";
import { MysqlClient, MysqlMigrator } from "@effect/sql-mysql2";
import { Config, Effect, FileSystem, Layer, Redacted, Schema, String } from "effect";
import { SqlClient } from "effect/unstable/sql";
import type { Row } from "effect/unstable/sql/SqlConnection";

// Introspection queries return fixed, well-known shapes, but they are still
// decoded rather than asserted: a generic on `sql` is only a compile-time claim.
const decodeNamedRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String })),
);
const decodeCreateTableRow = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ "Create Table": Schema.String })]),
);

const migrationsDirectory = fileURLToPath(new URL("../src/database/migrations", import.meta.url));
const schemaCacheDirectory = fileURLToPath(new URL("../.cache", import.meta.url));
const schemaCacheFile = fileURLToPath(new URL("../.cache/test-schema.json", import.meta.url));

export const testMysqlConfig = Config.unwrap({
  host: Config.string("MYSQL_HOST").pipe(Config.withDefault("127.0.0.1")),
  port: Config.port("MYSQL_HOST_PORT"),

  rootPassword: Config.redacted("MYSQL_ROOT_PASSWORD"),

  database: Config.string("MYSQL_DATABASE"),
  user: Config.string("MYSQL_USER"),
  password: Config.redacted("MYSQL_PASSWORD"),
}).pipe(
  Config.map((config) => ({
    host: config.host,
    port: config.port,

    rootUser: "root",
    rootPassword: config.rootPassword,

    user: `${config.user}_test`,
    password: Redacted.make(`${Redacted.value(config.password)}_test`),
    databasePrefix: `${config.database}_test_`,
  })),
);

function quoteIdentifier(identifier: string) {
  return `\`${identifier.replaceAll("`", "``")}\``;
}

function quoteString(value: string) {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
}

const withAdmin = Effect.fnUntraced(function* <A, E>(
  effect: Effect.Effect<A, E, SqlClient.SqlClient | MysqlClient.MysqlClient>,
) {
  const config = yield* testMysqlConfig;
  const context = yield* Layer.build(
    MysqlClient.layer({
      host: config.host,
      port: config.port,
      database: "mysql",
      username: config.rootUser,
      password: config.rootPassword,
      maxConnections: 1,
    }),
  );

  return yield* Effect.provide(effect, context);
}, Effect.scoped);

export const createDatabase = Effect.fnUntraced(function* (database: string) {
  const config = yield* testMysqlConfig;
  const sql = yield* SqlClient.SqlClient;

  yield* sql.unsafe(
    `create database ${quoteIdentifier(database)} character set utf8mb4 collate utf8mb4_0900_ai_ci`,
  );
  yield* sql.unsafe(
    `grant all privileges on ${quoteIdentifier(database)}.* to ${quoteString(config.user)}@'%'`,
  );
}, withAdmin);

export const dropDatabase = Effect.fnUntraced(function* (database: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`drop database if exists ${quoteIdentifier(database)}`);
}, withAdmin);

export const sweepTestDatabases = withAdmin(
  Effect.gen(function* () {
    const config = yield* testMysqlConfig;
    const sql = yield* SqlClient.SqlClient;
    const databases = yield* decodeNamedRows(
      yield* sql`
      select schema_name as name
      from information_schema.schemata
      where left(schema_name, ${config.databasePrefix.length}) = ${config.databasePrefix}
      order by schema_name
    `,
    );

    yield* Effect.forEach(
      databases,
      (database) => sql.unsafe(`drop database if exists ${quoteIdentifier(database.name)}`),
      { concurrency: 1 },
    );
  }),
);

export const migrateDatabase = Effect.fnUntraced(function* (database: string) {
  const config = yield* testMysqlConfig;
  const migrationLayer = MysqlMigrator.layer({
    loader: MysqlMigrator.fromFileSystem(migrationsDirectory),
  }).pipe(
    Layer.provideMerge(
      MysqlClient.layer({
        host: config.host,
        port: config.port,
        database,
        username: config.user,
        password: config.password,
        maxConnections: 1,
        transformResultNames: String.snakeToCamel,
        transformQueryNames: String.camelToSnake,
      }),
    ),
    Layer.provide(NodeServices.layer),
  );

  yield* Effect.scoped(Layer.build(migrationLayer));
}, Effect.asVoid);

/**
 * Reads a migrated database back as a list of `CREATE TABLE` statements.
 *
 * The migrations bookkeeping table is included, structure only. Suites replay
 * this DDL instead of running migrations, so they never read those rows.
 */
export const captureSchema = Effect.fnUntraced(function* (database: string) {
  const sql = yield* SqlClient.SqlClient;

  const tables = yield* decodeNamedRows(
    yield* sql`
    select table_name as name
    from information_schema.tables
    where table_schema = ${database} and table_type = 'BASE TABLE'
    order by table_name
  `,
  );

  return yield* Effect.forEach(
    tables,
    (table) =>
      sql
        .unsafe<Row>(
          `show create table ${quoteIdentifier(database)}.${quoteIdentifier(table.name)}`,
        )
        .pipe(
          Effect.flatMap(decodeCreateTableRow),
          Effect.map(([row]) => row["Create Table"]),
        ),
    { concurrency: 1 },
  );
}, withAdmin);

/**
 * Replays captured DDL into an empty database.
 *
 * Uses a dedicated single-connection client: `foreign_key_checks` is a session
 * variable, so on a pooled client the tables could be created on connections
 * where it was never disabled.
 */
export const applySchema = Effect.fnUntraced(function* (
  database: string,
  statements: ReadonlyArray<string>,
) {
  const config = yield* testMysqlConfig;
  const context = yield* Layer.build(
    MysqlClient.layer({
      host: config.host,
      port: config.port,
      database,
      username: config.user,
      password: config.password,
      maxConnections: 1,
    }),
  );

  yield* Effect.provide(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql.unsafe("set foreign_key_checks = 0");
      yield* Effect.forEach(statements, (statement) => sql.unsafe(statement), { concurrency: 1 });
    }),
    context,
  );
}, Effect.scoped);

const SchemaCache = Schema.fromJsonString(Schema.Array(Schema.String));
const encodeSchemaCache = Schema.encodeSync(SchemaCache);
const decodeSchemaCache = Schema.decodeUnknownEffect(SchemaCache);

export const writeSchemaCache = Effect.fnUntraced(function* (statements: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;

  yield* fs.makeDirectory(schemaCacheDirectory, { recursive: true });
  yield* fs.writeFileString(schemaCacheFile, encodeSchemaCache(statements));
});

export const readSchemaCache = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;

  return yield* decodeSchemaCache(yield* fs.readFileString(schemaCacheFile));
});
