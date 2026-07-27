/**
 * Conflict validation.
 *
 * In the MVP mutations execute inside the committer, one at a time, so a
 * mutation's read set is always current and there is never a conflict to find.
 * The interface exists anyway, and the committer calls it on every commit,
 * because the optimistic path is where this design is going: a mutation will
 * execute against a snapshot and then be validated here against a ring of
 * recent index deltas.
 *
 * Making that change should replace this implementation and nothing else.
 */
import { Effect } from "effect";

import type { ReadSet } from "#src/engine/ReadSet";

export type Outcome =
  | { readonly _tag: "NoConflict" }
  | { readonly _tag: "Conflict"; readonly reason: string };

export const noConflict: Outcome = { _tag: "NoConflict" };

export interface Validator {
  /**
   * Whether anything committed since `snapshot` invalidates `readSet`.
   *
   * `snapshot` is the transaction the read set was captured against.
   */
  readonly validate: (options: {
    readonly readSet: ReadSet;
    readonly snapshot: bigint;
  }) => Effect.Effect<Outcome>;
}

/**
 * Answers "no conflict, always".
 *
 * Correct for a serial committer: the read set was captured inside the same
 * transaction that is about to commit, so nothing can have moved under it.
 */
export const serial: Validator = {
  validate: () => Effect.succeed(noConflict),
};
