import { randomBytes } from "node:crypto";

import { NodeServices } from "@effect/platform-node";
import { MysqlClient } from "@effect/sql-mysql2";
import { layer, type Vitest } from "@effect/vitest";
import { Config, Data, Effect, Exit, Layer, String } from "effect";
import type { Input as DurationInput } from "effect/Duration";
import type { Scope } from "effect/Scope";
import { SqlClient } from "effect/unstable/sql";
import type { SqlError } from "effect/unstable/sql/SqlError";

import {
  applySchema,
  createDatabase,
  dropDatabase,
  readSchemaCache,
  testMysqlConfig,
} from "./mysql.ts";

export type TestDatabaseLayerOptions = {
  readonly mode?: "rollback" | "committed";
  readonly timeout?: DurationInput;
};

type TestDatabaseServices = MysqlClient.MysqlClient | SqlClient.SqlClient;
type TestDatabaseEnvironment<R = never> = TestDatabaseServices | Scope | R;

export type TestDatabaseIt<R = never> = Vitest.MethodsNonLive<TestDatabaseServices | R>;

class RollbackTransactionError<A, E> extends Data.TaggedError("RollbackTransactionError")<{
  readonly exit: Exit.Exit<A, E>;
}> {}

const databaseLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* testMysqlConfig;
    const maxConnections = yield* Config.int("TEST_MYSQL_MAX_CONNECTIONS").pipe(
      Config.withDefault(2),
    );
    const databaseName = `${config.databasePrefix}suite_${randomBytes(16).toString("hex")}`;

    const schema = yield* readSchemaCache.pipe(Effect.provide(NodeServices.layer));

    yield* Effect.acquireRelease(
      createDatabase(databaseName).pipe(
        Effect.andThen(() => applySchema(databaseName, schema)),
        Effect.tap(() => Effect.logInfo(`Created test database ${databaseName}`)),
      ),
      () =>
        dropDatabase(databaseName).pipe(
          Effect.ignoreCause({
            log: true,
            message: `Failed to drop test database ${databaseName}`,
          }),
        ),
    );

    return MysqlClient.layer({
      host: config.host,
      port: config.port,
      database: databaseName,
      username: config.user,
      password: config.password,
      maxConnections,
      transformResultNames: String.snakeToCamel,
      transformQueryNames: String.camelToSnake,
    });
  }),
);

const rollbackAfter = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, TestDatabaseEnvironment<R>>,
) {
  const sql = yield* SqlClient.SqlClient;
  const exit = yield* sql
    .withTransaction(
      Effect.exit(effect).pipe(
        Effect.flatMap((capturedExit) =>
          Effect.fail(new RollbackTransactionError({ exit: capturedExit })),
        ),
      ),
    )
    .pipe(Effect.catchTag("RollbackTransactionError", (error) => Effect.succeed(error.exit)));

  return yield* Exit.match(exit, {
    onSuccess: Effect.succeed,
    onFailure: Effect.failCause,
  });
});

type WrappedTest<In, Out> = <A, E>(
  effect: Effect.Effect<A, E, In>,
) => Effect.Effect<A, E | SqlError, Out>;

function wrapTest<In, Out>(test: Vitest.Test<Out>, wrap: WrappedTest<In, Out>): Vitest.Test<In> {
  return function wrappedTest(name, run, timeout) {
    test(name, (context) => wrap(run(context)), timeout);
  };
}

function wrapEffectTester<In, Out>(
  tester: Vitest.Tester<Out>,
  wrap: WrappedTest<In, Out>,
): Vitest.Tester<In> {
  const each: Vitest.Tester<In>["each"] = (cases) => {
    const testEach = tester.each(cases);
    return (name, run, timeout) => {
      testEach(name, (input) => wrap(run(input)), timeout);
    };
  };

  const prop: Vitest.Tester<In>["prop"] = (name, arbitraries, run, timeout) => {
    tester.prop(
      name,
      arbitraries,
      (properties, context) => wrap(run(properties, context)),
      timeout,
    );
  };

  return Object.assign(wrapTest(tester, wrap), {
    skip: wrapTest(tester.skip, wrap),
    skipIf: (condition: unknown) => wrapTest(tester.skipIf(condition), wrap),
    runIf: (condition: unknown) => wrapTest(tester.runIf(condition), wrap),
    only: wrapTest(tester.only, wrap),
    each,
    fails: wrapTest(tester.fails, wrap),
    prop,
  });
}

function makeTestDatabaseIt<R>(
  it: Vitest.MethodsNonLive<TestDatabaseServices | R>,
  mode: "rollback" | "committed",
): TestDatabaseIt<R> {
  const effect =
    mode === "rollback"
      ? wrapEffectTester<TestDatabaseEnvironment<R>, TestDatabaseEnvironment<R>>(
          it.effect,
          (testEffect) => rollbackAfter(testEffect),
        )
      : it.effect;

  const layerOverride = <R2, E>(
    nestedLayer: Layer.Layer<R2, E, TestDatabaseServices | R>,
    options?: { readonly timeout?: DurationInput },
  ) => {
    const register = it.layer(nestedLayer, options);

    function wrapped(body: (nestedIt: TestDatabaseIt<R | R2>) => void): void;
    function wrapped(name: string, body: (nestedIt: TestDatabaseIt<R | R2>) => void): void;
    function wrapped(
      first: string | ((nestedIt: TestDatabaseIt<R | R2>) => void),
      second?: (nestedIt: TestDatabaseIt<R | R2>) => void,
    ): void {
      if (typeof first === "function") {
        register((nestedIt) => {
          first(makeTestDatabaseIt<R | R2>(nestedIt, mode));
        });
        return;
      }

      register(first, (nestedIt) => {
        second?.(makeTestDatabaseIt<R | R2>(nestedIt, mode));
      });
    }

    return wrapped;
  };

  return new Proxy(it, {
    get(target, property, receiver) {
      if (property === "effect") return effect;
      if (property === "layer") return layerOverride;

      const forwarded: unknown = Reflect.get(target, property, receiver);
      return forwarded;
    },
  });
}

/**
 * Defines a database-backed Effect Vitest suite.
 *
 * Mirrors Effect Vitest's `layer` API: the suite name is optional, and providing
 * one wraps the body in a `describe` block.
 *
 * The suite gets one temporary MySQL database built from the cached schema. By
 * default each `it.effect` runs inside an outer transaction that is rolled back
 * after the test. Use `{ mode: "committed" }` when committed state must be
 * visible across independent database connections.
 *
 * Rollback mode only undoes DML. MySQL commits implicitly on DDL, so a test that
 * creates or alters a table has to use `{ mode: "committed" }` and clean up
 * after itself, or move to its own suite.
 */
export function testDatabaseLayer(body: (it: TestDatabaseIt) => void): void;
export function testDatabaseLayer(
  options: TestDatabaseLayerOptions,
  body: (it: TestDatabaseIt) => void,
): void;
export function testDatabaseLayer(name: string, body: (it: TestDatabaseIt) => void): void;
export function testDatabaseLayer(
  name: string,
  options: TestDatabaseLayerOptions,
  body: (it: TestDatabaseIt) => void,
): void;
export function testDatabaseLayer(
  first: string | TestDatabaseLayerOptions | ((it: TestDatabaseIt) => void),
  second?: TestDatabaseLayerOptions | ((it: TestDatabaseIt) => void),
  third?: (it: TestDatabaseIt) => void,
): void {
  const name = typeof first === "string" ? first : undefined;
  const options =
    typeof first === "object" ? first : typeof second === "object" ? second : undefined;
  const body = typeof first === "function" ? first : typeof second === "function" ? second : third;

  if (body === undefined) {
    throw new Error("testDatabaseLayer was called without a suite body");
  }

  const register = layer(databaseLayer, { timeout: options?.timeout ?? "30 seconds" });
  const mode = options?.mode ?? "rollback";
  const run = (it: Vitest.MethodsNonLive<TestDatabaseServices>) => {
    body(makeTestDatabaseIt(it, mode));
  };

  if (name === undefined) {
    register(run);
    return;
  }

  register(name, run);
}
