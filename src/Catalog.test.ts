import { Effect, Result, Schema } from "effect";
import { expect } from "vitest";

import { testDatabaseLayer } from "#test/database";

import { CatalogMismatch, collection, defineApi, defineSchema, makeEngine } from "./index.ts";

const api = defineApi({});

testDatabaseLayer("catalog", { mode: "committed" }, (it) => {
  it.effect("keeps stable ids and refuses a changed definition by name", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const original = defineSchema({
          things: collection({ name: Schema.String }).index("by_name", ["name"]),
        });
        const first = yield* makeEngine(original, api);
        const firstCatalog = yield* first.tail(0n);
        expect(firstCatalog).toEqual([]);

        const changed = defineSchema({
          things: collection({ name: Schema.String, count: Schema.Number }).index("by_name", [
            "name",
          ]),
        });
        const result = yield* Effect.result(makeEngine(changed, api));
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure).toBeInstanceOf(CatalogMismatch);
          if (result.failure instanceof CatalogMismatch) {
            expect(result.failure.entity).toBe("things");
          }
        }
      }),
    ),
  );
});
