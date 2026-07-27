import { type Brand, Schema } from "effect";

import { EncodedId } from "./KeyEncoding.ts";

export type Id<_Collection extends string = string> = string & Brand.Brand<"DocumentId">;

const idSchemas = new WeakMap<object, string>();

export const Id = (collectionName: string) => {
  const schema = Schema.String.pipe(
    Schema.check(
      Schema.isPattern(
        /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
      ),
    ),
    Schema.brand("DocumentId"),
  );
  idSchemas.set(schema, collectionName);
  return schema;
};

export const idSchemaCollection = (schema: Schema.Top): string | undefined =>
  idSchemas.get(schema as object);

export const idToBytes = (id: string): Uint8Array => {
  const hex = id.replaceAll("-", "");
  if (!/^[0-9a-f]{32}$/i.test(hex)) {
    throw new Error(`Invalid document id "${id}"`);
  }
  return Uint8Array.from(Buffer.from(hex, "hex"));
};

export const idFromBytes = <Collection extends string = string>(
  bytes: Uint8Array,
): Id<Collection> => {
  if (bytes.length !== 16) throw new Error(`Invalid document id byte length ${bytes.length}`);
  return Buffer.from(bytes).toString("hex") as Id<Collection>;
};

export const encodedId = (id: string): EncodedId => new EncodedId(idToBytes(id));

export type FieldSchemas = Readonly<
  Record<string, Schema.Top & { readonly DecodingServices: never }>
>;
export type FieldsType<Fields extends FieldSchemas> = Schema.Struct.Type<Fields>;

export type IndexDefinition<Column extends string = string> = {
  readonly name: string;
  readonly columns: ReadonlyArray<Column>;
};

export class CollectionDefinition<
  Fields extends FieldSchemas = FieldSchemas,
  Indexes extends ReadonlyArray<IndexDefinition<Extract<keyof Fields, string>>> = ReadonlyArray<
    IndexDefinition<Extract<keyof Fields, string>>
  >,
> {
  readonly fields: Fields;
  readonly indexes: Indexes;

  constructor(fields: Fields, indexes: Indexes) {
    this.fields = fields;
    this.indexes = indexes;
  }

  index<const Columns extends ReadonlyArray<Extract<keyof Fields, string>>>(
    name: string,
    columns: Columns,
  ): CollectionDefinition<Fields, readonly [...Indexes, IndexDefinition<Columns[number]>]> {
    if (name === "_primary") throw new Error('The index name "_primary" is reserved');
    if (columns.length === 0) throw new Error(`Index "${name}" must have at least one column`);
    if (this.indexes.some((index) => index.name === name)) {
      throw new Error(`Duplicate index "${name}"`);
    }
    return new CollectionDefinition(this.fields, [...this.indexes, { name, columns }] as readonly [
      ...Indexes,
      IndexDefinition<Columns[number]>,
    ]);
  }
}

export const collection = <const Fields extends FieldSchemas>(
  fields: Fields,
): CollectionDefinition<Fields, readonly []> => new CollectionDefinition(fields, []);

export type CollectionMap = Readonly<Record<string, CollectionDefinition>>;

export type CollectionDocument<Definition extends CollectionDefinition> =
  Definition extends CollectionDefinition<infer Fields, infer _Indexes>
    ? FieldsType<Fields>
    : never;

export class EngineSchema<const Collections extends CollectionMap = CollectionMap> {
  readonly collections: Collections;

  constructor(collections: Collections) {
    this.collections = collections;
  }
}

export const defineSchema = <const Collections extends CollectionMap>(
  collections: Collections,
): EngineSchema<Collections> => {
  for (const [collectionName, definition] of Object.entries(collections)) {
    if (collectionName.length === 0 || Buffer.byteLength(collectionName) > 128) {
      throw new Error(`Invalid collection name "${collectionName}"`);
    }
    for (const index of definition.indexes) {
      if (Buffer.byteLength(`${collectionName}.${index.name}`) > 128) {
        throw new Error(`Index name "${collectionName}.${index.name}" exceeds 128 bytes`);
      }
      for (const column of index.columns) {
        if (!(column in definition.fields)) {
          throw new Error(
            `Index "${collectionName}.${index.name}" refers to unknown field "${column}"`,
          );
        }
      }
    }
  }
  return new EngineSchema(collections);
};
