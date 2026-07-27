/**
 * Catalog bootstrap (§3.2).
 *
 * The catalog maps names to the stable numeric ids used in every other table.
 * Ids are assigned at startup: read the catalog, and for every collection and
 * index in the code's schema that is absent, insert it with the next free id.
 * If an entry exists with a different definition, startup fails with an error
 * naming it. That refusal is the seed of the schema-evolution work.
 *
 * `state` is always `available` in the MVP. It exists because a later index
 * rebuild needs to mark an index unavailable to queries.
 */
import { Data, Effect, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql";

import type { CollectionSpec, DocumentFields } from "#src/engine/Definition";
import { idColumn, idCollectionOf, primaryIndexName } from "#src/engine/Definition";
import type { KeyKind } from "#src/engine/Key";
import { DbBytes, decodeRows, toJsonString, toText } from "#src/engine/Sql";
import { coerce } from "#src/engine/Unsafe";

export class CatalogMismatch extends Data.TaggedError("CatalogMismatch")<{
  readonly kind: "collection" | "index";
  readonly name: string;
  readonly stored: string;
  readonly expected: string;
  readonly message: string;
}> {}

export class StorageIncompatible extends Data.TaggedError("StorageIncompatible")<{
  readonly message: string;
}> {}

export class SchemaInvalid extends Data.TaggedError("SchemaInvalid")<{
  readonly message: string;
}> {}

export type ResolvedIndex = {
  readonly indexId: number;
  readonly collectionId: number;
  readonly collection: string;
  /** The name as written in the schema, e.g. `by_customer_status`. */
  readonly name: string;
  /** The catalog name, qualified by collection so it is unique. */
  readonly qualifiedName: string;
  readonly columns: ReadonlyArray<string>;
  readonly kinds: ReadonlyArray<KeyKind>;
  readonly unique: boolean;
};

export type ResolvedCollection = {
  readonly collectionId: number;
  readonly name: string;
  readonly fields: DocumentFields;
  /**
   * Validates a document body on write. Reads never go through it: reads trust
   * storage.
   */
  readonly validate: (body: unknown) => Effect.Effect<Record<string, unknown>, string>;
  readonly indexes: ReadonlyArray<ResolvedIndex>;
  readonly indexesByName: ReadonlyMap<string, ResolvedIndex>;
};

export type Catalog = {
  readonly collections: ReadonlyArray<ResolvedCollection>;
  readonly byName: ReadonlyMap<string, ResolvedCollection>;
  readonly indexById: ReadonlyMap<number, ResolvedIndex>;
};

const readEntries = decodeRows(
  Schema.Struct({
    kind: Schema.Literals(["collection", "index", "aggregate"]),
    entity_id: Schema.Number,
    name: DbBytes,
    definition: Schema.Unknown,
  }),
);

const readRowFormats = decodeRows(
  Schema.Struct({ table_name: Schema.String, row_format: Schema.NullOr(Schema.String) }),
);

/** Stable regardless of how MySQL reorders the keys of a stored JSON object. */
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;

  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value)
      .map(([key, nested]): readonly [string, string] => [key, canonical(nested)])
      .toSorted((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));

    return `{${entries.map(([key, nested]) => `${toJsonString(key)}:${nested}`).join(",")}}`;
  }

  return toJsonString(value);
};

const keyKindOf = (spec: CollectionSpec, column: string): KeyKind => {
  if (column === idColumn) return "id";
  const field = spec.fields[column];
  if (field === undefined) return "auto";
  return idCollectionOf(field) === undefined ? "auto" : "id";
};

const collectionDefinition = (spec: CollectionSpec) => ({
  fields: Object.keys(spec.fields).toSorted(),
});

const indexDefinition = (index: {
  readonly columns: ReadonlyArray<string>;
  readonly unique: boolean;
}) => ({
  columns: index.columns,
  unique: index.unique,
});

/**
 * Checks the properties the storage design assumes and would otherwise
 * discover on the first long key in production.
 */
const verifyStorage = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const required = ["catalog", "documents", "index_entries", "journal"];

  const rows = yield* readRowFormats(
    yield* Effect.orDie(sql`
      SELECT TABLE_NAME AS table_name, ROW_FORMAT AS row_format
      FROM information_schema.tables
      WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'
    `),
  );

  const present = new Map(rows.map((row) => [row.table_name, row.row_format]));
  const missing = required.filter((table) => !present.has(table));

  if (missing.length > 0) {
    return yield* new StorageIncompatible({
      message: `the engine tables are missing: ${missing.join(", ")}. Run the migrations.`,
    });
  }

  // The index_entries primary key is 1044 bytes. DYNAMIC and COMPRESSED allow
  // 3072; COMPACT and REDUNDANT cap at 767, so a long key would fail on the
  // first write rather than at startup.
  const rowFormat = present.get("index_entries");
  if (rowFormat !== "Dynamic" && rowFormat !== "Compressed") {
    return yield* new StorageIncompatible({
      message:
        `index_entries has row format ${rowFormat ?? "unknown"}, whose index key limit is 767 ` +
        `bytes. The primary key needs 1044. Recreate it with ROW_FORMAT = DYNAMIC.`,
    });
  }

  return undefined;
});

/**
 * Assigns stable ids to every collection and index, refusing to start if a
 * stored definition disagrees with the code.
 */
export const bootstrap = Effect.fnUntraced(function* (options: {
  readonly sql: SqlClient.SqlClient;
  readonly specs: ReadonlyArray<CollectionSpec>;
  readonly createdTx: bigint;
}) {
  const { createdTx, specs, sql } = options;

  yield* verifyStorage(sql);

  for (const spec of specs) {
    for (const index of spec.indexes) {
      for (const column of index.columns) {
        if (column !== idColumn && spec.fields[column] === undefined) {
          return yield* new SchemaInvalid({
            message:
              `index ${spec.name}.${index.name} is declared on ${column}, ` +
              `which ${spec.name} does not have`,
          });
        }
      }
    }
  }

  const stored = yield* readEntries(
    yield* sql`SELECT kind, entity_id, name, definition FROM catalog`,
  );

  const byKey = new Map(
    stored.map((entry) => [`${entry.kind}:${toText(entry.name)}`, entry] as const),
  );
  const nextId = new Map<string, number>();
  for (const entry of stored) {
    nextId.set(entry.kind, Math.max(nextId.get(entry.kind) ?? 0, entry.entity_id));
  }

  const claim = Effect.fnUntraced(function* (
    kind: "collection" | "index",
    name: string,
    definition: unknown,
    parentId: number | null,
  ) {
    const expected = canonical(definition);
    const existing = byKey.get(`${kind}:${name}`);

    if (existing !== undefined) {
      const found = canonical(existing.definition);
      if (found !== expected) {
        return yield* new CatalogMismatch({
          kind,
          name,
          stored: found,
          expected,
          message:
            `${kind} ${name} is stored as ${found} but the code declares ${expected}. ` +
            `Schema evolution is not implemented; the engine refuses to start.`,
        });
      }
      return existing.entity_id;
    }

    const entityId = (nextId.get(kind) ?? 0) + 1;
    nextId.set(kind, entityId);

    yield* sql`
      INSERT INTO catalog (kind, entity_id, name, parent_id, definition, state, created_tx)
      VALUES (
        ${kind}, ${entityId}, ${name}, ${parentId},
        ${toJsonString(definition)}, 'available', ${createdTx}
      )
    `.pipe(Effect.orDie);

    return entityId;
  });

  const collections: Array<ResolvedCollection> = [];

  for (const spec of specs) {
    const collectionId = yield* claim("collection", spec.name, collectionDefinition(spec), null);

    const indexes: Array<ResolvedIndex> = [];
    for (const index of spec.indexes) {
      const qualifiedName = `${spec.name}.${index.name}`;
      const indexId = yield* claim("index", qualifiedName, indexDefinition(index), collectionId);

      indexes.push({
        indexId,
        collectionId,
        collection: spec.name,
        name: index.name,
        qualifiedName,
        columns: index.columns,
        kinds: index.columns.map((column) => keyKindOf(spec, column)),
        unique: index.unique,
      });
    }

    const decodeDocument = Schema.decodeUnknownEffect(Schema.Struct(spec.fields));

    collections.push({
      collectionId,
      name: spec.name,
      fields: spec.fields,
      validate: (body) =>
        Effect.mapError(
          Effect.map(decodeDocument(body), (decoded) => coerce<Record<string, unknown>>(decoded)),
          (error) => error.message,
        ),
      indexes,
      indexesByName: new Map(indexes.map((index) => [index.name, index])),
    });
  }

  const catalog: Catalog = {
    collections,
    byName: new Map(collections.map((collection) => [collection.name, collection])),
    indexById: new Map(
      collections.flatMap((collection) =>
        collection.indexes.map((index) => [index.indexId, index] as const),
      ),
    ),
  };

  return catalog;
});

/** The implicit index every collection carries, by which `get` is a lookup. */
export const primaryIndexOf = (collection: ResolvedCollection): ResolvedIndex => {
  const index = collection.indexesByName.get(primaryIndexName);
  if (index === undefined) {
    throw new Error(`collection ${collection.name} has no ${primaryIndexName} index`);
  }
  return index;
};
