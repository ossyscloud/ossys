// Mechanism (packages/apps/Games/!Mechanism, built by toolchains/ports/mechanism): every puzzle's stored
// solution solves it, and no puzzle solves itself with nothing placed, checked by the program itself
// (`!RunImage --check <dir>`, no window) inside OSSys on the whole stack in Node, as the browser runs it.
// The simulation is Box2D's at a fixed step, so this is the same run a player gets from the same placements.
// In the build environment:
//
//   node toolchains/ports/mechanism/test/run.ts
import { readdirSync, readFileSync, statSync } from "node:fs";
import { bootStack } from "../../../../packages/personalities/test/stack.ts";
import { install, runProgram } from "../../../../packages/personalities/conformance/harness.ts";

const program = new URL("../../../../.cache/ports/out/apps/Games/!Mechanism/!RunImage", import.meta.url);
const puzzles = new URL("../../../../packages/apps/Games/!Mechanism/Puzzles/", import.meta.url);

const s = await bootStack({}, {}, { mounts: "/=memfs /dev=devfs /proc=procfs" });
for (const dir of ["bin", "etc", "tmp", "Puzzles"]) await s.root.createDirAtAsync(dir, 0o755);
const files = readdirSync(puzzles).filter((f) => f.endsWith(".json")).sort();
for (const f of files) await install(s, `Puzzles/${f}`, readFileSync(new URL(f, puzzles)), 0o644);

const { result } = await runProgram(s, program, "mechanism", 300_000, "--check /Puzzles");
const out = result.output.replaceAll("\r\n", "\n").trimEnd();
const solved = out.split("\n").filter((l) => l.startsWith("ok ")).length;
const ok = result.exit === 0 && out.endsWith("PASS") && solved === files.length && files.length >= 15;
console.log(`${ok ? "pass" : "FAIL"} mechanism: ${solved} of ${files.length} puzzles solved by their stored solutions; ${statSync(program).size} bytes, ${result.ms} ms (${result.status}, exit ${result.exit})`);
console.log(out.split("\n").map((l) => `  | ${l}`).join("\n"));
process.exit(ok ? 0 : 1);
