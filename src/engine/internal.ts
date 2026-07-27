/**
 * Internal invariant helpers, shared by the engine modules.
 */

/**
 * Asserts a value is present, with a runtime check instead of a non-null
 * assertion. For indexed access and map lookups whose success is a structural
 * invariant of the caller.
 */
export function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`invariant violated: missing ${label}`);
  }
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A checked conversion for values that must be plain objects (document bodies). */
export function asRecord(value: unknown, label = "value"): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`invariant violated: ${label} is not an object`);
  }
  return value;
}
