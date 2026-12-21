// The POSIX conformance runner: runs every test that scripts/conformance/build.sh built (musl's
// libc-test, and our own sweep in scripts/conformance/sweep) inside OSSys, on the whole stack in
// Node, and compares the outcomes with the baseline in scripts/conformance/baseline.json.
//
//   pnpm conformance                 build, run, compare, print a table; exit 1 if anything differs
//   pnpm conformance -- --update     rewrite the baseline's statuses from this run (keeps notes)
//   pnpm conformance -- --only=functional/fcntl,sweep/   run the tests whose names start with these
//   pnpm conformance -- --jobs=6 --timeout=30            parallel stacks, seconds per test
//
// Machine-readable results go to .cache/libc-test/results.json. Not part of `pnpm check`: it is
// slow, and many tests are known to fail (the baseline says why).
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Stack } from "../test/stack.ts";
import { boot, install, root, runProgram, type Result, type Status } from "./harness.ts";

const outDir = new URL(".cache/libc-test/out/", root);
const baselineUrl = new URL("scripts/conformance/baseline.json", root);
const resultsUrl = new URL(".cache/libc-test/results.json", root);

const args = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => { const [k, v] = a.slice(2).split("="); return [k!, v ?? "1"]; }));
const jobs = Number(args.jobs ?? 4);
const timeoutMs = Number(args.timeout ?? 20) * 1000;
const only = args.only?.split(",");
/** Tests that are slow here, not stuck: wordexp starts a shell for each of its 300 cases, and the sweep's signal and wait checks sleep. Seconds. */
const SLOW: Record<string, number> = { "functional/wordexp": 240, "sweep/proc": 180, "regression/raise-race": 120 };

interface Baseline { [name: string]: { status: Status; class?: string; step?: string; note?: string } }

function listTests(): string[] {
  const names: string[] = [];
  for (const group of readdirSync(outDir, { withFileTypes: true }).filter((d) => d.isDirectory() && d.name !== "common")) {
    for (const f of readdirSync(new URL(`${group.name}/`, outDir)).filter((f) => f.endsWith(".wasm") || f.endsWith(".err"))) names.push(`${group.name}/${f.replace(/\.(wasm|err)$/, "")}`);
  }
  return [...new Set(names)].sort().filter((n) => !only || only.some((o) => n.startsWith(o)));
}

/** A test's result; a test that did not build has its compiler's complaint instead. */
async function runOne(s: Stack, name: string): Promise<{ result: Result; wedged: boolean }> {
  const [group, test] = name.split("/") as [string, string];
  const wasm = new URL(`${group}/${test}.wasm`, outDir);
  if (!existsSync(wasm)) return { result: { status: "nobuild", exit: null, ms: 0, output: readFileSync(new URL(`${group}/${test}.err`, outDir), "utf8").slice(0, 500) }, wedged: false };
  return runProgram(s, wasm, `t_${group}_${test}`.replace(/[^\w]/g, "_"), SLOW[name] ? SLOW[name] * 1000 : timeoutMs);
}

/**
 * The libraries the dlopen tests load (libc-test's *_dso.c, built as libraries): wherever a test looks
 * for its own: next to the program (t_pathrel), and under src/<group> from the working directory. (Not
 * along /lib: the sweep looks at what it holds. A test that names its library with no path, as
 * tls_get_new-dtv does, finds it in /usr/local/lib, which the loader searches after /lib.)
 */
async function installLibraries(s: Stack): Promise<void> {
  for (const dir of ["src", "src/functional", "src/regression", "usr", "usr/local", "usr/local/lib"]) await s.root.createDirAtAsync(dir, 0o755);
  for (const group of ["functional", "regression"]) {
    const dir = new URL(`${group}/`, outDir);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".so"))) {
      const bytes = readFileSync(new URL(f, dir));
      for (const at of [`bin/${f}`, `src/${group}/${f}`, `usr/local/lib/${f}`]) await install(s, at, bytes);
    }
  }
}

async function main() {
  const tests = listTests();
  const results: Record<string, Result> = {};
  const queue = [...tests];
  let done = 0;
  const worker = async () => {
    let s = await boot();
    await installLibraries(s);
    for (let name = queue.shift(); name; name = queue.shift()) {
      const { result, wedged } = await runOne(s, name);
      results[name] = result;
      process.stderr.write(`\r${++done}/${tests.length} ${name.padEnd(48)}`);
      if (wedged) { s = await boot(); await installLibraries(s); }
    }
  };
  await Promise.all(Array.from({ length: jobs }, worker));
  process.stderr.write("\n");
  // A sweep program says "PROBE area/name PASS|FAIL|INFO ..." per check: each becomes a result of its own.
  for (const [name, r] of Object.entries(results)) {
    if (!name.startsWith("sweep/")) continue;
    const probes = [...r.output.matchAll(/^PROBE (\S+) (PASS|FAIL|INFO)[ \t]*(.*)$/gm)];
    if (probes.length === 0) continue;
    for (const [, probe, verdict, detail] of probes) results[`${name}#${probe}`] = { status: verdict === "FAIL" ? "fail" : "pass", exit: null, ms: 0, output: verdict === "PASS" ? "" : `${verdict} ${detail}` };
    r.output = r.output.replace(/^PROBE .*\n/gm, "");
    if (r.status === "fail" && r.exit === 0) r.status = "pass";
  }

  for (const r of Object.values(results)) r.output = r.output.slice(0, 1500);
  const baseline: Baseline = existsSync(baselineUrl) ? JSON.parse(readFileSync(baselineUrl, "utf8")) : {};
  const sorted = Object.fromEntries(Object.entries(results).sort(([a], [b]) => (a < b ? -1 : 1)));
  // (A narrowed run keeps the results of the tests it did not run.)
  const earlier: Record<string, Result> = args.only && existsSync(resultsUrl) ? (JSON.parse(readFileSync(resultsUrl, "utf8")) as { tests: Record<string, Result> }).tests : {};
  writeFileSync(resultsUrl, JSON.stringify({ date: new Date().toISOString(), tests: Object.fromEntries(Object.entries({ ...earlier, ...sorted }).sort(([a], [b]) => (a < b ? -1 : 1))) }, null, 1));

  // A table by group.
  const groups = new Map<string, Record<Status, number>>();
  for (const [name, r] of Object.entries(sorted)) {
    const g = name.split("/")[0]!;
    const row = groups.get(g) ?? { pass: 0, fail: 0, timeout: 0, crash: 0, nobuild: 0 };
    row[r.status]++;
    groups.set(g, row);
  }
  console.log("group        pass  fail  crash  timeout  nobuild  total");
  for (const [g, r] of groups) console.log(`${g.padEnd(12)} ${String(r.pass).padStart(5)} ${String(r.fail).padStart(5)} ${String(r.crash).padStart(6)} ${String(r.timeout).padStart(8)} ${String(r.nobuild).padStart(8)} ${String(Object.values(r).reduce((a, b) => a + b, 0)).padStart(6)}`);

  // Against the baseline.
  const regressions: string[] = [], improvements: string[] = [], unknown: string[] = [];
  for (const [name, r] of Object.entries(sorted)) {
    const want = baseline[name];
    if (!want) unknown.push(`${name}: ${r.status}`);
    else if (want.status !== r.status) (r.status === "pass" ? improvements : regressions).push(`${name}: ${want.status} -> ${r.status}`);
  }
  for (const [label, list] of [["regressions", regressions], ["improvements", improvements], ["not in the baseline", unknown]] as const) {
    if (list.length) console.log(`\n${label}:\n  ${list.join("\n  ")}`);
  }
  if (args.update) {
    const next: Baseline = args.only ? { ...baseline } : {};
    for (const [name, r] of Object.entries(sorted)) next[name] = { ...baseline[name], status: r.status };
    writeFileSync(baselineUrl, `${JSON.stringify(Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1))), null, 1)}\n`);
    console.log("\nbaseline updated");
  }
  process.exit(regressions.length || (!args.update && (improvements.length || unknown.length)) ? 1 : 0);
}

await main();
