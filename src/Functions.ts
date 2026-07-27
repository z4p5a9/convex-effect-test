import type { Effect, Schema } from "effect";

import type { MutationCtx, QueryCtx } from "./Engine.ts";

export type ArgumentFields = Readonly<
  Record<string, Schema.Top & { readonly DecodingServices: never }>
>;
export type Arguments<Fields extends ArgumentFields> = Schema.Struct.Type<Fields>;

export type QueryDefinition<
  Fields extends ArgumentFields = ArgumentFields,
  Result = unknown,
  Error = never,
> = {
  readonly _tag: "Query";
  readonly args: Fields;
  readonly handler: (context: QueryCtx, args: Arguments<Fields>) => Effect.Effect<Result, Error>;
};

export type MutationDefinition<
  Fields extends ArgumentFields = ArgumentFields,
  Result = unknown,
  Error = never,
> = {
  readonly _tag: "Mutation";
  readonly args: Fields;
  readonly version: number;
  readonly handler: (context: MutationCtx, args: Arguments<Fields>) => Effect.Effect<Result, Error>;
};

export const query = <const Fields extends ArgumentFields, Result, Error>(
  definition: Omit<QueryDefinition<Fields, Result, Error>, "_tag">,
): QueryDefinition<Fields, Result, Error> => ({ _tag: "Query", ...definition });

export const mutation = <const Fields extends ArgumentFields, Result, Error>(
  definition: Omit<MutationDefinition<Fields, Result, Error>, "_tag" | "version"> & {
    readonly version?: number;
  },
): MutationDefinition<Fields, Result, Error> => ({
  _tag: "Mutation",
  version: definition.version ?? 1,
  args: definition.args,
  handler: definition.handler,
});

export type FunctionDefinition = {
  readonly _tag: "Query" | "Mutation";
  readonly args: ArgumentFields;
};
export interface ApiTree {
  readonly [name: string]: FunctionDefinition | ApiTree;
}

export class Api<const Tree extends ApiTree = ApiTree> {
  readonly tree: Tree;
  readonly names: ReadonlyMap<FunctionDefinition, string>;

  constructor(tree: Tree) {
    this.tree = tree;
    const names = new Map<FunctionDefinition, string>();
    const visit = (node: ApiTree, prefix: string): void => {
      for (const [name, value] of Object.entries(node)) {
        const path = prefix.length === 0 ? name : `${prefix}.${name}`;
        if ("_tag" in value && (value._tag === "Query" || value._tag === "Mutation")) {
          names.set(value as FunctionDefinition, path);
        } else {
          visit(value as ApiTree, path);
        }
      }
    };
    visit(tree, "");
    this.names = names;
  }
}

export const defineApi = <const Tree extends ApiTree>(tree: Tree): Api<Tree> => new Api(tree);

export type ArgsOf<Definition extends FunctionDefinition> =
  Definition extends QueryDefinition<infer Fields, unknown, infer _Error>
    ? Arguments<Fields>
    : Definition extends MutationDefinition<infer Fields, unknown, infer _Error>
      ? Arguments<Fields>
      : never;

export type ResultOf<Definition extends FunctionDefinition> =
  Definition extends QueryDefinition<ArgumentFields, infer Result, infer _Error>
    ? Result
    : Definition extends MutationDefinition<ArgumentFields, infer Result, infer _Error>
      ? Result
      : never;

export type ErrorOf<Definition> =
  Definition extends QueryDefinition<ArgumentFields, unknown, infer Error>
    ? Error
    : Definition extends MutationDefinition<ArgumentFields, unknown, infer Error>
      ? Error
      : never;
