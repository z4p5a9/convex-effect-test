/**
 * The read and write path (§3.3, §3.4, §4.4).
 *
 * Everything a handler is given lives here. The handles close over the storage
 * layer and the read-set recorder as plain values, which is what lets a handler
 * have the shape `(ctx, args) => Effect<A, E, never>`: there is no service to
 * require, so there is no ambient clock, randomness, filesystem, or network to
 * reach for.
 */
import { Effect, Option } from "effect";

import type { Catalog, ResolvedCollection, ResolvedIndex } from "#src/engine/Catalog";
import type { Body, ChangeSet, DocumentChange, IndexDelta } from "#src/engine/ChangeSet";
import type {
  Collections,
  Db,
  DbRead,
  Doc,
  Id,
  IdentityHandle,
  MutationCtx,
  QueryCtx,
  Range,
  ReadHandle,
  Scan,
  WriteHandle,
} from "#src/engine/Definition";
import { ConstraintViolation, DocumentNotFound, idColumn } from "#src/engine/Definition";
import type { KeyValue } from "#src/engine/Key";
import { encodeKeyUnsafe, KeyEncodingError, KeyRange, toHex } from "#src/engine/Key";
import type { Recorder } from "#src/engine/ReadSet";
import type { Storage, StoredDocument } from "#src/engine/Storage";
import { coerce } from "#src/engine/Unsafe";

/** One execution of one function: its storage view, its reads, its clock. */
export type Execution = {
  readonly storage: Storage;
  readonly catalog: Catalog;
  readonly recorder: Recorder;
  readonly now: number;
};

type AnyDoc = Body & { readonly _id: Id; readonly _version: bigint };

const toDoc = (stored: StoredDocument): AnyDoc => ({
  ...stored.body,
  _id: stored.docId,
  _version: stored.version,
});

const columnValue = (docId: Id, body: Body, column: string): KeyValue =>
  column === idColumn ? docId : coerce<KeyValue>(body[column]);

/** The key a document occupies in an index, or a `ConstraintViolation`. */
export const indexKey = (
  index: ResolvedIndex,
  docId: Id,
  body: Body,
): Effect.Effect<Uint8Array, ConstraintViolation> =>
  Effect.suspend(() => {
    try {
      return Effect.succeed(
        encodeKeyUnsafe(
          index.columns.map((column) => columnValue(docId, body, column)),
          index.kinds,
        ),
      );
    } catch (caught) {
      return caught instanceof KeyEncodingError
        ? Effect.fail(
            new ConstraintViolation({
              collection: index.collection,
              reason: `index ${index.name}: ${caught.message}`,
            }),
          )
        : Effect.die(caught);
    }
  });

// -------------------------------------------------------------------------------------
// ranges
// -------------------------------------------------------------------------------------

type RangeBuilderImpl = Range & {
  readonly eq: (column: string, value: unknown) => RangeBuilderImpl;
  readonly gt: (column: string, value: unknown) => Range;
  readonly gte: (column: string, value: unknown) => Range;
  readonly lt: (column: string, value: unknown) => Range;
  readonly lte: (column: string, value: unknown) => Range;
};

const makeRangeBuilder = (
  index: ResolvedIndex,
  constrained: ReadonlyArray<KeyValue>,
): RangeBuilderImpl => {
  const prefix = encodeKeyUnsafe(constrained, index.kinds.slice(0, constrained.length));
  const position = constrained.length;

  const expect = (column: string) => {
    const next = index.columns[position];
    if (next !== column) {
      throw new Error(
        `index ${index.qualifiedName} constrains ${next ?? "no further column"} at position ` +
          `${position}, not ${column}`,
      );
    }
  };

  const encodeAt = (value: unknown) =>
    encodeKeyUnsafe([coerce<KeyValue>(value)], [index.kinds[position] ?? "auto"]);

  const bound = (range: { readonly lo: Uint8Array; readonly hi: Uint8Array }): Range => ({
    indexId: index.indexId,
    lo: range.lo,
    hi: range.hi,
  });

  const whole = KeyRange.eq(prefix);

  return {
    indexId: index.indexId,
    lo: whole.lo,
    hi: whole.hi,
    eq: (column, value) => {
      expect(column);
      return makeRangeBuilder(index, [...constrained, coerce<KeyValue>(value)]);
    },
    gt: (column, value) => {
      expect(column);
      return bound(KeyRange.gt(prefix, encodeAt(value)));
    },
    gte: (column, value) => {
      expect(column);
      return bound(KeyRange.gte(prefix, encodeAt(value)));
    },
    lt: (column, value) => {
      expect(column);
      return bound(KeyRange.lt(prefix, encodeAt(value)));
    },
    lte: (column, value) => {
      expect(column);
      return bound(KeyRange.lte(prefix, encodeAt(value)));
    },
  };
};

// -------------------------------------------------------------------------------------
// writes
// -------------------------------------------------------------------------------------

/**
 * Buffers one transaction's net effect on each document.
 *
 * Writes are buffered rather than applied as they happen, so index maintenance
 * is one pass over one change set at commit time (see {@link apply}) instead of
 * being spread across the committer.
 *
 * The old document is read the first time a document is touched, inside the
 * transaction that is about to commit, and kept as `before`. That is the read
 * that makes `patch` and `delete` remove the correct index entries — the single
 * most common source of bugs in this kind of engine.
 *
 * A document written twice in one mutation produces one change, and one
 * inserted and then deleted produces none.
 */
export interface Writer {
  readonly txId: bigint;
  readonly nextId: (collectionId: number) => Id;
  readonly write: (
    collection: ResolvedCollection,
    docId: Id,
    before: Option.Option<Body>,
    after: Option.Option<Body>,
  ) => Effect.Effect<void, ConstraintViolation>;
  /**
   * The buffered state of a document: `None` if this mutation has not touched
   * it, `Some(None)` if it deleted it, `Some(Some(body))` if it wrote it.
   *
   * Reads by id consult this, so a handler sees its own writes. Range scans do
   * not: an index is only maintained at commit.
   */
  readonly buffered: (collectionId: number, docId: Id) => Option.Option<Option.Option<Body>>;
  readonly changes: Effect.Effect<{
    readonly documents: ReadonlyArray<DocumentChange>;
    readonly indexDeltas: ReadonlyArray<IndexDelta>;
  }>;
}

type Tracked = {
  readonly collection: ResolvedCollection;
  readonly docId: Id;
  readonly before: Option.Option<Body>;
  after: Option.Option<Body>;
};

const trackedKey = (collectionId: number, docId: Id) => `${collectionId}:${docId}`;

export const makeWriter = (options: { readonly txId: bigint }): Writer => {
  const { txId } = options;
  const tracked = new Map<string, Tracked>();
  let counter = 0;

  /**
   * Ids come from a per-attempt seeded stream rather than randomness, so a
   * mutation is deterministic and retryable. `(txId, collectionId, counter)` is
   * unique for the life of the database.
   */
  const nextId = (collectionId: number): Id => {
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    view.setBigUint64(0, txId, false);
    view.setUint32(8, collectionId, false);
    view.setUint32(12, counter, false);
    counter += 1;
    return coerce<Id>(toHex(bytes));
  };

  const write: Writer["write"] = (collection, docId, before, after) =>
    Effect.gen(function* () {
      // Encode now rather than at commit, so an unencodable key is reported as a
      // `ConstraintViolation` from the write that caused it.
      if (Option.isSome(after)) {
        for (const index of collection.indexes) {
          yield* indexKey(index, docId, after.value);
        }
      }

      const key = trackedKey(collection.collectionId, docId);
      const existing = tracked.get(key);
      if (existing === undefined) {
        tracked.set(key, { collection, docId, before, after });
      } else {
        existing.after = after;
      }
    });

  const buffered: Writer["buffered"] = (collectionId, docId) =>
    Option.map(
      Option.fromNullishOr(tracked.get(trackedKey(collectionId, docId))),
      (entry) => entry.after,
    );

  const changes = Effect.gen(function* () {
    const documents: Array<DocumentChange> = [];
    const indexDeltas: Array<IndexDelta> = [];

    for (const entry of tracked.values()) {
      if (Option.isNone(entry.before) && Option.isNone(entry.after)) continue;

      documents.push({
        collectionId: entry.collection.collectionId,
        docId: entry.docId,
        before: entry.before,
        after: entry.after,
      });

      for (const index of entry.collection.indexes) {
        if (Option.isSome(entry.before)) {
          indexDeltas.push({
            indexId: index.indexId,
            key: yield* Effect.orDie(indexKey(index, entry.docId, entry.before.value)),
            docId: entry.docId,
            operation: "remove",
          });
        }
        // An entry is republished even when its key is unchanged: its version
        // moved, and that is how a subscription notices a document in range
        // changed without reading the document table.
        if (Option.isSome(entry.after)) {
          indexDeltas.push({
            indexId: index.indexId,
            key: yield* Effect.orDie(indexKey(index, entry.docId, entry.after.value)),
            docId: entry.docId,
            operation: "insert",
          });
        }
      }
    }

    return { documents, indexDeltas };
  });

  return { txId, nextId, write, buffered, changes };
};

/**
 * Index maintenance: the one function that changes stored state.
 *
 * It is the first transactional consumer of a change set, and deliberately the
 * only one the committer calls. Extracting a general transactional consumer
 * interface later is a change to this one call site rather than a search across
 * the committer.
 *
 * Removals run before insertions. A write that leaves a document's key
 * unchanged produces both for the same key, and the entry has to survive with
 * the new version rather than be deleted after it was rewritten.
 */
export const apply = Effect.fnUntraced(function* (options: {
  readonly storage: Storage;
  readonly changeSet: ChangeSet;
}) {
  const { changeSet, storage } = options;

  for (const delta of changeSet.indexDeltas) {
    if (delta.operation === "remove") {
      yield* storage.deleteIndexEntry(delta.indexId, delta.key, delta.docId);
    }
  }

  for (const change of changeSet.documents) {
    yield* Option.isSome(change.after)
      ? storage.writeDocument(change.collectionId, change.docId, changeSet.txId, change.after.value)
      : storage.deleteDocument(change.collectionId, change.docId);
  }

  for (const delta of changeSet.indexDeltas) {
    if (delta.operation === "insert") {
      yield* storage.writeIndexEntry(delta.indexId, delta.key, delta.docId, changeSet.txId);
    }
  }
});

// -------------------------------------------------------------------------------------
// handles
// -------------------------------------------------------------------------------------

type AnyReadHandle = ReadHandle<Collections, string>;
type AnyWriteHandle = WriteHandle<Collections, string>;
type AnyScan = Scan<Collections, string>;

const makeScan = (
  execution: Execution,
  collection: ResolvedCollection,
  range: Range,
  direction: "asc" | "desc",
): AnyScan => {
  const run = (limit: number) =>
    Effect.gen(function* () {
      // The whole range is recorded, not just the rows the limit returned: a
      // page has to be refilled from beyond its limit when a row leaves it.
      execution.recorder.range({ indexId: range.indexId, lo: range.lo, hi: range.hi });

      const rows = yield* execution.storage.scanIndex({
        indexId: range.indexId,
        collectionId: collection.collectionId,
        lo: range.lo,
        hi: range.hi,
        direction,
        limit,
      });

      return rows.map(toDoc);
    });

  return {
    order: (next) => makeScan(execution, collection, range, next),
    take: (n) => coerce(run(n)),
    first: coerce(Effect.map(run(1), (rows) => Option.fromNullishOr(rows[0]))),
  };
};

/**
 * A document as the current mutation sees it before commit.
 *
 * `None` when this mutation has not touched it; `Some(None)` when it deleted
 * it. Queries have no overlay: nothing they can do changes what they read.
 */
type Overlay = (id: Id) => Option.Option<Option.Option<AnyDoc>>;

const makeReadHandle = (
  execution: Execution,
  collection: ResolvedCollection,
  overlay?: Overlay,
): AnyReadHandle => {
  const getOption = (id: Id) =>
    Effect.gen(function* () {
      const buffered = overlay?.(id) ?? Option.none();
      // A read served from this mutation's own buffer is not a read of stored
      // state, so it adds nothing to the read set.
      if (Option.isSome(buffered)) return buffered.value;

      const stored = yield* execution.storage.readDocument(collection.collectionId, id);

      execution.recorder.point({
        collectionId: collection.collectionId,
        docId: id,
        version: Option.map(stored, (document) => document.version),
      });

      return Option.map(stored, toDoc);
    });

  return {
    getOption: coerce(getOption),
    get: coerce((id: Id) =>
      Effect.flatMap(
        getOption(id),
        Option.match({
          onNone: () => Effect.fail(new DocumentNotFound({ collection: collection.name, id })),
          onSome: Effect.succeed,
        }),
      ),
    ),
    withIndex: coerce((indexName: string, build: (builder: RangeBuilderImpl) => Range) => {
      const index = collection.indexesByName.get(indexName);
      if (index === undefined) {
        throw new Error(`collection ${collection.name} has no index ${indexName}`);
      }
      return makeScan(execution, collection, build(makeRangeBuilder(index, [])), "asc");
    }),
  };
};

/**
 * Documents are validated on write and never on read.
 *
 * The decoded value is what gets stored, so a field schema whose decoded form
 * differs from its JSON form would not round trip. Field schemas are expected
 * to be identity codecs over JSON.
 */
const validateBody = (
  collection: ResolvedCollection,
  body: unknown,
): Effect.Effect<Body, ConstraintViolation> =>
  Effect.mapError(
    collection.validate(body),
    (reason) => new ConstraintViolation({ collection: collection.name, reason }),
  );

const bodyOf = (document: AnyDoc): Body => {
  const { _id: _unusedId, _version: _unusedVersion, ...body } = document;
  return body;
};

const makeWriteHandle = (
  execution: Execution,
  collection: ResolvedCollection,
  writer: Writer,
): AnyWriteHandle => {
  const overlay: Overlay = (id) =>
    Option.map(writer.buffered(collection.collectionId, id), (after) =>
      Option.map(after, (body): AnyDoc => ({ ...body, _id: id, _version: writer.txId })),
    );

  const read = makeReadHandle(execution, collection, overlay);

  /**
   * The document this write is replacing.
   *
   * `stored` is what the transaction holds and becomes the change set's
   * `before`; `current` folds in anything this mutation already wrote, so two
   * patches to the same document compose.
   */
  const requireDocument = Effect.fnUntraced(function* (id: Id) {
    const stored = yield* execution.storage.readDocument(collection.collectionId, id);

    execution.recorder.point({
      collectionId: collection.collectionId,
      docId: id,
      version: Option.map(stored, (document) => document.version),
    });

    const buffered = overlay(id);
    const current = Option.isSome(buffered)
      ? Option.map(buffered.value, bodyOf)
      : Option.map(stored, (document) => document.body);

    if (Option.isNone(current)) {
      return yield* new DocumentNotFound({ collection: collection.name, id });
    }

    return { before: Option.map(stored, (document) => document.body), current: current.value };
  });

  return {
    ...read,
    insert: coerce((document: Body) =>
      Effect.gen(function* () {
        const id = writer.nextId(collection.collectionId);
        const body = yield* validateBody(collection, document);
        yield* writer.write(collection, id, Option.none(), Option.some(body));
        return id;
      }),
    ),
    patch: coerce((id: Id, partial: Body) =>
      Effect.gen(function* () {
        const existing = yield* requireDocument(id);
        const body = yield* validateBody(collection, { ...existing.current, ...partial });
        yield* writer.write(collection, id, existing.before, Option.some(body));
      }),
    ),
    replace: coerce((id: Id, document: Body) =>
      Effect.gen(function* () {
        const existing = yield* requireDocument(id);
        const body = yield* validateBody(collection, document);
        yield* writer.write(collection, id, existing.before, Option.some(body));
      }),
    ),
    delete: coerce((id: Id) =>
      Effect.gen(function* () {
        const existing = yield* requireDocument(id);
        yield* writer.write(collection, id, existing.before, Option.none());
      }),
    ),
  };
};

// -------------------------------------------------------------------------------------
// contexts
// -------------------------------------------------------------------------------------

const makeIdentity = (execution: Execution): IdentityHandle => ({
  presence: Effect.sync(() => {
    execution.recorder.identity("presence");
    return false;
  }),
  principal: Effect.sync(() => {
    execution.recorder.identity("presence");
    return Option.none();
  }),
});

const withCollections = <Handle>(
  catalog: Catalog,
  make: (collection: ResolvedCollection) => Handle,
  extra: Record<string, unknown>,
) => {
  const handles: Record<string, Handle> = {};
  for (const collection of catalog.collections) {
    handles[collection.name] = make(collection);
  }
  return { ...handles, ...extra, collections: handles };
};

export const makeQueryCtx = <C extends Collections>(execution: Execution): QueryCtx<C> => ({
  db: coerce<DbRead<C>>(
    withCollections(execution.catalog, (collection) => makeReadHandle(execution, collection), {}),
  ),
  identity: makeIdentity(execution),
  now: execution.now,
});

export const makeMutationCtx = <C extends Collections>(
  execution: Execution,
  writer: Writer,
): MutationCtx<C> => ({
  db: coerce<Db<C>>(
    withCollections(
      execution.catalog,
      (collection) => makeWriteHandle(execution, collection, writer),
      {
        id: (name: string) => {
          const collection = execution.catalog.byName.get(name);
          if (collection === undefined) throw new Error(`unknown collection ${name}`);
          return Effect.sync(() => writer.nextId(collection.collectionId));
        },
      },
    ),
  ),
  identity: makeIdentity(execution),
  now: execution.now,
});

export type { AnyDoc, Doc };
