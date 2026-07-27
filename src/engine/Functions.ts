/**
 * Queries, mutations, and the api definition, PLAN.md §3.3. Handlers are
 * Effect programs handed a context and required to need nothing else — the
 * `never` requirements channel is enforced here, in the types.
 */
import type { Effect, Schema } from "effect";

import type { MutationCtx, QueryCtx } from "#src/engine/Db";
import type { SchemaDef } from "#src/engine/SchemaDef";

export interface QueryDef<
  S extends SchemaDef = SchemaDef,
  Args extends Schema.Struct.Fields = Schema.Struct.Fields,
  A = unknown,
  E = unknown,
> {
  readonly kind: "query";
  readonly args: Args;
  readonly handler: (ctx: QueryCtx<S>, args: Schema.Struct.Type<Args>) => Effect.Effect<A, E>;
}

export interface MutationDef<
  S extends SchemaDef = SchemaDef,
  Args extends Schema.Struct.Fields = Schema.Struct.Fields,
  A = unknown,
  E = unknown,
> {
  readonly kind: "mutation";
  readonly args: Args;
  readonly version: number;
  readonly handler: (ctx: MutationCtx<S>, args: Schema.Struct.Type<Args>) => Effect.Effect<A, E>;
}

export type FunctionDef<S extends SchemaDef = SchemaDef> = QueryDef<S> | MutationDef<S>;

/**
 * Binds the `query` and `mutation` constructors to a schema, so `ctx.db` is
 * typed by that schema's collections and indexes.
 */
export function functionsFor<S extends SchemaDef>(_schema: S) {
  return {
    query: <const Args extends Schema.Struct.Fields, A, E>(def: {
      readonly args: Args;
      readonly handler: (ctx: QueryCtx<S>, args: Schema.Struct.Type<Args>) => Effect.Effect<A, E>;
    }): QueryDef<S, Args, A, E> => ({ kind: "query", args: def.args, handler: def.handler }),

    mutation: <const Args extends Schema.Struct.Fields, A, E>(def: {
      readonly args: Args;
      readonly version?: number;
      readonly handler: (
        ctx: MutationCtx<S>,
        args: Schema.Struct.Type<Args>,
      ) => Effect.Effect<A, E>;
    }): MutationDef<S, Args, A, E> => ({
      kind: "mutation",
      args: def.args,
      version: def.version ?? 1,
      handler: def.handler,
    }),
  };
}

/**
 * A variance-safe view of a function definition: concrete `QueryDef`s carry
 * precisely-typed handlers, which are contravariant in their context, so api
 * trees and engine constraints match on this loose shape instead.
 */
export type ApiFunction = {
  readonly kind: "query" | "mutation";
  readonly args: Schema.Struct.Fields;
  readonly handler: (ctx: never, args: never) => Effect.Effect<unknown, unknown>;
};

export type ApiTree = {
  readonly [key: string]: ApiFunction | ApiTree;
};

const functionNames = new WeakMap<object, string>();

function isFunctionDef(node: ApiFunction | ApiTree): node is ApiFunction {
  return node.kind === "query" || node.kind === "mutation";
}

/**
 * Registers the dotted path of every function — that path is the
 * `mutation_name` recorded in the journal envelope.
 */
export function defineApi<const T extends ApiTree>(tree: T): T {
  const walk = (node: ApiTree, path: string): void => {
    for (const [key, child] of Object.entries(node)) {
      const childPath = path === "" ? key : `${path}.${key}`;
      if (isFunctionDef(child)) {
        functionNames.set(child, childPath);
      } else {
        walk(child, childPath);
      }
    }
  };
  walk(tree, "");
  return tree;
}

/** The dotted api path of a function, or undefined if it was never placed in a `defineApi`. */
export function functionName(def: ApiFunction): string | undefined {
  return functionNames.get(def);
}

export type ArgsOf<F> = F extends { readonly args: infer Args extends Schema.Struct.Fields }
  ? Schema.Struct.Type<Args>
  : never;

export type ResultOf<F> =
  F extends QueryDef<never, Schema.Struct.Fields, infer A>
    ? A
    : F extends MutationDef<never, Schema.Struct.Fields, infer A>
      ? A
      : F extends { readonly handler: (...args: never) => Effect.Effect<infer A, unknown> }
        ? A
        : never;

export type ErrorOf<F> = F extends {
  readonly handler: (...args: never) => Effect.Effect<unknown, infer E>;
}
  ? E
  : never;
