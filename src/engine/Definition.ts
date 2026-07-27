/**
 * The programming model surface (§3.3): schemas, collections, indexes,
 * document ids, and the function builders.
 *
 * There is no code generation here. `defineSchema` returns the schema together
 * with `query`, `mutation`, and `defineApi` already bound to it, so handlers
 * receive a fully typed context:
 *
 * ```ts
 * export const schema = defineSchema({ ... })
 * export const { query, mutation, defineApi } = schema
 * ```
 */
import type { Effect, Option } from "effect";
import { Data, Schema } from "effect";

import { coerce } from "#src/engine/Unsafe";

// -------------------------------------------------------------------------------------
// document ids
// -------------------------------------------------------------------------------------

declare const IdCollection: unique symbol;

/**
 * A document id: 32 lowercase hex characters, 16 bytes when encoded into a key.
 *
 * Ids are strings rather than byte arrays because they live inside document
 * bodies, which are stored as JSON.
 */
export type Id<Collection extends string = string> = string & {
  readonly [IdCollection]: Collection;
};

const idPattern = /^[0-9a-f]{32}$/;

const idCollections = new WeakMap<object, string>();

/** The schema for an id pointing at `collection`. */
export function Id<const Collection extends string>(collection: Collection) {
  const schema = Schema.String.pipe(
    Schema.refine((value): value is Id<Collection> => idPattern.test(value), {
      title: `Id(${collection})`,
    }),
  );

  idCollections.set(schema, collection);
  return schema;
}

/** The collection an id schema points at, or `undefined` for any other schema. */
export const idCollectionOf = (schema: object): string | undefined => idCollections.get(schema);

// -------------------------------------------------------------------------------------
// collections and indexes
// -------------------------------------------------------------------------------------

/** The name of the implicit primary index every collection carries. */
export const primaryIndexName = "by_id";

/** The column the implicit primary index is built on. */
export const idColumn = "_id";

/**
 * A field schema.
 *
 * Decoding a document may not require a service: a handler requires nothing, so
 * neither may validating what it writes. A schema with a decoding requirement
 * fails to typecheck here rather than at the write.
 */
export type FieldSchema = Schema.Codec<unknown, unknown>;

/** The fields of one collection. */
export type DocumentFields = { readonly [name: string]: FieldSchema };

export type IndexColumns<Fields extends DocumentFields> = ReadonlyArray<keyof Fields & string>;

export type IndexMap<Fields extends DocumentFields> = {
  readonly [name: string]: IndexColumns<Fields>;
};

export interface CollectionBuilder<
  out Fields extends DocumentFields,
  out Indexes extends IndexMap<Fields>,
> {
  readonly fields: Fields;
  readonly indexes: Indexes;
  readonly index: <const Name extends string, const Columns extends IndexColumns<Fields>>(
    name: Name,
    columns: Columns,
  ) => CollectionBuilder<Fields, Indexes & { readonly [K in Name]: Columns }>;
}

const makeCollection = <Fields extends DocumentFields, Indexes extends IndexMap<Fields>>(
  fields: Fields,
  indexes: Indexes,
): CollectionBuilder<Fields, Indexes> => ({
  fields,
  indexes,
  index: (name, columns) =>
    coerce(makeCollection(fields, coerce<IndexMap<Fields>>({ ...indexes, [name]: columns }))),
});

/** Declares a collection's fields. Indexes are added with `.index(...)`. */
export const collection = <const Fields extends DocumentFields>(fields: Fields) =>
  makeCollection(fields, {});

export type AnyCollection = CollectionBuilder<DocumentFields, IndexMap<DocumentFields>>;

export type Collections = { readonly [name: string]: AnyCollection };

// -------------------------------------------------------------------------------------
// derived types
// -------------------------------------------------------------------------------------

export type CollectionName<C extends Collections> = keyof C & string;

export type FieldsOf<C extends Collections, K extends CollectionName<C>> = C[K]["fields"];

export type IndexNameOf<C extends Collections, K extends CollectionName<C>> =
  | (keyof C[K]["indexes"] & string)
  | typeof primaryIndexName;

/** The user-declared fields of a document, without the engine's own columns. */
export type New<C extends Collections, K extends CollectionName<C>> = Schema.Struct.Type<
  FieldsOf<C, K>
>;

/**
 * A stored document.
 *
 * `_version` is the transaction that last wrote the row. Subscriptions diff on
 * it, so it is part of what a query returns rather than engine-private state.
 */
export type Doc<C extends Collections, K extends CollectionName<C>> = New<C, K> & {
  readonly _id: Id<K>;
  readonly _version: bigint;
};

type Head<T> = T extends readonly [infer First, ...ReadonlyArray<unknown>] ? First : never;
type Tail<T> = T extends readonly [unknown, ...infer Rest] ? Rest : readonly [];

export type IndexColumnsOf<
  C extends Collections,
  K extends CollectionName<C>,
  I extends IndexNameOf<C, K>,
> = I extends keyof C[K]["indexes"]
  ? C[K]["indexes"][I] extends ReadonlyArray<string>
    ? C[K]["indexes"][I]
    : readonly []
  : readonly [typeof idColumn];

type ColumnValue<
  C extends Collections,
  K extends CollectionName<C>,
  Column extends string,
> = Column extends typeof idColumn
  ? Id<K>
  : Column extends keyof FieldsOf<C, K>
    ? FieldsOf<C, K>[Column]["Type"]
    : never;

// -------------------------------------------------------------------------------------
// ranges
// -------------------------------------------------------------------------------------

/** A half-open range over one index's encoded keys. */
export type Range = {
  readonly indexId: number;
  readonly lo: Uint8Array;
  readonly hi: Uint8Array;
};

/**
 * Constrains a strict prefix of the index columns with equality, then applies
 * at most one inequality to the next column.
 *
 * The builder is itself a `Range`, so a callback that only calls `eq` — or none
 * at all — is a complete range over that prefix.
 */
export interface RangeBuilder<
  C extends Collections,
  K extends CollectionName<C>,
  Columns extends ReadonlyArray<string>,
> extends Range {
  readonly eq: <Column extends Head<Columns> & string>(
    column: Column,
    value: ColumnValue<C, K, Column>,
  ) => RangeBuilder<C, K, Tail<Columns>>;
  readonly gt: <Column extends Head<Columns> & string>(
    column: Column,
    value: ColumnValue<C, K, Column>,
  ) => Range;
  readonly gte: <Column extends Head<Columns> & string>(
    column: Column,
    value: ColumnValue<C, K, Column>,
  ) => Range;
  readonly lt: <Column extends Head<Columns> & string>(
    column: Column,
    value: ColumnValue<C, K, Column>,
  ) => Range;
  readonly lte: <Column extends Head<Columns> & string>(
    column: Column,
    value: ColumnValue<C, K, Column>,
  ) => Range;
}

// -------------------------------------------------------------------------------------
// database handles
// -------------------------------------------------------------------------------------

export class DocumentNotFound extends Data.TaggedError("DocumentNotFound")<{
  readonly collection: string;
  readonly id: string;
}> {}

export class ConstraintViolation extends Data.TaggedError("ConstraintViolation")<{
  readonly collection: string;
  readonly reason: string;
}> {}

/**
 * A bounded read.
 *
 * There is no way to run a scan without `take` or `first`, which is what keeps
 * re-execution cost bounded and makes one reactivity mechanism viable.
 */
export interface Scan<C extends Collections, K extends CollectionName<C>> {
  readonly order: (direction: "asc" | "desc") => Scan<C, K>;
  readonly take: (n: number) => Effect.Effect<ReadonlyArray<Doc<C, K>>>;
  readonly first: Effect.Effect<Option.Option<Doc<C, K>>>;
}

export interface ReadHandle<C extends Collections, K extends CollectionName<C>> {
  readonly get: (id: Id<K>) => Effect.Effect<Doc<C, K>, DocumentNotFound>;
  readonly getOption: (id: Id<K>) => Effect.Effect<Option.Option<Doc<C, K>>>;
  readonly withIndex: <I extends IndexNameOf<C, K>>(
    index: I,
    range: (builder: RangeBuilder<C, K, IndexColumnsOf<C, K, I>>) => Range,
  ) => Scan<C, K>;
}

export interface WriteHandle<C extends Collections, K extends CollectionName<C>> extends ReadHandle<
  C,
  K
> {
  readonly insert: (doc: New<C, K>) => Effect.Effect<Id<K>, ConstraintViolation>;
  readonly patch: (
    id: Id<K>,
    partial: Partial<New<C, K>>,
  ) => Effect.Effect<void, DocumentNotFound | ConstraintViolation>;
  readonly replace: (
    id: Id<K>,
    doc: New<C, K>,
  ) => Effect.Effect<void, DocumentNotFound | ConstraintViolation>;
  readonly delete: (id: Id<K>) => Effect.Effect<void, DocumentNotFound>;
}

export type DbRead<C extends Collections> = {
  readonly collections: { readonly [K in CollectionName<C>]: ReadHandle<C, K> };
} & { readonly [K in CollectionName<C>]: ReadHandle<C, K> };

export type Db<C extends Collections> = {
  readonly id: <K extends CollectionName<C>>(collection: K) => Effect.Effect<Id<K>>;
  readonly collections: { readonly [K in CollectionName<C>]: WriteHandle<C, K> };
} & { readonly [K in CollectionName<C>]: WriteHandle<C, K> };

/**
 * Identity arrives as data on the context, not as a service, so a handler that
 * requires nothing can still observe it.
 *
 * Observing identity is a tracked read: it enters a subscription's cache key
 * only when the handler actually looks. Nothing in the MVP populates it.
 */
export interface IdentityHandle {
  /** Whether a caller is present, recorded as a dependency when observed. */
  readonly presence: Effect.Effect<boolean>;
  /** The caller's principal, recorded as a dependency when observed. */
  readonly principal: Effect.Effect<Option.Option<string>>;
}

export interface QueryCtx<C extends Collections> {
  readonly db: DbRead<C>;
  readonly identity: IdentityHandle;
  readonly now: number;
}

export interface MutationCtx<C extends Collections> extends QueryCtx<C> {
  readonly db: Db<C>;
}

// -------------------------------------------------------------------------------------
// functions
// -------------------------------------------------------------------------------------

export type ArgsSchema = { readonly [name: string]: FieldSchema };

export type ArgsOf<A extends ArgsSchema> = Schema.Struct.Type<A>;

export interface QueryDefinition<
  C extends Collections,
  A extends ArgsSchema,
  Result,
  Error_ = never,
> {
  readonly kind: "query";
  readonly name: string;
  readonly version: number;
  readonly args: A;
  readonly handler: (ctx: QueryCtx<C>, args: ArgsOf<A>) => Effect.Effect<Result, Error_>;
}

export interface MutationDefinition<
  C extends Collections,
  A extends ArgsSchema,
  Result,
  Error_ = never,
> {
  readonly kind: "mutation";
  readonly name: string;
  readonly version: number;
  readonly args: A;
  readonly handler: (ctx: MutationCtx<C>, args: ArgsOf<A>) => Effect.Effect<Result, Error_>;
}

export type FunctionDefinition<C extends Collections> =
  | QueryDefinition<C, ArgsSchema, unknown>
  | MutationDefinition<C, ArgsSchema, unknown>;

export type ResultOf<F> = F extends {
  readonly handler: (...args: never) => Effect.Effect<infer R, infer _E>;
}
  ? R
  : never;

export type ErrorOf<F> = F extends {
  readonly handler: (...args: never) => Effect.Effect<infer _R, infer E>;
}
  ? E
  : never;

export type ArgsInputOf<F> = F extends { readonly args: infer A extends ArgsSchema }
  ? ArgsOf<A>
  : never;

// -------------------------------------------------------------------------------------
// schema
// -------------------------------------------------------------------------------------

/** An index as the catalog and the storage layer see it. */
export type IndexSpec = {
  readonly collection: string;
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
  readonly unique: boolean;
};

export type CollectionSpec = {
  readonly name: string;
  readonly fields: DocumentFields;
  readonly indexes: ReadonlyArray<IndexSpec>;
};

export interface EngineSchema<C extends Collections> {
  readonly collections: C;
  /** Every collection, in declaration order, with its implicit primary index. */
  readonly specs: ReadonlyArray<CollectionSpec>;

  readonly query: <const A extends ArgsSchema, Result, Error_ = never>(definition: {
    readonly args: A;
    readonly version?: number;
    readonly handler: (ctx: QueryCtx<C>, args: ArgsOf<A>) => Effect.Effect<Result, Error_>;
  }) => QueryDefinition<C, A, Result, Error_>;

  readonly mutation: <const A extends ArgsSchema, Result, Error_ = never>(definition: {
    readonly args: A;
    readonly version?: number;
    readonly handler: (ctx: MutationCtx<C>, args: ArgsOf<A>) => Effect.Effect<Result, Error_>;
  }) => MutationDefinition<C, A, Result, Error_>;

  /**
   * Names every function by its dotted path. That name is what the journal
   * envelope records.
   */
  readonly defineApi: <const Api extends ApiShape>(api: Api) => Api;
}

type ApiShape = {
  readonly [key: string]: { readonly kind: "query" | "mutation" } | ApiShape;
};

const nameApi = (api: ApiShape, path: ReadonlyArray<string>): ApiShape => {
  const named: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(api)) {
    const here = [...path, key];
    named[key] = "kind" in value ? { ...value, name: here.join(".") } : nameApi(value, here);
  }

  return coerce(named);
};

/** Declares the collections, indexes, and functions of one application. */
export function defineSchema<const C extends Collections>(collections: C): EngineSchema<C> {
  const specs: ReadonlyArray<CollectionSpec> = Object.entries(collections).map(
    ([name, definition]) => ({
      name,
      fields: definition.fields,
      indexes: [
        { collection: name, name: primaryIndexName, columns: [idColumn], unique: true },
        ...Object.entries(definition.indexes).map(([indexName, columns]) => ({
          collection: name,
          name: indexName,
          columns,
          unique: false,
        })),
      ],
    }),
  );

  return {
    collections,
    specs,
    query: (definition) => ({
      kind: "query",
      name: "anonymous",
      version: definition.version ?? 1,
      args: definition.args,
      handler: definition.handler,
    }),
    mutation: (definition) => ({
      kind: "mutation",
      name: "anonymous",
      version: definition.version ?? 1,
      args: definition.args,
      handler: definition.handler,
    }),
    defineApi: (api) => coerce(nameApi(api, [])),
  };
}
