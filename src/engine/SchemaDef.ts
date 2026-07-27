/**
 * Schema definition surface, PLAN.md §3.3: collections, fields, indexes, and
 * the implicit primary index on `[id]`.
 */
import { Buffer } from "node:buffer";

import { Schema } from "effect";

declare const IdBrand: unique symbol;

/** A document id: 16 bytes, surfaced in application code as 32 lowercase hex characters. */
export type Id<K extends string = string> = string & { readonly [IdBrand]: K };

export type IdSchema<K extends string> = Schema.Codec<Id<K>, string>;

const idSchemaCollections = new WeakMap<object, string>();

/** Field schema for a reference to a document of `collectionName`. */
export function Id<K extends string>(collectionName: K): IdSchema<K> {
  const schema = Schema.String.annotate({ identifier: `Id<${collectionName}>` });
  idSchemaCollections.set(schema, collectionName);
  // The brand exists only at the type level; `Schema.String` is the runtime.
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
  return schema as unknown as IdSchema<K>;
}

export function isIdSchema(field: unknown): boolean {
  return typeof field === "object" && field !== null && idSchemaCollections.has(field);
}

export function idToBytes(id: string): Buffer {
  const bytes = Buffer.from(id, "hex");
  if (bytes.length !== 16 || !/^[0-9a-f]{32}$/.test(id)) {
    throw new Error(`malformed document id "${id}"`);
  }
  return bytes;
}

export function bytesToId<K extends string>(bytes: Uint8Array): Id<K> {
  // Branding a runtime string; the brand exists only at the type level.
  // oxlint-disable-next-line typescript/consistent-type-assertions, typescript/no-unsafe-type-assertion
  return Buffer.from(bytes).toString("hex") as Id<K>;
}

type IndexColumns<Fields> = ReadonlyArray<(keyof Fields & string) | "id">;

type IndexMap = { readonly [name: string]: ReadonlyArray<string> };

type NoIndexes = Record<never, ReadonlyArray<string>>;

export interface CollectionDef<
  out Fields extends Schema.Struct.Fields = Schema.Struct.Fields,
  out Indexes extends IndexMap = NoIndexes,
> {
  readonly fields: Fields;
  readonly indexes: Indexes;
  readonly index: <const N extends string, const C extends IndexColumns<Fields>>(
    name: N,
    columns: C,
  ) => CollectionDef<Fields, Indexes & { readonly [P in N]: C }>;
}

function makeCollectionDef<Fields extends Schema.Struct.Fields, Indexes extends IndexMap>(
  fields: Fields,
  indexes: Indexes,
): CollectionDef<Fields, Indexes> {
  return {
    fields,
    indexes,
    index(name, columns) {
      if (name in indexes) {
        throw new Error(`index "${name}" is declared twice`);
      }
      for (const column of columns) {
        if (column !== "id" && !(column in fields)) {
          throw new Error(`index "${name}" names unknown field "${column}"`);
        }
      }
      return makeCollectionDef(fields, { ...indexes, [name]: columns });
    },
  };
}

export function collection<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
): CollectionDef<Fields> {
  if ("id" in fields) {
    throw new Error(`"id" is reserved for the document id and cannot be a declared field`);
  }
  return makeCollectionDef(fields, {});
}

export type CollectionsMap = {
  readonly [name: string]: CollectionDef<Schema.Struct.Fields, IndexMap>;
};

export interface SchemaDef<out C extends CollectionsMap = CollectionsMap> {
  readonly collections: C;
}

/** The implicit primary index every collection carries. */
export const PRIMARY_INDEX = "by_id";

export function defineSchema<const C extends CollectionsMap>(collections: C): SchemaDef<C> {
  for (const [name, def] of Object.entries(collections)) {
    if (PRIMARY_INDEX in def.indexes) {
      throw new Error(
        `collection "${name}" declares "${PRIMARY_INDEX}", which is the implicit primary index`,
      );
    }
  }
  return { collections };
}

export type CollectionName<S extends SchemaDef> = keyof S["collections"] & string;

export type FieldsOf<
  S extends SchemaDef,
  K extends CollectionName<S>,
> = S["collections"][K]["fields"];

/** A stored document: the declared fields plus the document id. */
export type DocOf<S extends SchemaDef, K extends CollectionName<S>> = Schema.Struct.Type<
  FieldsOf<S, K>
> & { readonly id: Id<K> };

/** A document as handed to `insert` or `replace`: the fields without the id. */
export type NewDocOf<S extends SchemaDef, K extends CollectionName<S>> = Schema.Struct.Type<
  FieldsOf<S, K>
>;

export type IndexesOf<
  S extends SchemaDef,
  K extends CollectionName<S>,
> = S["collections"][K]["indexes"] & { readonly [PRIMARY_INDEX]: readonly ["id"] };

export type IndexName<S extends SchemaDef, K extends CollectionName<S>> = keyof IndexesOf<S, K> &
  string;
