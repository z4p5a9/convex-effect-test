/**
 * The one place the engine tells the compiler something it cannot check.
 *
 * The engine builds objects whose shape is decided by a runtime schema — the
 * per-collection handles on `ctx.db`, the named function registry, documents
 * materialized from stored JSON — and then hands them back with the static type
 * the schema implies. There is no way to express that construction to the type
 * checker, so it is concentrated here rather than spread across call sites.
 */

// oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/consistent-type-assertions, typescript/no-unnecessary-type-parameters
export const coerce = <To>(value: unknown): To => value as To;
