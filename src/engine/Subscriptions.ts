/**
 * In-process subscriptions (§2.4, §4.5).
 *
 * One mechanism, no alternatives:
 *
 * 1. A query executes and records its read set.
 * 2. A mutation commits, producing index deltas.
 * 3. The deltas are matched against every live subscription's read set.
 * 4. Matched subscriptions re-execute their query.
 * 5. The new result is diffed against the previous one.
 * 6. The difference is pushed.
 *
 * Incremental view maintenance — maintaining the result without re-running the
 * query — cannot be done over arbitrary programs. Re-execution is affordable
 * because query results are bounded.
 */
import { Effect, Queue, Ref, type Scope, Stream } from "effect";

import type { ChangeSet } from "#src/engine/ChangeSet";
import type { Id } from "#src/engine/Definition";
import * as Diff from "#src/engine/Diff";
import type { ResultDelta, ResultEntry } from "#src/engine/Diff";
import * as ReadSet from "#src/engine/ReadSet";
import { coerce } from "#src/engine/Unsafe";

/** What a subscribable query returns per row. */
export type Row = { readonly _id: Id; readonly _version: bigint };

export type Subscription<A> = {
  readonly initial: ReadonlyArray<A>;
  /**
   * The differences, in commit order.
   *
   * `changes` and `deltas` are two views of one queue, not two feeds: reading
   * either consumes the same items.
   */
  readonly changes: Stream.Stream<ResultDelta<A>>;
  /**
   * The same queue, for a consumer that wants to drain what has arrived so far
   * without waiting for more.
   */
  readonly deltas: Queue.Dequeue<ResultDelta<A>>;
  /**
   * How many times this subscription's query has been re-executed.
   *
   * Observability, and the only way to tell precise range matching from
   * invalidating everything on every write: both produce no delta for an
   * unrelated commit, but only one of them declines to re-run the query.
   */
  readonly reexecutions: Effect.Effect<number>;
};

export type Result = {
  readonly entries: ReadonlyArray<ResultEntry<Row>>;
  readonly readSet: ReadSet.ReadSet;
};

/** Re-execution. It cannot fail: there is no one left to report to. */
export type Execute = Effect.Effect<Result>;

type Live = {
  readonly execute: Execute;
  readonly queue: Queue.Queue<ResultDelta<Row>>;
  readonly state: Ref.Ref<{
    readonly readSet: ReadSet.ReadSet;
    readonly entries: ReadonlyArray<ResultEntry<Row>>;
    /** The last transaction this result already reflects. */
    readonly since: bigint;
  }>;
  readonly reexecutions: Ref.Ref<number>;
};

export interface Registry {
  /**
   * Scoped: ending the scope stops delivery.
   *
   * `since` is the transaction the first result already reflects. The tail may
   * lag behind the committer, so without it a subscription would be handed
   * change sets its own first execution had already seen.
   */
  readonly register: <A extends Row>(
    since: bigint,
    first: Result,
    execute: Execute,
  ) => Effect.Effect<Subscription<A>, never, Scope.Scope>;
  readonly dispatch: (changeSet: ChangeSet) => Effect.Effect<void>;
  readonly liveCount: Effect.Effect<number>;
}

export const make = Effect.fnUntraced(function* () {
  const live = yield* Ref.make(new Map<number, Live>());
  const nextKey = yield* Ref.make(0);

  const register = <A extends Row>(since: bigint, first: Result, execute: Execute) =>
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<ResultDelta<Row>>();
      const state = yield* Ref.make({ readSet: first.readSet, entries: first.entries, since });
      const reexecutions = yield* Ref.make(0);
      const key = yield* Ref.modify(nextKey, (current) => [current, current + 1] as const);

      yield* Effect.acquireRelease(
        Ref.update(live, (current) =>
          new Map(current).set(key, {
            execute,
            queue,
            state,
            reexecutions,
          }),
        ),
        () =>
          Effect.andThen(
            Ref.update(live, (current) => {
              const without = new Map(current);
              without.delete(key);
              return without;
            }),
            Queue.shutdown(queue),
          ),
      );

      const subscription: Subscription<A> = {
        initial: first.entries.map((entry) => coerce<A>(entry.value)),
        changes: coerce(Stream.fromQueue(queue)),
        deltas: coerce(queue),
        reexecutions: Ref.get(reexecutions),
      };

      return subscription;
    });

  const dispatchOne = Effect.fnUntraced(function* (subscription: Live, changeSet: ChangeSet) {
    const previous = yield* Ref.get(subscription.state);
    if (changeSet.txId <= previous.since) return;
    if (!ReadSet.matches(previous.readSet, changeSet)) return;

    const next = yield* subscription.execute;
    yield* Ref.update(subscription.reexecutions, (count) => count + 1);
    yield* Ref.set(subscription.state, {
      readSet: next.readSet,
      entries: next.entries,
      since: changeSet.txId,
    });

    const delta = Diff.diff(changeSet.txId, previous.entries, next.entries);
    if (Diff.isEmpty(delta)) return;

    yield* Queue.offer(subscription.queue, delta);
  });

  /**
   * A linear walk over subscriptions is correct and fine for the MVP. The
   * interval structure that makes fan-out sublinear is a later optimization and
   * changes nothing observable.
   */
  const dispatch = (changeSet: ChangeSet) =>
    Effect.flatMap(Ref.get(live), (current) =>
      Effect.forEach(current.values(), (subscription) => dispatchOne(subscription, changeSet), {
        discard: true,
      }),
    );

  const registry: Registry = {
    register,
    dispatch,
    liveCount: Effect.map(Ref.get(live), (current) => current.size),
  };

  return registry;
});
