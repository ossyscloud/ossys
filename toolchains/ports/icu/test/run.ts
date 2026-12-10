// Runs icutest.cc, the test of the ICU port, inside OSSys on the whole stack in Node. It is built
// by the recipe (toolchains/ports/icu/build.sh) into .cache/programs/icu. In the build environment:
//
//   node toolchains/ports/icu/test/run.ts
//
// The program checks itself (case mapping, NFC, no collation, word breaks, bidi, a thread) and ends "PASS".
import { statSync } from "node:fs";
import { bootStack } from "../../../../packages/personalities/test/stack.ts";
import { runProgram } from "../../../../packages/personalities/conformance/harness.ts";

const wasm = new URL("../../../../.cache/programs/icu/icutest.wasm", import.meta.url);
const s = await bootStack({}, {}, { mounts: "/=memfs /dev=devfs /proc=procfs" });
for (const dir of ["bin", "tmp"]) await s.root.createDirAtAsync(dir, 0o755);
const { result } = await runProgram(s, wasm, "icutest", 120_000);
const out = result.output.replaceAll("\r\n", "\n").trimEnd();
const ok = result.exit === 0 && out.endsWith("PASS");
console.log(`${ok ? "pass" : "FAIL"} icutest: ${statSync(wasm).size} bytes, ${result.ms} ms${ok ? "" : ` (${result.status}, exit ${result.exit})`}`);
console.log(out.split("\n").map((l) => `  | ${l}`).join("\n"));
process.exit(ok ? 0 : 1);
