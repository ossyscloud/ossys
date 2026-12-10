// Compiles one C file with ossys-cc and runs it inside OSSys, for finding the smallest
// reproduction of a failure:  node packages/personalities/conformance/probe.ts file.c [args...]
// (in the build environment; the file's output and exit status are printed).
import { execFileSync } from "node:child_process";
import { boot, root, runProgram } from "./harness.ts";

const [src, ...rest] = process.argv.slice(2);
if (!src) throw new Error("usage: probe.ts file.c [args...]");
const out = `/tmp/probe-${process.pid}.wasm`;
execFileSync(new URL("toolchains/musl/ossys-cc", root).pathname, ["-O1", "-w", "-o", out, src, "-lm"], { stdio: "inherit" });
const s = await boot();
const { result } = await runProgram(s, new URL(`file://${out}`), "probe", Number(process.env.PROBE_TIMEOUT ?? 60) * 1000, rest.join(" "));
console.log(result.output.trimEnd());
console.log(`[${result.status}${result.exit !== null ? ` exit ${result.exit}` : ""}, ${result.ms} ms]`);
process.exit(0);
