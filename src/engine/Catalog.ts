/**
 * Catalog bootstrap, PLAN.md §3.2: names map to stable numeric entity ids. At
 * startup, every collection and index in the code's schema that is absent from
 * the catalog is inserted with the next free id. An entry that exists with a
 * different definition fails startup — that refusal is the seed of the
 * schema-evolution work.
 */
import { Buffer } from "node:buffer";

import { Effect, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import type { SqlError } from "effect/unstable/sql/SqlError";

import { CatalogMismatch, ConstraintViolation } from "#src/engine/Errors";
import { asRecord, isRecord, must } from "#src/engine/internal";
import { isIdSchema, PRIMARY_INDEX, type SchemaDef } from "#src/engine/SchemaDef";

export type ColumnKind = "id" | "value";

export type IndexMeta = {
  readonly id: number;
  readonly name: string;
  readonly qualifiedName: string;
  readonly collectionName: string;
  readonly columns: ReadonlyArray<string>;
  readonly columnKinds: ReadonlyArray<ColumnKind>;
};

export type CollectionMeta = {
  readonly id: number;
  readonly name: string;
  readonly fieldNames: ReadonlyArray<string>;
  readonly idFields: ReadonlySet<string>;
  readonly indexes: ReadonlyArray<IndexMeta>;
  readonly indexesByName: ReadonlyMap<string, IndexMeta>;
  readonly validate: (
    input: unknown,
  ) => Effect.Effect<Record<string, unknown>, ConstraintViolation>;
};

export type CatalogMeta = {
  readonly collections: ReadonlyMap<string, CollectionMeta>;
  readonly collectionsById: ReadonlyMap<number, CollectionMeta>;
  readonly indexesById: ReadonlyMap<number, IndexMeta>;
};

const CatalogRow = Schema.Struct({
  kind: Schema.Literals(["collection", "index", "aggregate"]),
  entityId: Schema.Number,
  name: Schema.Uint8Array,
  parentId: Schema.NullOr(Schema.Number),
  definition: Schema.Unknown,
});
const decodeCatalogRows = Schema.decodeUnknownEffect(Schema.Array(CatalogRow));

const decodeMaxTxRows = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ txId: Schema.Union([Schema.Number, Schema.String]) })),
);

/** Key-sorted JSON, so definition comparison is structural rather than textual. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isRecord(value)) {
    const entries = Object.entries(value)
      .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

type DeclaredEntity = {
  readonly kind: "collection" | "index";
  readonly name: string;
  readonly parentName: string | null;
  readonly definition: unknown;
};

function declaredEntities(schema: SchemaDef): Array<DeclaredEntity> {
  const entities: Array<DeclaredEntity> = [];

  for (const [collectionName, def] of Object.entries(schema.collections)) {
    const fieldNames = Object.keys(def.fields).toSorted();
    const idFields = fieldNames.filter((field) => isIdSchema(def.fields[field]));

    entities.push({
      kind: "collection",
      name: collectionName,
      parentName: null,
      definition: { fields: fieldNames, idFields },
    });

    const indexes: Array<[string, ReadonlyArray<string>]> = [
      [PRIMARY_INDEX, ["id"]],
      ...Object.entries(def.indexes),
    ];
    for (const [indexName, columns] of indexes) {
      entities.push({
        kind: "index",
        name: `${collectionName}.${indexName}`,
        parentName: collectionName,
        definition: { columns },
      });
    }
  }

  return entities;
}

/**
 * Reads the catalog, inserts what is missing, refuses what has changed, and
 * returns the runtime metadata the rest of the engine navigates by.
 */
export const bootstrapCatalog = Effect.fnUntraced(function* (schema: SchemaDef) {
  const sql = yield* SqlClient.SqlClient;

  const meta = yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* decodeCatalogRows(
        yield* sql`SELECT kind, entity_id, name, parent_id, definition FROM catalog`,
      );
      const [maxTxRow = { txId: 0 }] = yield* decodeMaxTxRows(
        yield* sql`SELECT COALESCE(MAX(tx_id), 0) AS tx_id FROM journal`,
      );
      const createdTx = BigInt(maxTxRow.txId);

      const existing = new Map(
        rows.map((row) => [`${row.kind}:${Buffer.from(row.name).toString("utf8")}`, row]),
      );
      const nextId: Record<"collection" | "index", number> = { collection: 1, index: 1 };
      for (const row of rows) {
        if (row.kind === "aggregate") continue;
        nextId[row.kind] = Math.max(nextId[row.kind], row.entityId + 1);
      }

      const assigned = new Map<string, number>();

      for (const entity of declaredEntities(schema)) {
        const parentId =
          entity.parentName === null
            ? null
            : must(assigned.get(`collection:${entity.parentName}`), "parent collection id");
        const declared = canonicalJson(entity.definition);
        const row = existing.get(`${entity.kind}:${entity.name}`);

        if (row !== undefined) {
          const stored = canonicalJson(row.definition);
          if (stored !== declared || (row.parentId ?? null) !== parentId) {
            return yield* new CatalogMismatch({
              kind: entity.kind,
              name: entity.name,
              stored: `${stored} (parent ${row.parentId ?? "none"})`,
              declared: `${declared} (parent ${parentId ?? "none"})`,
            });
          }
          assigned.set(`${entity.kind}:${entity.name}`, row.entityId);
          continue;
        }

        const entityId = nextId[entity.kind];
        nextId[entity.kind] += 1;
        yield* sql`
          INSERT INTO catalog
          ${sql.insert({
            kind: entity.kind,
            entityId,
            name: Buffer.from(entity.name, "utf8"),
            parentId,
            definition: declared,
            state: "available",
            createdTx,
          })}
        `;
        assigned.set(`${entity.kind}:${entity.name}`, entityId);
      }

      return buildMeta(schema, assigned);
    }),
  );

  return meta;
}) satisfies (
  schema: SchemaDef,
) => Effect.Effect<
  CatalogMeta,
  CatalogMismatch | SqlError | Schema.SchemaError,
  SqlClient.SqlClient
>;

function buildMeta(schema: SchemaDef, assigned: ReadonlyMap<string, number>): CatalogMeta {
  const collections = new Map<string, CollectionMeta>();
  const collectionsById = new Map<number, CollectionMeta>();
  const indexesById = new Map<number, IndexMeta>();

  for (const [collectionName, def] of Object.entries(schema.collections)) {
    const fieldNames = Object.keys(def.fields);
    const idFields = new Set(fieldNames.filter((field) => isIdSchema(def.fields[field])));

    const indexes: Array<IndexMeta> = [];
    const declared: Array<[string, ReadonlyArray<string>]> = [
      [PRIMARY_INDEX, ["id"]],
      ...Object.entries(def.indexes),
    ];
    for (const [indexName, columns] of declared) {
      const qualifiedName = `${collectionName}.${indexName}`;
      const index: IndexMeta = {
        id: must(assigned.get(`index:${qualifiedName}`), "index entity id"),
        name: indexName,
        qualifiedName,
        collectionName,
        columns,
        columnKinds: columns.map((column) =>
          column === "id" || idFields.has(column) ? "id" : "value",
        ),
      };
      indexes.push(index);
      indexesById.set(index.id, index);
    }

    const struct = Schema.Struct(def.fields);
    // Field schemas are plain scalars, so decoding requires no services; the
    // generic `Struct.Fields` type is what widens the requirements channel.
    // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
    const decodeDoc = Schema.decodeUnknownEffect(struct) as (
      input: unknown,
    ) => Effect.Effect<unknown, Schema.SchemaError>;
    const collectionMeta: CollectionMeta = {
      id: must(assigned.get(`collection:${collectionName}`), "collection entity id"),
      name: collectionName,
      fieldNames,
      idFields,
      indexes,
      indexesByName: new Map(indexes.map((index) => [index.name, index])),
      validate: (input) =>
        decodeDoc(input).pipe(
          Effect.map((decoded) => asRecord(decoded, "decoded document")),
          Effect.mapError(
            (error) =>
              new ConstraintViolation({
                reason: `document does not match the "${collectionName}" schema: ${error.message}`,
              }),
          ),
        ),
    };

    collections.set(collectionName, collectionMeta);
    collectionsById.set(collectionMeta.id, collectionMeta);
  }

  return { collections, collectionsById, indexesById };
}
