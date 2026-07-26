import { randomBytes } from "node:crypto";

import { NodeServices } from "@effect/platform-node";
import { Effect } from "effect";

import {
  captureSchema,
  createDatabase,
  dropDatabase,
  migrateDatabase,
  sweepTestDatabases,
  testMysqlConfig,
  writeSchemaCache,
} from "./mysql.ts";

/**
 * Migrates one throwaway database, caches its DDL for the suites to replay, and
 * removes every test database on the way in and on the way out.
 */
export default async function setup() {
  const templateDatabase = await Effect.runPromise(
    Effect.map(
      testMysqlConfig,
      (config) => `${config.databasePrefix}template_${randomBytes(16).toString("hex")}`,
    ),
  );

  await Effect.runPromise(sweepTestDatabases);
  await Effect.runPromise(createDatabase(templateDatabase));
  await Effect.runPromise(migrateDatabase(templateDatabase));

  await Effect.runPromise(
    captureSchema(templateDatabase).pipe(
      Effect.flatMap(writeSchemaCache),
      Effect.provide(NodeServices.layer),
    ),
  );

  await Effect.runPromise(dropDatabase(templateDatabase));

  return async () => {
    await Effect.runPromise(sweepTestDatabases);
  };
}
