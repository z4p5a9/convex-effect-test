import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";

import { Database } from "#src/database/Database";

const program = Effect.log("Database migrations applied.").pipe(
  Effect.provide(Database.layer.pipe(Layer.provide(NodeServices.layer))),
);

NodeRuntime.runMain(program);
