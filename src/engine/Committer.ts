/**
 * The serial committer (§4.4).
 *
 * Mutations execute inside the committer, one at a time, within the MySQL
 * transaction. This is not a shortcut around the design: the end state already
 * defines serial execution inside the committer as the fallback path when a
 * snapshot has fallen off the delta ring, and the MVP simply always takes that
 * path. Read sets are still captured, because subscriptions need them, so
 * adding optimistic execution later is additive rather than a rewrite.
 *
 * `tx_id` is assigned here and nowhere else, explicitly, never by
 * `AUTO_INCREMENT`. Moving the assignment to a database-held sequence later
 * touches this one function.
 */
import { Clock, Effect, Ref, Semaphore } from "effect";
import type { SqlClient } from "effect/unstable/sql";

import type { Catalog } from "#src/engine/Catalog";
import type { ChangeSet } from "#src/engine/ChangeSet";
import * as Conflicts from "#src/engine/Conflicts";
import type { Execution, Writer } from "#src/engine/Db";
import { apply, makeWriter } from "#src/engine/Db";
import * as ReadSet from "#src/engine/ReadSet";
import type { Storage } from "#src/engine/Storage";

export type CommitResult<A> = {
  readonly value: A;
  readonly txId: bigint;
  readonly txTime: number;
  readonly changeSet: ChangeSet;
  readonly readSet: ReadSet.ReadSet;
};

export interface Committer {
  readonly lastCommitted: Effect.Effect<{ readonly txId: bigint; readonly txTime: number }>;

  readonly commit: <A, E>(options: {
    readonly name: string;
    readonly version: number;
    readonly run: (execution: Execution, writer: Writer) => Effect.Effect<A, E>;
  }) => Effect.Effect<CommitResult<A>, E>;

  /**
   * Runs an effect with the committer held, so nothing commits meanwhile.
   *
   * A subscription's first execution needs this: it has to establish its result
   * and its read set at a point no commit can fall between.
   */
  readonly serialize: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}

export const make = Effect.fnUntraced(function* (options: {
  readonly sql: SqlClient.SqlClient;
  readonly storage: Storage;
  readonly catalog: Catalog;
  /** Called after COMMIT, before the permit is released. */
  readonly onCommitted: (txId: bigint) => Effect.Effect<void>;
  /** Defaults to the serial validator, which finds no conflict, ever. */
  readonly conflicts?: Conflicts.Validator;
}) {
  const { catalog, onCommitted, sql, storage } = options;
  const conflicts = options.conflicts ?? Conflicts.serial;

  const gate = yield* Semaphore.make(1);
  const position = yield* Ref.make(yield* storage.lastCommitted);

  const commit: Committer["commit"] = (definition) =>
    gate.withPermits(1)(
      Effect.gen(function* () {
        const previous = yield* Ref.get(position);

        const txId = previous.txId + 1n;
        // Monotonic even if the wall clock steps backwards: tx_time is an
        // ordering as much as a timestamp.
        const txTime = Math.max(yield* Clock.currentTimeMillis, previous.txTime + 1);

        const recorder = ReadSet.makeRecorder();
        const writer = makeWriter({ txId });
        const execution: Execution = { storage, catalog, recorder, now: txTime };

        const committed = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const value = yield* definition.run(execution, writer);

              const readSet = recorder.snapshot();
              const outcome = yield* conflicts.validate({ readSet, snapshot: previous.txId });
              if (outcome._tag === "Conflict") {
                // Unreachable while mutations execute inside the committer. When
                // they execute optimistically, this becomes a retry.
                return yield* Effect.die(new Error(`conflict: ${outcome.reason}`));
              }

              const changes = yield* writer.changes;
              const changeSet: ChangeSet = {
                txId,
                documents: changes.documents,
                indexDeltas: changes.indexDeltas,
              };

              // Index maintenance, the first transactional consumer, and the
              // only place stored state changes.
              yield* apply({ storage, changeSet });

              yield* storage.appendJournal({
                txId,
                txTime,
                mutationName: definition.name,
                mutationVersion: definition.version,
                changeSet,
              });

              return { value, changeSet };
            }),
          )
          .pipe(Effect.catchTag("SqlError", (error) => Effect.die(error)));

        // Only a committed transaction advances the sequence, so a failed
        // mutation leaves no gap in the journal.
        yield* Ref.set(position, { txId, txTime });
        yield* onCommitted(txId);

        return {
          value: committed.value,
          txId,
          txTime,
          changeSet: committed.changeSet,
          readSet: recorder.snapshot(),
        };
      }),
    );

  const committer: Committer = {
    lastCommitted: Ref.get(position),
    commit,
    serialize: (effect) => gate.withPermits(1)(effect),
  };

  return committer;
});
