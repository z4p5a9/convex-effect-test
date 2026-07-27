/**
 * The engine: catalog bootstrap, the committer, the journal tail, and the
 * subscription dispatcher, assembled.
 *
 * Everything after commit consumes the journal tail. The committer never hands
 * a change set directly to the subscription matcher, even though in one process
 * that would work and be simpler: the tail is fed a wake-up signal and then
 * *reads the journal*. That is what makes multiple processes, replay, and async
 * consumers a change of implementation rather than of shape.
 */
import { Deferred, Effect, Queue, Ref, Schema } from "effect";
import type { Scope } from "effect";
import { SqlClient } from "effect/unstable/sql";

import type {
  Catalog,
  CatalogMismatch,
  SchemaInvalid,
  StorageIncompatible,
} from "#src/engine/Catalog";
import * as CatalogBootstrap from "#src/engine/Catalog";
import * as Committer from "#src/engine/Committer";
import type { Execution } from "#src/engine/Db";
import { makeMutationCtx, makeQueryCtx } from "#src/engine/Db";
import type {
  ArgsOf,
  ArgsSchema,
  Collections,
  EngineSchema,
  MutationDefinition,
  QueryDefinition,
} from "#src/engine/Definition";
import type { ResultEntry } from "#src/engine/Diff";
import * as ReadSet from "#src/engine/ReadSet";
import type { JournalEntry } from "#src/engine/Storage";
import * as Storage from "#src/engine/Storage";
import type { Row, Subscription } from "#src/engine/Subscriptions";
import * as Subscriptions from "#src/engine/Subscriptions";
import { coerce } from "#src/engine/Unsafe";

/** How many journal rows the tail reads per round trip. */
const tailBatchSize = 256;

export interface Engine<C extends Collections> {
  readonly catalog: Catalog;

  readonly query: <A extends ArgsSchema, Result, E>(
    query: QueryDefinition<C, A, Result, E>,
    args: ArgsOf<A>,
  ) => Effect.Effect<Result, E>;

  readonly mutation: <A extends ArgsSchema, Result, E>(
    mutation: MutationDefinition<C, A, Result, E>,
    args: ArgsOf<A>,
  ) => Effect.Effect<Result, E>;

  /**
   * A live view of a query's result.
   *
   * Only queries returning a list of documents can be subscribed to: the delta
   * is positional, and positions need an order.
   */
  readonly subscribe: <A extends ArgsSchema, Result extends Row, E>(
    query: QueryDefinition<C, A, ReadonlyArray<Result>, E>,
    args: ArgsOf<A>,
  ) => Effect.Effect<Subscription<Result>, E, Scope.Scope>;

  /**
   * Resolves once every transaction committed so far has been read back off the
   * journal and dispatched.
   *
   * Dispatch is asynchronous by design — the tail may lag. This is how a caller
   * that needs to observe its effects waits for them without the engine having
   * to make commit and dispatch one step.
   */
  readonly settled: Effect.Effect<void>;

  /** The journal tail, from a checkpoint. Everything downstream reads this. */
  readonly journal: (afterTxId: bigint) => Effect.Effect<ReadonlyArray<JournalEntry>>;
}

const argDecoders = new WeakMap<
  ArgsSchema,
  (input: unknown) => Effect.Effect<Record<string, unknown>>
>();

/**
 * Arguments are decoded, not trusted.
 *
 * A mismatch is a defect rather than a failure: the caller's own types already
 * describe the shape, so getting it wrong is a bug and not a case to handle.
 */
const decodeArgs = (args: ArgsSchema, input: unknown) => {
  const existing = argDecoders.get(args);
  if (existing !== undefined) return existing(input);

  const decode = Schema.decodeUnknownEffect(Schema.Struct(args));
  const decoder = (value: unknown) =>
    Effect.orDie(Effect.map(decode(value), (decoded) => coerce<Record<string, unknown>>(decoded)));

  argDecoders.set(args, decoder);
  return decoder(input);
};

/**
 * Builds an engine against the current `SqlClient`.
 *
 * Scoped: the journal tail runs as a forked fiber for the life of the scope.
 */
export const make = Effect.fnUntraced(function* <C extends Collections>(schema: EngineSchema<C>) {
  const client = yield* SqlClient.SqlClient;
  const storage = Storage.make(client);

  const start = yield* storage.lastCommitted;
  const catalog = yield* CatalogBootstrap.bootstrap({
    sql: client.withoutTransforms(),
    specs: schema.specs,
    createdTx: start.txId,
  });

  const registry = yield* Subscriptions.make();

  // The wake-up signal. It carries a transaction id and a latch, never a change
  // set: the tail reads the journal.
  const signals = yield* Queue.unbounded<{
    readonly txId: bigint;
    readonly dispatched: Deferred.Deferred<void>;
  }>();

  const idle = yield* Deferred.make<void>();
  yield* Deferred.succeed(idle, undefined);
  const pending = yield* Ref.make(idle);
  const checkpoint = yield* Ref.make(start.txId);

  const committer = yield* Committer.make({
    sql: client,
    storage,
    catalog,
    onCommitted: (txId) =>
      Effect.gen(function* () {
        const dispatched = yield* Deferred.make<void>();
        yield* Ref.set(pending, dispatched);
        yield* Queue.offer(signals, { txId, dispatched });
      }),
  });

  const drainTo = Effect.fnUntraced(function* (target: bigint) {
    let position = yield* Ref.get(checkpoint);

    while (position < target) {
      const entries = yield* storage.readJournal(position, tailBatchSize);
      if (entries.length === 0) break;

      for (const entry of entries) {
        yield* registry.dispatch(entry.changeSet);
        position = entry.txId;
      }

      yield* Ref.set(checkpoint, position);
    }
  });

  yield* Effect.forkScoped(
    Effect.forever(
      Effect.gen(function* () {
        const signal = yield* Queue.take(signals);
        yield* drainTo(signal.txId);
        yield* Deferred.succeed(signal.dispatched, undefined);
      }),
    ),
  );

  const executeQuery = <A extends ArgsSchema, Result, E>(
    definition: QueryDefinition<C, A, Result, E>,
    args: ArgsOf<A>,
  ) =>
    Effect.gen(function* () {
      const decoded = yield* decodeArgs(definition.args, args);

      // A query has no transaction of its own, so its clock is the last
      // committed transaction's. That keeps `ctx.now` constant across
      // re-executions of the same state instead of manufacturing a difference.
      const { txTime } = yield* committer.lastCommitted;

      const recorder = ReadSet.makeRecorder();
      const execution: Execution = { storage, catalog, recorder, now: txTime };

      const value = yield* definition.handler(makeQueryCtx(execution), coerce<ArgsOf<A>>(decoded));

      return { value, readSet: recorder.snapshot() };
    });

  const engine: Engine<C> = {
    catalog,

    query: (definition, args) => Effect.map(executeQuery(definition, args), (run) => run.value),

    mutation: (definition, args) =>
      Effect.gen(function* () {
        const decoded = yield* decodeArgs(definition.args, args);

        const committed = yield* committer.commit({
          name: definition.name,
          version: definition.version,
          run: (execution, writer) =>
            definition.handler(makeMutationCtx(execution, writer), coerce(decoded)),
        });

        return committed.value;
      }),

    subscribe: (definition, args) => {
      const execute = Effect.map(executeQuery(definition, args), (run) => ({
        entries: run.value.map(
          (document): ResultEntry<Row> => ({
            id: document._id,
            version: document._version,
            value: document,
          }),
        ),
        readSet: run.readSet,
      }));

      // The element type is recovered here: `register` is generic in the row
      // type, and the generator body cannot name this signature's parameter.
      return coerce(
        committer.serialize(
          Effect.gen(function* () {
            // Taken under the committer lock, so the first result and the point it
            // reflects cannot be separated by a commit.
            const { txId } = yield* committer.lastCommitted;
            const first = yield* execute;
            return yield* registry.register(txId, first, Effect.orDie(execute));
          }),
        ),
      );
    },

    settled: Effect.flatMap(Ref.get(pending), Deferred.await),

    journal: (afterTxId) => storage.readJournal(afterTxId, tailBatchSize),
  };

  return engine;
});

export type { CatalogMismatch, SchemaInvalid, StorageIncompatible };
