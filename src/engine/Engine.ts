/**
 * The engine, PLAN.md Parts 4 and 5: catalog bootstrap, the serial committer,
 * query execution with read set capture, and in-process subscriptions fed by
 * the journal tail.
 *
 * Everything after commit consumes the journal tail. The commit hook is only a
 * doorbell; the matcher reads `journal` rows past its checkpoint, so replay,
 * async consumers, and multiple processes stay a change of implementation.
 */
import { Clock, Effect, Exit, Queue, Ref, Schema, type Scope, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";

import { bootstrapCatalog, type CatalogMeta } from "#src/engine/Catalog";
import { decodeChangeSet } from "#src/engine/ChangeSet";
import { makeCommitter, type Committer } from "#src/engine/Committer";
import { identityHandle, makeDbRead, type MutationCtx, type QueryCtx } from "#src/engine/Db";
import { diffResults, isEmptyDelta, type ResultDelta, type ResultEntry } from "#src/engine/Diff";
import { EngineStartupError, type CatalogMismatch } from "#src/engine/Errors";
import {
  functionName,
  type ApiTree,
  type ArgsOf,
  type ErrorOf,
  type MutationDef,
  type QueryDef,
  type ResultOf,
} from "#src/engine/Functions";
import { readSetMatches, ReadSetBuilder, type ReadSet } from "#src/engine/ReadSet";
import type { SchemaDef } from "#src/engine/SchemaDef";
import { readJournalAfter, readJournalHead } from "#src/engine/Storage";

export interface Subscription<A> {
  readonly initial: ReadonlyArray<A>;
  readonly changes: Stream.Stream<ResultDelta<A>>;
}

/**
 * Stand-in for a handler's typed error at the engine's untyped boundary; the
 * public surface narrows it back to `ErrorOf<F>`.
 */
export interface HandlerError {
  readonly _tag?: string;
}

/** Variance-safe constraints: concrete defs match these loose shapes. */
type AnyQuery<S extends SchemaDef> = {
  readonly kind: "query";
  readonly args: Schema.Struct.Fields;
  readonly handler: (ctx: QueryCtx<S>, args: never) => Effect.Effect<unknown, unknown>;
};
type AnyMutation<S extends SchemaDef> = {
  readonly kind: "mutation";
  readonly args: Schema.Struct.Fields;
  readonly version: number;
  readonly handler: (ctx: MutationCtx<S>, args: never) => Effect.Effect<unknown, unknown>;
};

type RuntimeQuery = QueryDef<SchemaDef, Schema.Struct.Fields, unknown, HandlerError>;
type RuntimeMutation = MutationDef<SchemaDef, Schema.Struct.Fields, unknown, HandlerError>;

type SubscribableResult = ReadonlyArray<{ readonly id: string }>;

export interface Engine<S extends SchemaDef> {
  readonly runQuery: <Q extends AnyQuery<S>>(
    query: Q,
    args: ArgsOf<Q>,
  ) => Effect.Effect<ResultOf<Q>, ErrorOf<Q>>;

  readonly runMutation: <M extends AnyMutation<S>>(
    mutation: M,
    args: ArgsOf<M>,
  ) => Effect.Effect<ResultOf<M>, ErrorOf<M>>;

  readonly subscribe: <Q extends AnyQuery<S>>(
    query: Q,
    args: ArgsOf<Q>,
  ) => ResultOf<Q> extends SubscribableResult
    ? Effect.Effect<Subscription<ResultOf<Q>[number]>, ErrorOf<Q>, Scope.Scope>
    : never;
}

type SubscriptionState = {
  readonly def: RuntimeQuery;
  readonly args: unknown;
  readonly queue: Queue.Queue<ResultDelta<unknown>>;
  readSet: ReadSet;
  entries: ReadonlyArray<ResultEntry>;
};

type QueryExecution = {
  readonly value: unknown;
  readonly readSet: ReadSet;
  readonly entries: ReadonlyArray<ResultEntry>;
};

export type EngineOptions<S extends SchemaDef> = {
  readonly schema: S;
  /** Present for symmetry with the plan; `defineApi` names functions by side effect. */
  readonly api?: ApiTree | undefined;
};

const decodePageSize = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Struct({ pageSize: Schema.Number })]),
);

/**
 * PLAN.md §6.2: fail startup with a clear message when the server's index key
 * limit cannot hold a full 1024-byte `index_entries` key, rather than failing
 * on the first long key in production.
 */
const checkIndexKeyLimit = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const rows = yield* Effect.orDie(sql`SELECT @@innodb_page_size AS page_size`);
  const [row] = yield* Effect.orDie(decodePageSize(rows));

  return yield* row.pageSize < 8192
    ? Effect.fail(
        new EngineStartupError({
          reason:
            `innodb_page_size is ${row.pageSize}; the index_entries primary key needs ` +
            `an index key limit of at least 1536 bytes, which requires 8K pages or larger`,
        }),
      )
    : Effect.void;
});

const decodeArgsFor = (def: RuntimeQuery | RuntimeMutation) =>
  // Args field schemas are plain scalars; the generic `Struct.Fields` type is
  // what widens the error and requirements channels.
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
  Schema.decodeUnknownEffect(Schema.Struct(def.args)) as (
    input: unknown,
  ) => Effect.Effect<unknown, Schema.SchemaError>;

const decodeArgs = (def: RuntimeQuery | RuntimeMutation, args: unknown) =>
  Effect.orDie(decodeArgsFor(def)(args));

const requireName = (def: RuntimeQuery | RuntimeMutation): Effect.Effect<string> => {
  const name = functionName(def);
  return name === undefined
    ? Effect.die(
        new Error("function has no api path; every function must be placed in a defineApi tree"),
      )
    : Effect.succeed(name);
};

export const makeEngine = <S extends SchemaDef>(
  options: EngineOptions<S>,
): Effect.Effect<
  Engine<S>,
  EngineStartupError | CatalogMismatch,
  SqlClient.SqlClient | Scope.Scope
> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    yield* checkIndexKeyLimit(sql);
    const catalog: CatalogMeta = yield* bootstrapCatalog(options.schema).pipe(
      Effect.catchTag("SqlError", Effect.die),
      Effect.catchTag("SchemaError", Effect.die),
    );

    // The doorbell only signals "the journal grew"; sliding capacity 1 is
    // enough because the tail always reads everything past its checkpoint.
    const doorbell = yield* Queue.make<void>({ capacity: 1, strategy: "sliding" });
    const committer: Committer = yield* Effect.orDie(
      makeCommitter(catalog, {
        onCommit: () => Effect.asVoid(Queue.offer(doorbell, undefined)),
      }),
    );

    const registry = yield* Ref.make<ReadonlyArray<SubscriptionState>>([]);

    // -----------------------------------------------------------------------
    // Query execution with read set capture
    // -----------------------------------------------------------------------

    const executeQuery = (
      def: RuntimeQuery,
      args: unknown,
    ): Effect.Effect<QueryExecution, HandlerError> =>
      Effect.gen(function* () {
        const readSet = new ReadSetBuilder();
        const now = yield* Clock.currentTimeMillis;
        const ctx: QueryCtx<SchemaDef> = {
          db: makeDbRead(catalog, readSet, sql),
          identity: identityHandle,
          now,
        };

        // One transaction per execution, so multi-statement queries read one
        // snapshot. The handler's own failure is an ordinary outcome; an
        // infrastructure failure dies.
        // The runtime args were validated against the def's own schema.
        // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
        const typedArgs = args as never;
        const exit = yield* Effect.orDie(
          sql.withTransaction(Effect.exit(def.handler(ctx, typedArgs))),
        );
        if (Exit.isFailure(exit)) {
          return yield* Effect.failCause(exit.cause);
        }

        const value = exit.value;
        const entries: Array<ResultEntry> = Array.isArray(value)
          ? value.map((element: { readonly id?: string }) => {
              const id = typeof element.id === "string" ? element.id : "";
              return { id, version: readSet.versionOf(id) ?? 0n, value: element };
            })
          : [];

        return { value, readSet: readSet.build(), entries };
      });

    // -----------------------------------------------------------------------
    // The journal tail consumer: match, re-execute, diff, emit
    // -----------------------------------------------------------------------

    const processEntry = Effect.fnUntraced(function* (entry: {
      readonly txId: bigint;
      readonly changeSetBlob: Uint8Array;
    }) {
      const changeSet = decodeChangeSet(entry.txId, entry.changeSetBlob);
      const subscriptions = yield* Ref.get(registry);

      for (const subscription of subscriptions) {
        if (!readSetMatches(subscription.readSet, changeSet)) continue;

        const execution = yield* Effect.exit(executeQuery(subscription.def, subscription.args));
        if (Exit.isFailure(execution)) {
          yield* Effect.logWarning(
            "subscription re-execution failed; the subscription is now stale",
            execution.cause,
          );
          continue;
        }

        const delta = diffResults(entry.txId, subscription.entries, execution.value.entries);
        subscription.readSet = execution.value.readSet;
        subscription.entries = execution.value.entries;

        if (!isEmptyDelta(delta)) {
          yield* Queue.offer(subscription.queue, delta);
        }
      }
    });

    const head = yield* Effect.orDie(readJournalHead(sql));
    const checkpoint = yield* Ref.make(head.lastTxId);

    const tailLoop = Effect.forever(
      Effect.gen(function* () {
        yield* Queue.take(doorbell);
        const from = yield* Ref.get(checkpoint);
        const entries = yield* Effect.orDie(readJournalAfter(sql, from));
        for (const entry of entries) {
          yield* processEntry(entry);
          yield* Ref.set(checkpoint, entry.txId);
        }
      }),
    );
    yield* Effect.forkScoped(tailLoop);

    // -----------------------------------------------------------------------
    // Public surface
    // -----------------------------------------------------------------------

    const runQuery = (def: RuntimeQuery, args: unknown) =>
      Effect.gen(function* () {
        const decoded = yield* decodeArgs(def, args);
        const execution = yield* executeQuery(def, decoded);
        return execution.value;
      });

    const runMutation = (def: RuntimeMutation, args: unknown) =>
      Effect.gen(function* () {
        const name = yield* requireName(def);
        const decoded = yield* decodeArgs(def, args);
        const result = yield* committer.commit(name, def.version, (ctx) => {
          // The runtime args were validated against the def's own schema.
          // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
          const typedArgs = decoded as never;
          return def.handler(ctx, typedArgs);
        });
        return result.value;
      });

    const subscribe = (def: RuntimeQuery, args: unknown) =>
      Effect.gen(function* () {
        const decoded = yield* decodeArgs(def, args);
        const execution = yield* executeQuery(def, decoded);
        if (!Array.isArray(execution.value)) {
          return yield* Effect.die(
            new Error("only queries returning an array of documents can be subscribed to"),
          );
        }

        const queue = yield* Queue.make<ResultDelta<unknown>>();
        const state: SubscriptionState = {
          def,
          args: decoded,
          queue,
          readSet: execution.readSet,
          entries: execution.entries,
        };

        yield* Ref.update(registry, (subscriptions) => [...subscriptions, state]);
        yield* Effect.addFinalizer(() =>
          Effect.andThen(
            Ref.update(registry, (subscriptions) =>
              subscriptions.filter((existing) => existing !== state),
            ),
            Effect.asVoid(Queue.shutdown(queue)),
          ),
        );

        const subscription: Subscription<unknown> = {
          initial: execution.value,
          changes: Stream.fromQueue(queue),
        };
        return subscription;
      });

    // The typed public surface over the untyped runtime core: the one place
    // the engine asserts, mirrored by the variance-safe constraints above.
    /* oxlint-disable typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion */
    const engine: Engine<S> = {
      runQuery: runQuery as Engine<S>["runQuery"],
      runMutation: runMutation as Engine<S>["runMutation"],
      subscribe: subscribe as Engine<S>["subscribe"],
    };
    /* oxlint-enable typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion */
    return engine;
  });
