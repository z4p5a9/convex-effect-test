import { fileURLToPath } from "node:url";

import { MysqlClient, MysqlMigrator } from "@effect/sql-mysql2";
import { Config, Layer, String } from "effect";

const migrationsDirectory = fileURLToPath(new URL("./migrations", import.meta.url));

/**
 * The application database: a mysql2 client with migrations applied.
 *
 * Requires a `FileSystem`, because migrations are discovered from disk. Provide
 * `NodeServices.layer` (or `NodeFileSystem.layer`) at the application boundary.
 *
 * Unlike the Postgres migrator, `MysqlMigrator` cannot dump a schema file, so
 * there is no `schemaDirectory` here and no checked-in `_schema.sql`. The
 * migration files are the only description of the schema.
 */
export const Database = {
  layer: MysqlMigrator.layer({
    loader: MysqlMigrator.fromFileSystem(migrationsDirectory),
  }).pipe(
    Layer.provideMerge(
      MysqlClient.layerConfig({
        host: Config.string("MYSQL_HOST").pipe(Config.withDefault("127.0.0.1")),
        port: Config.port("MYSQL_HOST_PORT"),
        database: Config.string("MYSQL_DATABASE"),
        username: Config.string("MYSQL_USER"),
        password: Config.redacted("MYSQL_PASSWORD"),
        maxConnections: Config.int("MYSQL_MAX_CONNECTIONS").pipe(Config.withDefault(10)),
        transformResultNames: Config.succeed(String.snakeToCamel),
        transformQueryNames: Config.succeed(String.camelToSnake),
      }),
    ),
  ),
} as const;
