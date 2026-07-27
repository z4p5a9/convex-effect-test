/**
 * Row decoding helpers shared by the storage layer.
 *
 * The engine always talks to the database through `sql.withoutTransforms()`, so
 * result keys are the raw column names and the engine does not depend on how
 * the client layer was configured.
 *
 * Two driver behaviours are pinned here rather than assumed at each call site,
 * both verified by the conformance suite:
 *
 * - `BIGINT UNSIGNED` arrives as a `number` inside the safe integer range and
 *   as a `string` beyond it, because mysql2 runs with `supportBigNumbers`.
 * - `BINARY` and `VARBINARY` arrive as `Buffer`, which is a `Uint8Array`.
 */
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql";

/** A `BIGINT UNSIGNED` as the driver returns it. */
export const DbBigInt = Schema.Union([Schema.Number, Schema.String, Schema.BigInt]);

/** A `BINARY` or `VARBINARY` column. */
export const DbBytes = Schema.declare(
  (input: unknown): input is Uint8Array => input instanceof Uint8Array,
);

export const toBigInt = (value: number | string | bigint): bigint => BigInt(value);

export const toText = (value: Uint8Array): string => new TextDecoder().decode(value);

/**
 * Decodes rows, treating a mismatch as a defect.
 *
 * Reads trust storage: a shape the engine itself wrote and cannot parse is a
 * bug in the engine, not a recoverable error.
 */
export const decodeRows = <S extends Schema.Codec<unknown, unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.Array(schema));
  return (rows: unknown): Effect.Effect<ReadonlyArray<S["Type"]>> => Effect.orDie(decode(rows));
};

/** The engine's view of the client: no name transforms, raw column names. */
export const raw = (sql: SqlClient.SqlClient): SqlClient.SqlClient => sql.withoutTransforms();

const jsonString = Schema.UnknownFromJsonString;

/** Serializes a JSON value for a `JSON` or `LONGBLOB` column. */
export const toJsonString = Schema.encodeSync(jsonString);

/** Parses a JSON string that the engine itself wrote. */
export const fromJsonString = Schema.decodeUnknownSync(jsonString);
