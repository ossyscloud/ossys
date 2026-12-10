// Runs the C++ tests beside this file inside OSSys on the whole stack in Node, comparing what each
// prints with its .out file. They are built by the recipe (toolchains/ports/libcxx/build.sh, part
// of `pnpm ports`) into .cache/programs/cxx. In the build environment:
//
//   node toolchains/ports/libcxx/test/run.ts
//
// `pnpm check` runs the same programs in packages/personalities/test/ports.test.ts.
import { readFileSync, statSync } from "node:fs";
import { boot, runProgram } from "../../../../packages/personalities/conformance/harness.ts";

const here = new URL(".", import.meta.url);
const built = new URL("../../../../.cache/programs/cxx/", here);
const s = await boot();
let failed = 0;
for (const name of ["hello", "stl", "except", "threads", "threads-eh", "sjlj", "sjlj-threads"]) {
  const wasm = new URL(`${name}.wasm`, built);
  const { result } = await runProgram(s, wasm, name, 60000, "");
  const got = result.output.replaceAll("\r\n", "\n").trimEnd();
  const want = readFileSync(new URL(`${name}.out`, here), "utf8").trimEnd();
  const ok = got === want && result.exit === 0;
  if (!ok) failed++;
  console.log(`${ok ? "pass" : "FAIL"} ${name}: ${statSync(wasm).size} bytes, ${result.status}, exit ${result.exit}, ${result.ms} ms`);
  if (!ok) console.log(`--- got\n${got}\n--- wanted\n${want}`);
}
process.exit(failed ? 1 : 0);
