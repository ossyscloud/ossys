import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { componentTests } from "./packages/image/src/components.ts";

// Kernel and module logic is unit-tested in Node (SharedArrayBuffer + Atomics work there).
// Anything touching the DOM, OPFS or workers belongs in tests/e2e (Playwright).
// The components' own tests (components/<name>/tests) are taken in beside the base's: all of them, or those
// OSSYS_COMPONENT_TESTS names (packages/image/src/components.ts, componentTests).
const repo = fileURLToPath(new URL(".", import.meta.url));
export default defineConfig({
  // (A test that fails is run once more, as the browser tests are: several wait on real time, and the whole suite
  // at once loads the machine. One that needed it is marked as retried in the output.)
  test: { retry: 1, include: ["packages/**/test/**/*.test.ts", ...componentTests(repo).map((c) => `${relative(repo, c.dir)}/**/*.test.ts`)] },
});
