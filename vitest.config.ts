import process from "node:process";
import { fileURLToPath } from "node:url";

import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, root, "");

  // `globalSetup` runs in this process, before any worker is forked, and reads
  // its connection settings through Effect `Config` from `process.env`.
  Object.assign(process.env, env);

  return {
    envDir: root,
    test: {
      env,
      include: ["src/**/*.test.ts", "test/**/*.test.ts"],
      globalSetup: ["./test/globalSetup.ts"],
      pool: "forks",
      fileParallelism: true,
      maxWorkers: Number.parseInt(env["VITEST_MAX_WORKERS"] ?? "4", 10),
      sequence: {
        concurrent: false,
      },
      hookTimeout: 30_000,
      testTimeout: 10_000,
    },
  };
});
