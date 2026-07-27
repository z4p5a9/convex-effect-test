import { Clock, Effect, Option, Queue, Schema, type Scope, Semaphore, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";
import type { SqlError } from "effect/unstable/sql/SqlError";

import type {
  Api,
  ArgumentFields,
  Arguments,
  MutationDefinition,
  QueryDefinition,
} from "./Functions.ts";
import { compareKeys, encodeKey, successor, type KeyComponent } from "./KeyEncoding.ts";
import {
  CatalogMismatch,
  ConflictDetected,
  type ConflictValidator,
  ConstraintViolation,
  DocumentNotFound,
  InvalidRange,
  StorageConformanceError,
  type ChangeSet,
  type DocumentChange,
  type IndexDelta,
  type PointRead,
  type RangeRead,
  type ReadSet,
  type ResultDelta,
  type StoredDocument,
  noConflictValidator,
} from "./Model.ts";
import {
  encodedId,
  idFromBytes,
  idSchemaCollection,
  idToBytes,
  type CollectionDefinition,
  type EngineSchema,
  type FieldSchemas,
  type Id,
  type IndexDefinition,
} from "./Schema.ts";

type Body = Readonly<Record<string, unknown>>;

type CatalogRow = {
  readonly kind: "collection" | "index" | "aggregate";
  readonly entityId: number;
  readonly name: Uint8Array | string;
  readonly parentId: number | null;
  readonly definition: unknown;
};

type DocumentRow = {
  readonly docId: Uint8Array;
  readonly version: number | string | bigint;
  readonly body: Body | string;
};

type JournalHeadRow = {
  readonly txId: number | string | bigint;
  readonly txTime: number | string | bigint;
};

type JournalRow = {
  readonly changeSet: Uint8Array | string;
};

type StorageCapabilitiesRow = {
  readonly pageSize: number | string;
  readonly rowFormat: string;
};

type RuntimeIndex = {
  readonly id: number;
  readonly name: string;
  readonly columns: ReadonlyArray<string>;
};

type RuntimeCollection = {
  readonly id: number;
  readonly name: string;
  readonly definition: CollectionDefinition;
  readonly decodeDocument: (
    input: unknown,
  ) => Effect.Effect<Readonly<Record<string, unknown>>, Schema.SchemaError>;
  readonly indexes: ReadonlyMap<string, RuntimeIndex>;
};

type RuntimeSchema = {
  readonly collections: ReadonlyMap<string, RuntimeCollection>;
  readonly sql: SqlClient.SqlClient;
};

type MutableReadSet = {
  readonly ranges: Array<RangeRead>;
  readonly points: Array<PointRead>;
};

type StagedDocument = {
  readonly collection: RuntimeCollection;
  readonly id: Id;
  readonly before: Body | null;
  readonly after: Body | null;
};

type MutationState = {
  readonly txId: bigint;
  readonly staged: Map<string, StagedDocument>;
  nextId: bigint;
};

type VersionedResult = ReadonlyArray<StoredDocument>;

type LiveSubscription = {
  readonly id: number;
  readonly execute: (
    now: number,
  ) => Effect.Effect<{ readonly result: unknown; readonly readSet: ReadSet }>;
  readonly queue: Queue.Queue<ResultDelta<StoredDocument>>;
  result: VersionedResult;
  readSet: ReadSet;
};

export interface IdentityHandle {
  readonly dependency: "none";
}

export interface Range {
  readonly lo: Uint8Array;
  readonly hi: Uint8Array;
}

export class RangeBuilder {
  readonly #collection: RuntimeCollection;
  readonly #index: RuntimeIndex;
  #components: Array<KeyComponent> = [];
  #nextColumn = 0;
  #range: Range | undefined;

  constructor(collection: RuntimeCollection, index: RuntimeIndex) {
    this.#collection = collection;
    this.#index = index;
  }

  #checkColumn(column: string): Schema.Top | undefined {
    if (this.#range !== undefined) {
      throw new InvalidRange({ message: "An inequality must be the final range constraint" });
    }
    const expected = this.#index.columns[this.#nextColumn];
    if (expected !== column) {
      throw new InvalidRange({
        message: `Expected index column "${expected ?? "<none>"}", received "${column}"`,
      });
    }
    return this.#collection.definition.fields[column];
  }

  #component(columnSchema: Schema.Top | undefined, value: unknown): KeyComponent {
    if (idSchemaCollection(columnSchema as Schema.Top) !== undefined) {
      if (typeof value !== "string") {
        throw new InvalidRange({ message: "An id range value must be a string" });
      }
      return encodedId(value);
    }
    if (
      value === null ||
      typeof value === "boolean" ||
      typeof value === "number" ||
      typeof value === "string" ||
      value instanceof Uint8Array
    ) {
      return value;
    }
    throw new InvalidRange({ message: `Unsupported range value for index column` });
  }

  eq(column: string, value: unknown): this {
    const schema = this.#checkColumn(column);
    this.#components.push(this.#component(schema, value));
    this.#nextColumn++;
    return this;
  }

  #inequality(column: string, value: unknown, operator: "gte" | "gt" | "lt" | "lte"): this {
    const schema = this.#checkColumn(column);
    const prefix = encodeKey(this.#components);
    const bound = encodeKey([...this.#components, this.#component(schema, value)]);
    const prefixHi = prefix.length === 0 ? Uint8Array.of(0xff) : successor(prefix);
    if (operator === "gte") this.#range = { lo: bound, hi: prefixHi };
    else if (operator === "gt") {
      const lo = new Uint8Array(bound.length + 1);
      lo.set(bound);
      this.#range = { lo, hi: prefixHi };
    } else if (operator === "lt") this.#range = { lo: prefix, hi: bound };
    else this.#range = { lo: prefix, hi: successor(bound) };
    this.#nextColumn++;
    return this;
  }

  gte(column: string, value: unknown): this {
    return this.#inequality(column, value, "gte");
  }

  gt(column: string, value: unknown): this {
    return this.#inequality(column, value, "gt");
  }

  lt(column: string, value: unknown): this {
    return this.#inequality(column, value, "lt");
  }

  lte(column: string, value: unknown): this {
    return this.#inequality(column, value, "lte");
  }

  build(): Range {
    if (this.#range !== undefined) return this.#range;
    const prefix = encodeKey(this.#components);
    return {
      lo: prefix,
      hi: prefix.length === 0 ? Uint8Array.of(0xff) : successor(prefix),
    };
  }
}

export interface Scan {
  readonly order: (direction: "asc" | "desc") => Scan;
  readonly take: (count: number) => Effect.Effect<ReadonlyArray<StoredDocument>, SqlError>;
  readonly first: Effect.Effect<Option.Option<StoredDocument>, SqlError>;
}

export interface ReadHandle {
  readonly get: (id: Id) => Effect.Effect<StoredDocument, DocumentNotFound | SqlError>;
  readonly getOption: (id: Id) => Effect.Effect<Option.Option<StoredDocument>, SqlError>;
  readonly withIndex: (index: string, range: (builder: RangeBuilder) => RangeBuilder) => Scan;
}

export interface WriteHandle extends ReadHandle {
  readonly insert: (document: Body) => Effect.Effect<Id, ConstraintViolation | SqlError>;
  readonly patch: (
    id: Id,
    partial: Body,
  ) => Effect.Effect<void, DocumentNotFound | ConstraintViolation | SqlError>;
  readonly replace: (
    id: Id,
    document: Body,
  ) => Effect.Effect<void, DocumentNotFound | ConstraintViolation | SqlError>;
  readonly delete: (id: Id) => Effect.Effect<void, DocumentNotFound | SqlError>;
}

export type DbRead = Readonly<Record<string, ReadHandle>> & {
  readonly collections: Readonly<Record<string, ReadHandle>>;
  readonly customers: ReadHandle;
  readonly orders: ReadHandle;
};

export type Db = Readonly<Record<string, WriteHandle>> & {
  readonly collections: Readonly<Record<string, WriteHandle>>;
  readonly customers: WriteHandle;
  readonly orders: WriteHandle;
  readonly id: (collection: string) => Effect.Effect<Id, ConstraintViolation>;
};

export interface QueryCtx {
  readonly db: DbRead;
  readonly identity: IdentityHandle;
  readonly now: number;
}

export interface MutationCtx {
  readonly db: Db;
  readonly identity: IdentityHandle;
  readonly now: number;
}

export interface Subscription<A> {
  readonly initial: A;
  readonly changes: Stream.Stream<ResultDelta<StoredDocument>>;
}

const asBigInt = (value: number | string | bigint | null | undefined): bigint =>
  value === null || value === undefined ? 0n : BigInt(value);

const encodeJson = Schema.encodeSync(Schema.UnknownFromJsonString);
const decodeJson = Schema.decodeUnknownSync(Schema.UnknownFromJsonString);

const bodyFromRow = (value: Body | string): Body =>
  typeof value === "string" ? (decodeJson(value) as Body) : value;

const nameFromRow = (value: Uint8Array | string): string =>
  typeof value === "string" ? value : Buffer.from(value).toString("utf8");

const stableJsonValue = (value: unknown): string => {
  if (value === null || typeof value !== "object") return encodeJson(value);
  if (Array.isArray(value)) return `[${value.map(stableJsonValue).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${encodeJson(key)}:${stableJsonValue(item)}`)
    .join(",")}}`;
};

const stableJson = (value: unknown): string => stableJsonValue(decodeJson(encodeJson(value)));

const definitionJson = (
  kind: "collection" | "index",
  collectionName: string,
  definition: CollectionDefinition,
  index?: IndexDefinition,
): unknown =>
  kind === "collection"
    ? {
        collection: collectionName,
        fields: Object.fromEntries(
          Object.entries(definition.fields).map(([name, schema]) => [name, schema.ast]),
        ),
      }
    : { collection: collectionName, columns: index?.columns ?? [], unique: false };

const bootstrapCatalog = Effect.fnUntraced(function* (schema: EngineSchema) {
  const sql = yield* SqlClient.SqlClient;
  const capabilities = yield* sql<StorageCapabilitiesRow>`
    SELECT
      @@innodb_page_size AS page_size,
      row_format AS row_format
    FROM information_schema.tables
    WHERE table_schema = DATABASE() AND table_name = 'index_entries'
  `;
  const capability = capabilities[0];
  if (
    capability === undefined ||
    Number(capability.pageSize) < 8192 ||
    capability.rowFormat.toUpperCase() !== "DYNAMIC"
  ) {
    return yield* new StorageConformanceError({
      message:
        "index_entries requires InnoDB DYNAMIC row format and an InnoDB page size of at least 8192 bytes for 1024-byte keys",
    });
  }
  const existing = yield* sql<CatalogRow>`SELECT * FROM catalog ORDER BY kind, entity_id`;
  let nextId = existing.reduce((maximum, row) => Math.max(maximum, Number(row.entityId)), 0) + 1;
  const rowsByKey = new Map<string, CatalogRow>(
    existing.map((row) => [`${row.kind}:${nameFromRow(row.name)}`, row] as const),
  );
  const runtimeCollections = new Map<string, RuntimeCollection>();

  for (const [collectionName, collectionDefinition] of Object.entries(schema.collections)) {
    const collectionJson = definitionJson("collection", collectionName, collectionDefinition);
    const collectionKey = `collection:${collectionName}`;
    let collectionRow = rowsByKey.get(collectionKey);
    if (collectionRow === undefined) {
      const id = nextId++;
      yield* sql`
        INSERT INTO catalog
          (kind, entity_id, name, parent_id, definition, state, created_tx)
        VALUES
          ('collection', ${id}, ${Buffer.from(collectionName)}, NULL,
           ${encodeJson(collectionJson)}, 'available', 0)
      `;
      collectionRow = {
        kind: "collection",
        entityId: id,
        name: collectionName,
        parentId: null,
        definition: collectionJson,
      };
    } else if (stableJson(collectionRow.definition) !== stableJson(collectionJson)) {
      return yield* new CatalogMismatch({
        entity: collectionName,
        expected: stableJson(collectionJson),
        actual: stableJson(collectionRow.definition),
      });
    }

    const indexes = new Map<string, RuntimeIndex>();
    const allIndexes: ReadonlyArray<IndexDefinition> = [
      { name: "_primary", columns: ["_id"] },
      ...collectionDefinition.indexes,
    ];
    for (const index of allIndexes) {
      const catalogName = `${collectionName}.${index.name}`;
      const indexJson = definitionJson("index", collectionName, collectionDefinition, index);
      const indexKey = `index:${catalogName}`;
      let indexRow = rowsByKey.get(indexKey);
      if (indexRow === undefined) {
        const id = nextId++;
        yield* sql`
          INSERT INTO catalog
            (kind, entity_id, name, parent_id, definition, state, created_tx)
          VALUES
            ('index', ${id}, ${Buffer.from(catalogName)}, ${collectionRow.entityId},
             ${encodeJson(indexJson)}, 'available', 0)
        `;
        indexRow = {
          kind: "index",
          entityId: id,
          name: catalogName,
          parentId: collectionRow.entityId,
          definition: indexJson,
        };
      } else if (
        stableJson(indexRow.definition) !== stableJson(indexJson) ||
        Number(indexRow.parentId) !== Number(collectionRow.entityId)
      ) {
        return yield* new CatalogMismatch({
          entity: catalogName,
          expected: stableJson(indexJson),
          actual: stableJson(indexRow.definition),
        });
      }
      indexes.set(index.name, {
        id: Number(indexRow.entityId),
        name: index.name,
        columns: index.columns,
      });
    }

    runtimeCollections.set(collectionName, {
      id: Number(collectionRow.entityId),
      name: collectionName,
      definition: collectionDefinition,
      decodeDocument: Schema.decodeUnknownEffect(
        Schema.Struct(collectionDefinition.fields as FieldSchemas),
      ),
      indexes,
    });
  }

  return { collections: runtimeCollections, sql } satisfies RuntimeSchema;
});

const readDocument = Effect.fnUntraced(function* (
  collection: RuntimeCollection,
  id: Id,
  reads: MutableReadSet,
  sql: SqlClient.SqlClient,
  mutation?: MutationState,
) {
  const staged = mutation?.staged.get(`${collection.id}:${id}`);
  if (staged !== undefined) {
    const version =
      staged.after === null ? Option.none<bigint>() : Option.some(mutation?.txId ?? 0n);
    reads.points.push({ collectionId: collection.id, docId: id, version });
    return staged.after === null
      ? Option.none<StoredDocument>()
      : Option.some({ ...staged.after, _id: id, _version: mutation?.txId ?? 0n } as StoredDocument);
  }

  const rows = yield* sql<DocumentRow>`
    SELECT doc_id, version, body
    FROM documents
    WHERE collection_id = ${collection.id} AND doc_id = ${Buffer.from(idToBytes(id))}
  `;
  const row = rows[0];
  const version = row === undefined ? Option.none<bigint>() : Option.some(asBigInt(row.version));
  reads.points.push({ collectionId: collection.id, docId: id, version });
  return row === undefined
    ? Option.none<StoredDocument>()
    : Option.some({
        ...bodyFromRow(row.body),
        _id: idFromBytes(row.docId),
        _version: asBigInt(row.version),
      } as StoredDocument);
});

const indexComponent = (
  collection: RuntimeCollection,
  column: string,
  id: Id,
  body: Body,
): KeyComponent => {
  if (column === "_id") return encodedId(id);
  const value = body[column] ?? null;
  if (idSchemaCollection(collection.definition.fields[column] as Schema.Top) !== undefined) {
    if (typeof value !== "string") {
      throw new ConstraintViolation({
        message: `Indexed id field "${collection.name}.${column}" is not a string`,
      });
    }
    return encodedId(value);
  }
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string" ||
    value instanceof Uint8Array
  ) {
    return value;
  }
  throw new ConstraintViolation({
    message: `Field "${collection.name}.${column}" has an unsupported indexed value`,
  });
};

const indexKey = (
  collection: RuntimeCollection,
  index: RuntimeIndex,
  id: Id,
  body: Body,
): Uint8Array =>
  encodeKey(index.columns.map((column) => indexComponent(collection, column, id, body)));

const containsNaN = (value: unknown): boolean => {
  if (typeof value === "number") return Number.isNaN(value);
  if (Array.isArray(value)) return value.some(containsNaN);
  if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
    return Object.values(value).some(containsNaN);
  }
  return false;
};

const validateDocument = (
  collection: RuntimeCollection,
  body: Body,
): Effect.Effect<Body, ConstraintViolation> =>
  collection.decodeDocument(body).pipe(
    Effect.filterOrFail(
      (validated) => !containsNaN(validated),
      () =>
        new ConstraintViolation({
          message: `NaN cannot be stored in collection "${collection.name}"`,
        }),
    ),
    Effect.mapError(
      (cause) =>
        new ConstraintViolation({
          message: `Invalid document for collection "${collection.name}"`,
          cause,
        }),
    ),
  );

const stagedDocument = Effect.fnUntraced(function* (
  collection: RuntimeCollection,
  id: Id,
  reads: MutableReadSet,
  sql: SqlClient.SqlClient,
  mutation: MutationState,
) {
  const existing = mutation.staged.get(`${collection.id}:${id}`);
  if (existing !== undefined) return existing;
  const current = yield* readDocument(collection, id, reads, sql, mutation);
  const before = Option.match(current, {
    onNone: () => null,
    onSome: (document) => {
      const { _id: _ignoredId, _version: _ignoredVersion, ...body } = document;
      return body;
    },
  });
  return {
    collection,
    id,
    before,
    after: before,
  } satisfies StagedDocument;
});

const makeReadHandle = (
  collection: RuntimeCollection,
  reads: MutableReadSet,
  sql: SqlClient.SqlClient,
  mutation?: MutationState,
): ReadHandle => {
  const getOption = (id: Id) => readDocument(collection, id, reads, sql, mutation);
  const get = (id: Id) =>
    getOption(id).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new DocumentNotFound({ collection: collection.name, id })),
          onSome: Effect.succeed,
        }),
      ),
    );

  const withIndex = (
    indexName: string,
    makeRange: (builder: RangeBuilder) => RangeBuilder,
  ): Scan => {
    const index = collection.indexes.get(indexName);
    if (index === undefined) {
      throw new InvalidRange({
        message: `Unknown index "${collection.name}.${indexName}"`,
      });
    }
    const range = makeRange(new RangeBuilder(collection, index)).build();
    const makeScan = (direction: "asc" | "desc"): Scan => {
      const take = (count: number) =>
        Effect.gen(function* () {
          if (!Number.isSafeInteger(count) || count < 0) {
            return yield* Effect.die(
              new InvalidRange({ message: `take() requires a non-negative integer` }),
            );
          }
          reads.ranges.push({ indexId: index.id, lo: range.lo, hi: range.hi });
          const ordering =
            direction === "asc"
              ? "ie.key_bytes ASC, ie.doc_id ASC"
              : "ie.key_bytes DESC, ie.doc_id DESC";
          const rows = yield* sql.unsafe<DocumentRow>(
            `SELECT d.doc_id, d.version, d.body
             FROM index_entries ie
             INNER JOIN documents d
               ON d.collection_id = ? AND d.doc_id = ie.doc_id
             WHERE ie.index_id = ? AND ie.key_bytes >= ? AND ie.key_bytes < ?
             ORDER BY ${ordering}
             LIMIT ${count}`,
            [collection.id, index.id, Buffer.from(range.lo), Buffer.from(range.hi)],
          );
          return rows.map(
            (row) =>
              ({
                ...bodyFromRow(row.body),
                _id: idFromBytes(row.docId),
                _version: asBigInt(row.version),
              }) as StoredDocument,
          );
        });
      return {
        order: makeScan,
        take,
        first: take(1).pipe(Effect.map((documents) => Option.fromNullishOr(documents[0]))),
      };
    };
    return makeScan("asc");
  };

  return { get, getOption, withIndex };
};

const makeDb = (
  runtime: RuntimeSchema,
  reads: MutableReadSet,
  mutation?: MutationState,
): DbRead | Db => {
  const handles: Record<string, ReadHandle | WriteHandle> = {};
  for (const collection of runtime.collections.values()) {
    const read = makeReadHandle(collection, reads, runtime.sql, mutation);
    if (mutation === undefined) {
      handles[collection.name] = read;
      continue;
    }

    const insert = (body: Body) =>
      Effect.gen(function* () {
        const validated = yield* validateDocument(collection, body);
        const id = yield* generateId(collection.name, mutation);
        mutation.staged.set(`${collection.id}:${id}`, {
          collection,
          id,
          before: null,
          after: validated,
        });
        return id;
      });
    const replace = (id: Id, body: Body) =>
      Effect.gen(function* () {
        const current = yield* stagedDocument(collection, id, reads, runtime.sql, mutation);
        if (current.before === null && current.after === null) {
          return yield* new DocumentNotFound({ collection: collection.name, id });
        }
        const validated = yield* validateDocument(collection, body);
        mutation.staged.set(`${collection.id}:${id}`, { ...current, after: validated });
        return undefined;
      });
    const patch = (id: Id, partial: Body) =>
      Effect.gen(function* () {
        const current = yield* stagedDocument(collection, id, reads, runtime.sql, mutation);
        if (current.after === null) {
          return yield* new DocumentNotFound({ collection: collection.name, id });
        }
        const validated = yield* validateDocument(collection, { ...current.after, ...partial });
        mutation.staged.set(`${collection.id}:${id}`, { ...current, after: validated });
        return undefined;
      });
    const remove = (id: Id) =>
      Effect.gen(function* () {
        const current = yield* stagedDocument(collection, id, reads, runtime.sql, mutation);
        if (current.after === null) {
          return yield* new DocumentNotFound({ collection: collection.name, id });
        }
        mutation.staged.set(`${collection.id}:${id}`, { ...current, after: null });
        return undefined;
      });
    handles[collection.name] = { ...read, insert, replace, patch, delete: remove };
  }

  if (mutation === undefined) {
    return Object.assign({}, handles, { collections: handles }) as DbRead;
  }
  const id = (collectionName: string) => generateId(collectionName, mutation);
  return Object.assign({}, handles, { collections: handles, id }) as Db;
};

const generateId = (
  collectionName: string,
  mutation: MutationState,
): Effect.Effect<Id, ConstraintViolation> =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(Number(mutation.txId))) {
      return yield* new ConstraintViolation({ message: "Transaction id exceeds the MVP id range" });
    }
    const bytes = new Uint8Array(16);
    const view = new DataView(bytes.buffer);
    view.setBigUint64(0, mutation.txId, false);
    view.setBigUint64(8, mutation.nextId++, false);
    return idFromBytes(bytes) as Id;
  }).pipe(
    Effect.mapError((error) =>
      error instanceof ConstraintViolation
        ? error
        : new ConstraintViolation({
            message: `Could not generate id for "${collectionName}"`,
            cause: error,
          }),
    ),
  );

const buildChangeSet = (
  txId: bigint,
  staged: Iterable<StagedDocument>,
): Effect.Effect<ChangeSet, ConstraintViolation> =>
  Effect.try({
    try: () => {
      const documents: Array<DocumentChange> = [];
      const indexDeltas: Array<IndexDelta> = [];
      for (const change of staged) {
        documents.push({
          collectionId: change.collection.id,
          docId: change.id,
          before: Option.fromNullishOr(change.before),
          after: Option.fromNullishOr(change.after),
        });
        for (const index of change.collection.indexes.values()) {
          if (change.before !== null) {
            indexDeltas.push({
              indexId: index.id,
              key: indexKey(change.collection, index, change.id, change.before),
              docId: change.id,
              operation: "remove",
            });
          }
          if (change.after !== null) {
            indexDeltas.push({
              indexId: index.id,
              key: indexKey(change.collection, index, change.id, change.after),
              docId: change.id,
              operation: "insert",
            });
          }
        }
      }
      return { txId, documents, indexDeltas };
    },
    catch: (cause) =>
      cause instanceof ConstraintViolation
        ? cause
        : new ConstraintViolation({ message: "Could not encode an index key", cause }),
  });

const applyChangeSet = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  changeSet: ChangeSet,
) {
  for (const delta of changeSet.indexDeltas) {
    if (delta.operation === "remove") {
      yield* sql`
        DELETE FROM index_entries
        WHERE index_id = ${delta.indexId}
          AND key_bytes = ${Buffer.from(delta.key)}
          AND doc_id = ${Buffer.from(idToBytes(delta.docId))}
      `;
    }
  }
  for (const change of changeSet.documents) {
    if (Option.isNone(change.after)) {
      yield* sql`
        DELETE FROM documents
        WHERE collection_id = ${change.collectionId}
          AND doc_id = ${Buffer.from(idToBytes(change.docId))}
      `;
    } else {
      yield* sql`
        INSERT INTO documents (collection_id, doc_id, version, body)
        VALUES (
          ${change.collectionId},
          ${Buffer.from(idToBytes(change.docId))},
          ${changeSet.txId},
          ${encodeJson(change.after.value)}
        )
        ON DUPLICATE KEY UPDATE version = VALUES(version), body = VALUES(body)
      `;
    }
  }
  for (const delta of changeSet.indexDeltas) {
    if (delta.operation === "insert") {
      yield* sql`
        INSERT INTO index_entries (index_id, key_bytes, doc_id, version)
        VALUES (
          ${delta.indexId},
          ${Buffer.from(delta.key)},
          ${Buffer.from(idToBytes(delta.docId))},
          ${changeSet.txId}
        )
      `;
    }
  }
});

export const encodeChangeSet = (changeSet: ChangeSet): Uint8Array =>
  Buffer.from(
    encodeJson({
      txId: changeSet.txId.toString(),
      documents: changeSet.documents.map((change) => ({
        collectionId: change.collectionId,
        docId: change.docId,
        before: Option.getOrNull(change.before),
        after: Option.getOrNull(change.after),
      })),
      indexDeltas: changeSet.indexDeltas.map((delta) => ({
        ...delta,
        key: Buffer.from(delta.key).toString("hex"),
      })),
    }),
  );

export const decodeChangeSet = (bytes: Uint8Array | string): ChangeSet => {
  const parsed = decodeJson(
    typeof bytes === "string" ? bytes : Buffer.from(bytes).toString("utf8"),
  ) as {
    readonly txId: string;
    readonly documents: ReadonlyArray<{
      readonly collectionId: number;
      readonly docId: Id;
      readonly before: Body | null;
      readonly after: Body | null;
    }>;
    readonly indexDeltas: ReadonlyArray<{
      readonly indexId: number;
      readonly key: string;
      readonly docId: Id;
      readonly operation: "insert" | "remove";
    }>;
  };
  return {
    txId: BigInt(parsed.txId),
    documents: parsed.documents.map((change) => ({
      ...change,
      before: Option.fromNullishOr(change.before),
      after: Option.fromNullishOr(change.after),
    })),
    indexDeltas: parsed.indexDeltas.map((delta) => ({
      ...delta,
      key: Uint8Array.from(Buffer.from(delta.key, "hex")),
    })),
  };
};

const matches = (readSet: ReadSet, changeSet: ChangeSet): boolean =>
  changeSet.documents.some((change) =>
    readSet.points.some(
      (point) => point.collectionId === change.collectionId && point.docId === change.docId,
    ),
  ) ||
  changeSet.indexDeltas.some((delta) =>
    readSet.ranges.some(
      (range) =>
        range.indexId === delta.indexId &&
        compareKeys(delta.key, range.lo) >= 0 &&
        compareKeys(delta.key, range.hi) < 0,
    ),
  );

const longestCommonSubsequence = (
  oldIds: ReadonlyArray<Id>,
  newIds: ReadonlyArray<Id>,
): ReadonlySet<Id> => {
  const lengths = Array.from({ length: oldIds.length + 1 }, () =>
    Array<number>(newIds.length + 1).fill(0),
  );
  for (let oldIndex = 1; oldIndex <= oldIds.length; oldIndex++) {
    const row = lengths[oldIndex];
    if (row === undefined) continue;
    for (let newIndex = 1; newIndex <= newIds.length; newIndex++) {
      row[newIndex] =
        oldIds[oldIndex - 1] === newIds[newIndex - 1]
          ? (lengths[oldIndex - 1]?.[newIndex - 1] ?? 0) + 1
          : Math.max(
              lengths[oldIndex - 1]?.[newIndex] ?? 0,
              lengths[oldIndex]?.[newIndex - 1] ?? 0,
            );
    }
  }
  const retained = new Set<Id>();
  let oldIndex = oldIds.length;
  let newIndex = newIds.length;
  while (oldIndex > 0 && newIndex > 0) {
    if (oldIds[oldIndex - 1] === newIds[newIndex - 1]) {
      retained.add(oldIds[oldIndex - 1] as Id);
      oldIndex--;
      newIndex--;
    } else if (
      (lengths[oldIndex - 1]?.[newIndex] ?? 0) >= (lengths[oldIndex]?.[newIndex - 1] ?? 0)
    ) {
      oldIndex--;
    } else {
      newIndex--;
    }
  }
  return retained;
};

export const diffResults = (
  txId: bigint,
  previous: VersionedResult,
  next: VersionedResult,
): ResultDelta<StoredDocument> => {
  const oldById = new Map(previous.map((document) => [document._id, document]));
  const newById = new Map(next.map((document) => [document._id, document]));
  const commonOld = previous.filter((document) => newById.has(document._id)).map((d) => d._id);
  const commonNew = next.filter((document) => oldById.has(document._id)).map((d) => d._id);
  const retained = longestCommonSubsequence(commonOld, commonNew);

  const removed = previous.flatMap((document, at) =>
    !newById.has(document._id) || !retained.has(document._id) ? [{ at, id: document._id }] : [],
  );
  const added = next.flatMap((document, at) =>
    !oldById.has(document._id) || !retained.has(document._id) ? [{ at, value: document }] : [],
  );
  const updated = next.flatMap((document, at) => {
    const old = oldById.get(document._id);
    return old !== undefined && retained.has(document._id) && old._version !== document._version
      ? [{ at, id: document._id, value: document }]
      : [];
  });
  return { txId, added, removed, updated };
};

const isEmptyDelta = (delta: ResultDelta<StoredDocument>): boolean =>
  delta.added.length === 0 && delta.removed.length === 0 && delta.updated.length === 0;

const validateArguments = (fields: ArgumentFields, args: unknown) =>
  Schema.decodeUnknownEffect(Schema.Struct(fields))(args);

export class Engine {
  readonly #runtime: RuntimeSchema;
  readonly #api: Api;
  readonly #committer: Semaphore.Semaphore;
  readonly #conflictValidator: ConflictValidator;
  readonly #journalTail: Queue.Queue<ChangeSet>;
  readonly #subscriptions = new Map<number, LiveSubscription>();
  #nextSubscriptionId = 1;

  constructor(
    runtime: RuntimeSchema,
    api: Api,
    committer: Semaphore.Semaphore,
    journalTail: Queue.Queue<ChangeSet>,
    conflictValidator: ConflictValidator,
  ) {
    this.#runtime = runtime;
    this.#api = api;
    this.#committer = committer;
    this.#journalTail = journalTail;
    this.#conflictValidator = conflictValidator;
  }

  query<Fields extends ArgumentFields, Result, Error>(
    definition: QueryDefinition<Fields, Result, Error>,
    args: Arguments<Fields>,
  ) {
    const self = this;
    return Effect.gen(function* () {
      const validated = (yield* validateArguments(definition.args, args)) as Arguments<Fields>;
      const now = yield* Clock.currentTimeMillis;
      const execution = yield* self.#executeQuery(definition, validated, now);
      return execution.result;
    });
  }

  mutation<Fields extends ArgumentFields, Result, Error>(
    definition: MutationDefinition<Fields, Result, Error>,
    args: Arguments<Fields>,
  ) {
    const self = this;
    const program = Effect.gen(function* () {
      const validated = (yield* validateArguments(definition.args, args)) as Arguments<Fields>;
      const sql = self.#runtime.sql;
      const committed = yield* sql.withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<JournalHeadRow>`
            SELECT tx_id, tx_time FROM journal ORDER BY tx_id DESC LIMIT 1 FOR UPDATE
          `;
          const previousTxId = asBigInt(rows[0]?.txId);
          const previousTxTime = asBigInt(rows[0]?.txTime);
          const wallClock = BigInt(yield* Clock.currentTimeMillis);
          const txId = previousTxId + 1n;
          const txTime = wallClock > previousTxTime ? wallClock : previousTxTime + 1n;
          const mutationState: MutationState = { txId, staged: new Map(), nextId: 1n };
          const reads: MutableReadSet = { ranges: [], points: [] };
          const context: MutationCtx = {
            db: makeDb(self.#runtime, reads, mutationState) as Db,
            identity: { dependency: "none" },
            now: Number(txTime),
          };
          const result = yield* definition.handler(context, validated);
          const readSet: ReadSet = {
            ranges: reads.ranges,
            points: reads.points,
            identity: "none",
          };
          if (self.#conflictValidator.hasConflict(readSet)) {
            return yield* new ConflictDetected({
              message: "The mutation read set conflicts with a committed change",
            });
          }
          const changeSet = yield* buildChangeSet(txId, mutationState.staged.values());
          yield* applyChangeSet(sql, changeSet);
          const mutationName = self.#api.names.get(definition) ?? "<anonymous>";
          yield* sql`
            INSERT INTO journal
              (tx_id, tx_time, mutation_name, mutation_version, actor_id, request_id, change_set)
            VALUES (
              ${txId},
              ${txTime},
              ${Buffer.from(mutationName)},
              ${definition.version},
              NULL,
              NULL,
              ${Buffer.from(encodeChangeSet(changeSet))}
            )
          `;
          return { result, changeSet };
        }),
      );
      yield* Queue.offer(self.#journalTail, committed.changeSet);
      return committed.result;
    });
    return self.#committer.withPermit(program);
  }

  subscribe<Fields extends ArgumentFields, Result, Error>(
    definition: QueryDefinition<Fields, Result, Error>,
    args: Arguments<Fields>,
  ): Effect.Effect<Subscription<Result>, Error | SqlError | Schema.SchemaError, Scope.Scope> {
    const self = this;
    return Effect.gen(function* () {
      const validated = (yield* validateArguments(definition.args, args)) as Arguments<Fields>;
      const now = yield* Clock.currentTimeMillis;
      const execution = yield* self.#executeQuery(definition, validated, now);
      if (!Array.isArray(execution.result)) {
        return yield* Effect.die(
          new Error("MVP subscriptions require a query whose result is an array of documents"),
        );
      }
      const queue = yield* Queue.unbounded<ResultDelta<StoredDocument>>();
      const id = self.#nextSubscriptionId++;
      self.#subscriptions.set(id, {
        id,
        execute: (executionTime) =>
          self.#executeQuery(definition, validated, executionTime).pipe(Effect.orDie),
        queue,
        result: execution.result as VersionedResult,
        readSet: execution.readSet,
      });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          self.#subscriptions.delete(id);
        }).pipe(Effect.andThen(Queue.shutdown(queue))),
      );
      return {
        initial: execution.result,
        changes: Stream.fromQueue(queue),
      };
    });
  }

  tail(fromExclusive: bigint): Effect.Effect<ReadonlyArray<ChangeSet>, SqlError> {
    const sql = this.#runtime.sql;
    return Effect.gen(function* () {
      const rows = yield* sql<JournalRow>`
        SELECT change_set FROM journal
        WHERE tx_id > ${fromExclusive}
        ORDER BY tx_id
      `;
      return rows.map((row) => decodeChangeSet(row.changeSet));
    });
  }

  get consumeJournalTail(): Effect.Effect<never> {
    const self = this;
    return Effect.forever(
      Effect.gen(function* () {
        const changeSet = yield* Queue.take(self.#journalTail);
        for (const subscription of self.#subscriptions.values()) {
          if (!matches(subscription.readSet, changeSet)) continue;
          const now = yield* Clock.currentTimeMillis;
          const execution = yield* subscription.execute(now);
          if (!Array.isArray(execution.result)) continue;
          const next = execution.result as VersionedResult;
          const delta = diffResults(changeSet.txId, subscription.result, next);
          subscription.result = next;
          subscription.readSet = execution.readSet;
          if (!isEmptyDelta(delta)) yield* Queue.offer(subscription.queue, delta);
        }
      }),
    );
  }

  #executeQuery<Fields extends ArgumentFields, Result, Error>(
    definition: QueryDefinition<Fields, Result, Error>,
    args: Arguments<Fields>,
    now: number,
  ): Effect.Effect<{ readonly result: Result; readonly readSet: ReadSet }, Error | SqlError> {
    const runtime = this.#runtime;
    return Effect.gen(function* () {
      const reads: MutableReadSet = { ranges: [], points: [] };
      const context: QueryCtx = {
        db: makeDb(runtime, reads) as DbRead,
        identity: { dependency: "none" },
        now,
      };
      const result = yield* definition.handler(context, args);
      return {
        result,
        readSet: {
          ranges: reads.ranges,
          points: reads.points,
          identity: "none",
        },
      };
    });
  }
}

export type MakeEngineOptions = {
  readonly conflictValidator?: ConflictValidator;
};

export const makeEngine = Effect.fnUntraced(function* (
  schema: EngineSchema,
  api: Api,
  options?: MakeEngineOptions,
) {
  const runtime = yield* bootstrapCatalog(schema);
  const committer = yield* Semaphore.make(1);
  const journalTail = yield* Queue.unbounded<ChangeSet>();
  const engine = new Engine(
    runtime,
    api,
    committer,
    journalTail,
    options?.conflictValidator ?? noConflictValidator,
  );
  yield* engine.consumeJournalTail.pipe(Effect.forkScoped({ startImmediately: true }));
  return engine;
});
