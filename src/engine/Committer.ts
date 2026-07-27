/**
 * The serial committer, PLAN.md §4.4. Mutations execute inside the committer,
 * one at a time, within one MySQL transaction. This is the end-state's serial
 * fallback path taken always — adding optimistic execution later is additive.
 *
 * `tx_id` is assigned explicitly, in exactly this one place.
 */
import { Clock, Effect, Exit, Option, Ref, Semaphore } from "effect";
import { SqlClient } from "effect/unstable/sql";

import type { CatalogMeta } from "#src/engine/Catalog";
import type { ChangeSet, DocumentChange, IndexDelta } from "#src/engine/ChangeSet";
import { identityHandle, makeDbWrite, WriteBuffer, type MutationCtx } from "#src/engine/Db";
import { makeIdStream } from "#src/engine/Ids";
import { compareBytes } from "#src/engine/KeyEncoding";
import { ReadSetBuilder, type ReadSet } from "#src/engine/ReadSet";
import type { SchemaDef } from "#src/engine/SchemaDef";
import {
  applyChangeSet,
  indexKeyFor,
  insertJournalRow,
  readDocument,
  readJournalHead,
} from "#src/engine/Storage";

/**
 * Conflict validation behind an interface (PLAN.md Part 5). The MVP
 * implementation answers "no conflict, always"; the database-backed and
 * ring-backed implementations are later swaps.
 */
export interface ConflictValidator {
  readonly validate: (readSet: ReadSet, txId: bigint) => Effect.Effect<"ok" | "conflict">;
}

export const noConflictValidator: ConflictValidator = {
  validate: () => Effect.succeed("ok" as const),
};

export type CommitResult<A> = {
  readonly value: A;
  readonly txId: bigint;
};

export interface Committer {
  readonly commit: <A, E>(
    mutationName: string,
    mutationVersion: number,
    run: (ctx: MutationCtx<SchemaDef>) => Effect.Effect<A, E>,
  ) => Effect.Effect<CommitResult<A>, E>;
}

/**
 * Computes the change set from the write buffer. The old-document read before
 * every write happens here: it is what makes `patch` and `delete` remove the
 * correct index entries.
 */
const computeChangeSet = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  buffer: WriteBuffer,
  txId: bigint,
) {
  const documents: Array<DocumentChange> = [];
  const indexDeltas: Array<IndexDelta> = [];

  for (const entry of buffer.entries.values()) {
    const stored = yield* readDocument(sql, entry.collection.id, entry.docId);
    const before = Option.map(stored, (doc) => doc.body);

    // Created and deleted within one mutation: nothing happened.
    if (Option.isNone(before) && Option.isNone(entry.state)) continue;

    documents.push({
      collectionId: entry.collection.id,
      docId: entry.docId,
      before,
      after: entry.state,
    });

    for (const index of entry.collection.indexes) {
      const oldKey = Option.isSome(before)
        ? Option.some(yield* indexKeyFor(index, entry.docId, before.value))
        : Option.none<Uint8Array>();
      const newKey = Option.isSome(entry.state)
        ? Option.some(yield* indexKeyFor(index, entry.docId, entry.state.value))
        : Option.none<Uint8Array>();

      const unchanged =
        Option.isSome(oldKey) &&
        Option.isSome(newKey) &&
        compareBytes(oldKey.value, newKey.value) === 0;
      if (unchanged) continue;

      if (Option.isSome(oldKey)) {
        indexDeltas.push({
          indexId: index.id,
          key: oldKey.value,
          docId: entry.docId,
          operation: "remove",
        });
      }
      if (Option.isSome(newKey)) {
        indexDeltas.push({
          indexId: index.id,
          key: newKey.value,
          docId: entry.docId,
          operation: "insert",
        });
      }
    }
  }

  const changeSet: ChangeSet = { txId, documents, indexDeltas };
  return changeSet;
});

export const makeCommitter = Effect.fnUntraced(function* (
  catalog: CatalogMeta,
  options: {
    readonly validator?: ConflictValidator | undefined;
    /** Called after COMMIT with the new tx id; feeds the journal tail. */
    readonly onCommit: (txId: bigint) => Effect.Effect<void>;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const validator = options.validator ?? noConflictValidator;

  const head = yield* readJournalHead(sql);
  const state = yield* Ref.make({ lastTxId: head.lastTxId, lastTxTime: head.lastTxTime });
  const serial = yield* Semaphore.make(1);

  const commit = <A, E>(
    mutationName: string,
    mutationVersion: number,
    run: (ctx: MutationCtx<SchemaDef>) => Effect.Effect<A, E>,
  ): Effect.Effect<CommitResult<A>, E> =>
    serial.withPermit(
      Effect.gen(function* () {
        const previous = yield* Ref.get(state);
        const txId = previous.lastTxId + 1n;
        const wallClock = yield* Clock.currentTimeMillis;
        const txTime = bigintMax(BigInt(Math.floor(wallClock)), previous.lastTxTime + 1n);

        // The transaction body resolves to the handler's Exit: a handler
        // failure is an ordinary outcome (nothing gets applied, so the empty
        // transaction commits with no effect), while an infrastructure
        // failure fails the transaction itself, rolls back, and dies.
        const exit = yield* Effect.orDie(
          sql.withTransaction(
            Effect.gen(function* () {
              const readSet = new ReadSetBuilder();
              const buffer = new WriteBuffer();
              const nextId = makeIdStream(txId);
              const ctx: MutationCtx<SchemaDef> = {
                db: makeDbWrite(catalog, readSet, buffer, nextId, sql),
                identity: identityHandle,
                now: Number(txTime),
              };

              const handlerExit = yield* Effect.exit(run(ctx));
              if (Exit.isFailure(handlerExit)) {
                return handlerExit;
              }

              yield* validator.validate(readSet.build(), txId);

              const changeSet = yield* computeChangeSet(sql, buffer, txId);
              yield* applyChangeSet(sql, catalog, changeSet);
              yield* insertJournalRow(sql, {
                txId,
                txTime,
                mutationName,
                mutationVersion,
                changeSet,
              });

              return handlerExit;
            }),
          ),
        );

        if (Exit.isFailure(exit)) {
          return yield* Effect.failCause(exit.cause);
        }

        yield* Ref.set(state, { lastTxId: txId, lastTxTime: txTime });
        yield* options.onCommit(txId);

        return { value: exit.value, txId };
      }),
    );

  const committer: Committer = { commit };
  return committer;
});

function bigintMax(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}
