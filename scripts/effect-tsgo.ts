/**
 * Keeps the local TypeScript binary patched with the Effect Language Service.
 *
 * `effect-tsgo patch` replaces the native `tsc` in `node_modules` with a build
 * that embeds the Effect Language Service, which is what makes `tsc --noEmit`
 * report Effect diagnostics alongside ordinary type errors. Every `pnpm install`
 * restores the unpatched binary, so this runs from `prepare`.
 *
 *   node scripts/effect-tsgo.ts           patch if not already patched
 *   node scripts/effect-tsgo.ts --check   report an unpatched binary, fix nothing
 *   node scripts/effect-tsgo.ts --force   patch unconditionally
 *
 * Patching renames the original binary aside rather than writing over it, so
 * pnpm's content-addressed store is left intact.
 *
 * `effect-tsgo patch` refuses to run when `typescript` and `@effect/tsgo` are
 * built against different TypeScript commits, so this only has to answer the
 * simpler question of whether a patched binary is in place at all.
 */
import { execFileSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

const patchedVersionMarker = "+effect-tsgo.";

const tscEntry = fileURLToPath(new URL("../node_modules/typescript/bin/tsc", import.meta.url));
const effectTsgoEntry = fileURLToPath(
  new URL("../node_modules/@effect/tsgo/dist/effect-tsgo.js", import.meta.url),
);

const check = process.argv.includes("--check");
const force = process.argv.includes("--force");

const installedVersion = (): string | undefined => {
  try {
    return execFileSync(process.execPath, [tscEntry, "--version"], {
      encoding: "utf8",
    }).trim();
  } catch {
    return undefined;
  }
};

const current = installedVersion();

if (current === undefined) {
  console.error(
    `Could not run ${tscEntry}. Install dependencies before patching the Effect Language Service.`,
  );
  process.exit(1);
}

if (current.includes(patchedVersionMarker) && !force) {
  if (!check) {
    console.log(`Effect Language Service already patched (${current}).`);
  }
  process.exit(0);
}

if (check) {
  console.error(
    `TypeScript reports "${current}", which is not patched with the Effect Language Service. Run \`pnpm setup:effect\`.`,
  );
  process.exit(1);
}

execFileSync(process.execPath, [effectTsgoEntry, "patch"], { stdio: "inherit" });

const patched = installedVersion();

if (patched === undefined || !patched.includes(patchedVersionMarker)) {
  console.error(`Patching left TypeScript reporting "${patched ?? "nothing"}".`);
  process.exit(1);
}
