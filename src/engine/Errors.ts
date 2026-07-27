import { Data } from "effect";

/** A `get`, `patch`, `replace`, or `delete` addressed a document that does not exist. */
export class DocumentNotFound extends Data.TaggedError("DocumentNotFound")<{
  readonly collection: string;
  readonly id: string;
}> {}

/** A write was rejected: schema validation failed, a key was unencodable, or a key exceeded 1024 bytes. */
export class ConstraintViolation extends Data.TaggedError("ConstraintViolation")<{
  readonly reason: string;
}> {}

/**
 * Startup refusal: the catalog holds an entry whose definition differs from
 * the code's schema. This is the seed of the schema-evolution work — the
 * engine refuses to run rather than silently reinterpret stored data.
 */
export class CatalogMismatch extends Data.TaggedError("CatalogMismatch")<{
  readonly kind: "collection" | "index";
  readonly name: string;
  readonly stored: string;
  readonly declared: string;
}> {
  override get message(): string {
    return (
      `catalog ${this.kind} "${this.name}" is defined differently in the database: ` +
      `stored ${this.stored}, declared ${this.declared}`
    );
  }
}

/** The environment fails a startup check (for example the index key size limit). */
export class EngineStartupError extends Data.TaggedError("EngineStartupError")<{
  readonly reason: string;
}> {}
