/**
 * The database handle handed to query and mutation handlers, PLAN.md §3.3.
 *
 * Handlers have shape `(ctx, args) => Effect<A, E, never>`: the empty
 * requirements channel is the determinism sandbox, so everything a handler can
 * do comes through this handle. Every read records into the execution's read
 * set; mutation writes are buffered and applied by the committer after the
 * handler returns.
 */
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/unstable/sql";

import type { CatalogMeta, CollectionMeta, IndexMeta } from "#src/engine/Catalog";
import { ConstraintViolation, DocumentNotFound } from "#src/engine/Errors";
import { encodeKeyValue, Ranges, type KeyValue } from "#src/engine/KeyEncoding";
import type { ReadSetBuilder } from "#src/engine/ReadSet";
import type {
  CollectionName,
  DocOf,
  Id,
  IndexesOf,
  IndexName,
  NewDocOf,
  SchemaDef,
} from "#src/engine/SchemaDef";
import { columnKeyValue, indexKeyFor, readDocument, scanIndex } from "#src/engine/Storage";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Identity as data on the context. Present in the type, unused in the MVP. */
export interface IdentityHandle {
  readonly _tag: "IdentityHandle";
}

export interface QueryCtx<S extends SchemaDef> {
  readonly db: DbRead<S>;
  readonly identity: IdentityHandle;
  readonly now: number;
}

export interface MutationCtx<S extends SchemaDef> {
  readonly db: Db<S>;
  readonly identity: IdentityHandle;
  readonly now: number;
}

export interface IndexRange {
  readonly _tag: "IndexRange";
  readonly lo: Uint8Array;
  readonly hi: Uint8Array | null;
}

type Tail<T extends ReadonlyArray<unknown>> = T extends readonly [unknown, ...infer R]
  ? R
  : ReadonlyArray<string>;

type ColumnValue<
  S extends SchemaDef,
  K extends CollectionName<S>,
  C extends string,
> = C extends "id" ? Id<K> : C extends keyof NewDocOf<S, K> ? NewDocOf<S, K>[C] : never;

/**
 * Constrains a strict prefix of the index columns with equality, then applies
 * at most one inequality to the next column. Returning the builder itself is
 * the pure-prefix range.
 */
export interface RangeBuilder<
  S extends SchemaDef,
  K extends CollectionName<S>,
  Cols extends ReadonlyArray<string>,
> {
  readonly _tag: "RangeBuilder";
  readonly eq: <C extends Cols[0] & string>(
    column: C,
    value: ColumnValue<S, K, C>,
  ) => RangeBuilder<S, K, Tail<Cols>>;
  readonly gte: <C extends Cols[0] & string>(column: C, value: ColumnValue<S, K, C>) => IndexRange;
  readonly gt: <C extends Cols[0] & string>(column: C, value: ColumnValue<S, K, C>) => IndexRange;
  readonly lt: <C extends Cols[0] & string>(column: C, value: ColumnValue<S, K, C>) => IndexRange;
  readonly lte: <C extends Cols[0] & string>(column: C, value: ColumnValue<S, K, C>) => IndexRange;
}

/**
 * A bounded scan. There is deliberately no way to consume one without `take`
 * or `first`, so an unbounded read does not typecheck (PLAN.md §2.7).
 */
export interface Scan<S extends SchemaDef, K extends CollectionName<S>> {
  readonly order: (direction: "asc" | "desc") => Scan<S, K>;
  readonly take: (n: number) => Effect.Effect<ReadonlyArray<DocOf<S, K>>>;
  readonly first: Effect.Effect<Option.Option<DocOf<S, K>>>;
}

export interface ReadHandle<S extends SchemaDef, K extends CollectionName<S>> {
  readonly get: (id: Id<K>) => Effect.Effect<DocOf<S, K>, DocumentNotFound>;
  readonly getOption: (id: Id<K>) => Effect.Effect<Option.Option<DocOf<S, K>>>;
  readonly withIndex: <I extends IndexName<S, K>>(
    index: I,
    range?: (
      k: RangeBuilder<S, K, Extract<IndexesOf<S, K>[I], ReadonlyArray<string>>>,
    ) => RangeBuilder<S, K, ReadonlyArray<string>> | IndexRange,
  ) => Scan<S, K>;
}

export interface WriteHandle<S extends SchemaDef, K extends CollectionName<S>> extends ReadHandle<
  S,
  K
> {
  readonly insert: (doc: NewDocOf<S, K>) => Effect.Effect<Id<K>, ConstraintViolation>;
  readonly patch: (
    id: Id<K>,
    partial: Partial<NewDocOf<S, K>>,
  ) => Effect.Effect<void, DocumentNotFound | ConstraintViolation>;
  readonly replace: (
    id: Id<K>,
    doc: NewDocOf<S, K>,
  ) => Effect.Effect<void, DocumentNotFound | ConstraintViolation>;
  readonly delete: (id: Id<K>) => Effect.Effect<void, DocumentNotFound>;
}

export type DbRead<S extends SchemaDef> = {
  readonly collections: { readonly [K in CollectionName<S>]: ReadHandle<S, K> };
} & { readonly [K in CollectionName<S>]: ReadHandle<S, K> };

export type Db<S extends SchemaDef> = {
  readonly id: <K extends CollectionName<S>>(collection: K) => Effect.Effect<Id<K>>;
  readonly collections: { readonly [K in CollectionName<S>]: WriteHandle<S, K> };
} & { readonly [K in CollectionName<S>]: WriteHandle<S, K> };

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

export type BufferEntry = {
  readonly collection: CollectionMeta;
  readonly docId: string;
  /** The final intended state: `Some(fields)` upsert, `None` delete. */
  readonly state: Option.Option<Record<string, unknown>>;
};

/** Buffered writes of one mutation attempt, keyed by collection and document. */
export class WriteBuffer {
  readonly entries = new Map<string, BufferEntry>();

  get(collection: CollectionMeta, docId: string): BufferEntry | undefined {
    return this.entries.get(`${collection.id}:${docId}`);
  }

  set(entry: BufferEntry): void {
    this.entries.set(`${entry.collection.id}:${entry.docId}`, entry);
  }
}

type DbRuntime = {
  readonly catalog: CatalogMeta;
  readonly readSet: ReadSetBuilder;
  /** Present for mutations, absent for queries. */
  readonly buffer: WriteBuffer | null;
  readonly nextId: (() => string) | null;
};

type AnyDoc = Record<string, unknown> & { readonly id: string };

const toDoc = (docId: string, body: Record<string, unknown>): AnyDoc => ({
  ...body,
  id: docId,
});

class RangeBuilderImpl {
  readonly _tag = "RangeBuilder";
  private readonly index: IndexMeta;
  private readonly prefix: ReadonlyArray<KeyValue>;

  constructor(index: IndexMeta, prefix: ReadonlyArray<KeyValue>) {
    this.index = index;
    this.prefix = prefix;
  }

  private component(column: string, value: unknown): KeyValue {
    const at = this.prefix.length;
    const expected = this.index.columns[at];
    if (expected !== column) {
      throw new ConstraintViolation({
        reason:
          `index "${this.index.qualifiedName}" constrains column ` +
          `"${expected ?? "<none>"}" at position ${at}, not "${column}"`,
      });
    }
    return columnKeyValue(this.index, at, value);
  }

  prefixBytes(): Uint8Array {
    return concatEncoded(this.prefix);
  }

  eq(column: string, value: unknown): RangeBuilderImpl {
    return new RangeBuilderImpl(this.index, [...this.prefix, this.component(column, value)]);
  }

  gte(column: string, value: unknown): IndexRange {
    const component = this.component(column, value);
    return { _tag: "IndexRange", ...Ranges.gte(this.prefixBytes(), component) };
  }

  gt(column: string, value: unknown): IndexRange {
    const component = this.component(column, value);
    return { _tag: "IndexRange", ...Ranges.gt(this.prefixBytes(), component) };
  }

  lt(column: string, value: unknown): IndexRange {
    const component = this.component(column, value);
    return { _tag: "IndexRange", ...Ranges.lt(this.prefixBytes(), component) };
  }

  lte(column: string, value: unknown): IndexRange {
    const component = this.component(column, value);
    return { _tag: "IndexRange", ...Ranges.lte(this.prefixBytes(), component) };
  }
}

function concatEncoded(values: ReadonlyArray<KeyValue>): Uint8Array {
  const parts = values.map(encodeKeyValue);
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

type AnyScan = {
  readonly order: (direction: "asc" | "desc") => AnyScan;
  readonly take: (n: number) => Effect.Effect<ReadonlyArray<AnyDoc>>;
  readonly first: Effect.Effect<Option.Option<AnyDoc>>;
};

type ScanState = {
  readonly collection: CollectionMeta;
  readonly index: IndexMeta;
  readonly range: { readonly lo: Uint8Array; readonly hi: Uint8Array | null };
  readonly direction: "asc" | "desc";
};

function makeScan(runtime: DbRuntime, sql: Sql, state: ScanState): AnyScan {
  const execute = (limit: number) =>
    Effect.gen(function* () {
      const rows = yield* Effect.orDie(
        scanIndex(sql, {
          collectionId: state.collection.id,
          indexId: state.index.id,
          range: state.range,
          direction: state.direction,
          limit,
        }),
      );

      runtime.readSet.addRange({
        indexId: state.index.id,
        lo: state.range.lo,
        hi: state.range.hi,
      });
      for (const row of rows) {
        runtime.readSet.addPoint({
          collectionId: state.collection.id,
          docId: row.docId,
          version: Option.some(row.version),
        });
      }

      return rows.map((row) => toDoc(row.docId, row.body));
    });

  const scan: AnyScan = {
    order: (direction) => makeScan(runtime, sql, { ...state, direction }),
    take: (n) => execute(n),
    first: Effect.map(execute(1), (docs) => Option.fromNullishOr(docs[0])),
  };
  return scan;
}

// The db handle closes over the SqlClient itself. Statements still resolve
// the active transaction from the fiber context at execution time, so reads
// issued by a mutation handler run inside the committer's transaction.
type Sql = SqlClient.SqlClient;

function makeReadOps(runtime: DbRuntime, sql: Sql, collection: CollectionMeta) {
  const getOption = (id: string): Effect.Effect<Option.Option<AnyDoc>> =>
    Effect.gen(function* () {
      const buffered = runtime.buffer?.get(collection, id);
      if (buffered !== undefined) {
        return Option.map(buffered.state, (body) => toDoc(id, body));
      }

      const stored = yield* Effect.orDie(readDocument(sql, collection.id, id));
      runtime.readSet.addPoint({
        collectionId: collection.id,
        docId: id,
        version: Option.map(stored, (doc) => doc.version),
      });
      return Option.map(stored, (doc) => toDoc(id, doc.body));
    });

  const get = (id: string): Effect.Effect<AnyDoc, DocumentNotFound> =>
    Effect.flatMap(getOption(id), (doc) =>
      Option.isSome(doc)
        ? Effect.succeed(doc.value)
        : Effect.fail(new DocumentNotFound({ collection: collection.name, id })),
    );

  const withIndex = (
    indexName: string,
    range?: (k: RangeBuilderImpl) => RangeBuilderImpl | IndexRange,
  ) => {
    const index = collection.indexesByName.get(indexName);
    if (index === undefined) {
      throw new ConstraintViolation({
        reason: `collection "${collection.name}" has no index "${indexName}"`,
      });
    }
    const builder = new RangeBuilderImpl(index, []);
    const built = range === undefined ? builder : range(builder);
    const resolved = built instanceof RangeBuilderImpl ? Ranges.eq(built.prefixBytes()) : built;

    return makeScan(runtime, sql, {
      collection,
      index,
      range: { lo: resolved.lo, hi: resolved.hi },
      direction: "asc",
    });
  };

  return { get, getOption, withIndex };
}

function makeWriteOps(
  runtime: DbRuntime,
  sql: Sql,
  collection: CollectionMeta,
  buffer: WriteBuffer,
  nextId: () => string,
) {
  const reads = makeReadOps(runtime, sql, collection);

  /** Eager key check, so a bad write fails at the call site rather than at commit. */
  const checkKeys = (docId: string, fields: Record<string, unknown>) =>
    Effect.forEach(collection.indexes, (index) => indexKeyFor(index, docId, fields), {
      discard: true,
    });

  /** The current state as the mutation sees it: buffered write, else stored document. */
  const currentState = (id: string): Effect.Effect<Option.Option<Record<string, unknown>>> =>
    Effect.gen(function* () {
      const buffered = buffer.get(collection, id);
      if (buffered !== undefined) return buffered.state;

      const stored = yield* Effect.orDie(readDocument(sql, collection.id, id));
      runtime.readSet.addPoint({
        collectionId: collection.id,
        docId: id,
        version: Option.map(stored, (doc) => doc.version),
      });
      return Option.map(stored, (doc) => doc.body);
    });

  const requireCurrent = (id: string) =>
    Effect.flatMap(currentState(id), (state) =>
      Option.isSome(state)
        ? Effect.succeed(state.value)
        : Effect.fail(new DocumentNotFound({ collection: collection.name, id })),
    );

  const insert = (doc: unknown): Effect.Effect<string, ConstraintViolation> =>
    Effect.gen(function* () {
      const fields = yield* collection.validate(doc);
      const id = nextId();
      yield* checkKeys(id, fields);
      buffer.set({ collection, docId: id, state: Option.some(fields) });
      return id;
    });

  const patch = (
    id: string,
    partial: Record<string, unknown>,
  ): Effect.Effect<void, DocumentNotFound | ConstraintViolation> => {
    if ("id" in partial) {
      return Effect.fail(
        new ConstraintViolation({ reason: "a patch cannot change the document id" }),
      );
    }
    return Effect.gen(function* () {
      const current = yield* requireCurrent(id);

      const merged: Record<string, unknown> = { ...current };
      for (const [key, value] of Object.entries(partial)) {
        if (value !== undefined) merged[key] = value;
      }

      const fields = yield* collection.validate(merged);
      yield* checkKeys(id, fields);
      buffer.set({ collection, docId: id, state: Option.some(fields) });
    });
  };

  const replace = (
    id: string,
    doc: unknown,
  ): Effect.Effect<void, DocumentNotFound | ConstraintViolation> =>
    Effect.gen(function* () {
      yield* requireCurrent(id);
      const fields = yield* collection.validate(doc);
      yield* checkKeys(id, fields);
      buffer.set({ collection, docId: id, state: Option.some(fields) });
    });

  const remove = (id: string): Effect.Effect<void, DocumentNotFound> =>
    Effect.gen(function* () {
      yield* requireCurrent(id);
      buffer.set({ collection, docId: id, state: Option.none() });
    });

  return { ...reads, insert, patch, replace, delete: remove };
}

export function makeDbRead<S extends SchemaDef>(
  catalog: CatalogMeta,
  readSet: ReadSetBuilder,
  sql: Sql,
): DbRead<S> {
  const runtime: DbRuntime = { catalog, readSet, buffer: null, nextId: null };

  const collections: Record<string, unknown> = {};
  for (const collection of catalog.collections.values()) {
    collections[collection.name] = makeReadOps(runtime, sql, collection);
  }

  // The handles are built per collection from runtime metadata; the typed
  // surface is a cast at this one boundary.
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
  return { ...collections, collections } as DbRead<S>;
}

export function makeDbWrite<S extends SchemaDef>(
  catalog: CatalogMeta,
  readSet: ReadSetBuilder,
  buffer: WriteBuffer,
  nextId: () => string,
  sql: Sql,
): Db<S> {
  const runtime: DbRuntime = { catalog, readSet, buffer, nextId };

  const collections: Record<string, unknown> = {};
  for (const collection of catalog.collections.values()) {
    collections[collection.name] = makeWriteOps(runtime, sql, collection, buffer, nextId);
  }

  // Same single typed boundary as makeDbRead.
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
  return {
    ...collections,
    collections,
    id: () => Effect.sync(() => nextId()),
  } as unknown as Db<S>;
}

export const identityHandle: IdentityHandle = { _tag: "IdentityHandle" };

export type { SqlClient };
