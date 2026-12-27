// pnpm components: the components OSSys is built with (components.json at the root, and each component's
// component.json). Plain Node, no dependency.
//
//   pnpm components [status]   each component: its pin, where it is, whether a local checkout stands in for it
//   pnpm components ports      the recipes `pnpm ports` runs, in order, each with its component
//   pnpm components check      that components.json and every component.json agree with what is there
//   pnpm components check <name> [--record]
//                              runs that component's tests against the image as built (it builds nothing): its Vitest
//                              files and its Playwright specs (in Chromium), from components/<name>/tests; with --record,
//                              once they pass, writes the base's commit into its component.json as `tested-with`
//   pnpm components fetch      puts each pinned component in .cache/components/<name> (a component still in this
//                              tree has no pin: there is nothing to fetch)
//   pnpm components bump <name>  writes the commit a component's own checkout is at into components.json
//   pnpm ports [<recipe>...]   runs every recipe in order (or only those named), with OSSYS_ROOT and OSSYS_PORTS_PATH set
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { overrideVariable, portSteps, portsPath, readBasePorts, readComponents, type Component } from "../packages/image/src/components.ts";

const repo = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const where = (dir: string) => (dir.startsWith(`${repo}/`) ? relative(repo, dir) : dir);

function status(components: Component[]): void {
  console.log(`ossys (the base)  BSD-3-Clause  required  ${where(join(repo, "toolchains/ports"))}`);
  for (const c of components) {
    const pin = c.entry.commit ?? "in this tree";
    const at = c.dir ? where(c.dir) : `absent (${where(c.wanted)})`;
    const note = c.source === "override" ? `  local checkout in place of the pin (${overrideVariable(c.name)})` : "";
    console.log(`${c.name}  ${c.entry.licence}  ${c.entry.required ? "required" : "optional"}  ${pin}  ${at}${note}`);
    if (c.manifest) console.log(`  needs ${c.entry.needs.join(", ") || "-"}; ${c.manifest.ports.length} recipes in the build, ${c.manifest.apps.length} application${c.manifest.apps.length === 1 ? "" : "s"}${c.manifest.iconsets.length ? `, icon sets ${c.manifest.iconsets.join(", ")}` : ""}`);
  }
}

/** Problems: recipes the lists name that are not there, a recipe directory in two places, applications not there. */
function check(components: Component[]): string[] {
  const problems: string[] = [];
  for (const s of portSteps(repo, components)) if (!existsSync(s.script)) problems.push(`${s.component}: ${s.entry}: no ${where(s.script)}`);
  const seen = new Map<string, string>();
  for (const dir of portsPath(repo, components)) {
    for (const name of readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
      if (seen.has(name)) problems.push(`the recipe ${name} is in both ${where(seen.get(name)!)} and ${where(dir)}: \`port ${name}\` would find only the first`);
      else seen.set(name, dir);
    }
  }
  for (const c of components) {
    if (!c.dir || !c.manifest) continue;
    const m = c.manifest;
    if (m.licence !== c.entry.licence || m.required !== c.entry.required || m.needs.join() !== c.entry.needs.join()) problems.push(`${c.name}: component.json and components.json disagree on licence, required or needs`);
    for (const app of m.apps) if (!existsSync(join(c.dir, "apps", app))) problems.push(`${c.name}: no application ${app} in ${where(join(c.dir, "apps"))}`);
    // (apps-need, in its form by application, names only applications the component has.)
    if (typeof m.appsNeed === "object") for (const app of Object.keys(m.appsNeed)) if (!m.apps.includes(app)) problems.push(`${c.name}: apps-need names ${app}, which is not in component.json's apps`);
    for (const set of m.iconsets) if (!existsSync(join(c.dir, set, "!Sprites"))) problems.push(`${c.name}: no icon set ${set}/!Sprites`);
    for (const f of ["LICENSE", "NOTICE"]) if (!existsSync(join(c.dir, f))) problems.push(`${c.name}: no ${f}`);
    for (const t of m.tests) if (!existsSync(join(c.dir, t))) problems.push(`${c.name}: no test ${t}`);
    const tests = join(c.dir, "tests");
    for (const f of existsSync(tests) ? readdirSync(tests).filter((n) => /\.(test|spec)\.ts$/.test(n)) : []) {
      if (!m.tests.includes(`tests/${f}`)) problems.push(`${c.name}: tests/${f} is not in component.json's tests`);
    }
    for (const app of (existsSync(join(c.dir, "apps")) ? readdirSync(join(c.dir, "apps"), { recursive: true, encoding: "utf8" }) : []).filter((p) => /(^|\/)![^/]+$/.test(p) && !/\/!.*\//.test(p) && !p.includes("/!Sprites"))) {
      if (!m.apps.includes(app) && !m.apps.some((a) => app.startsWith(`${a}/`))) problems.push(`${c.name}: apps/${app} is not in component.json's apps`);
    }
  }
  return problems;
}

/**
 * Runs one component's tests (its tests/*.test.ts by Vitest, its tests/*.spec.ts by Playwright in Chromium) against what is
 * built; with `record`, once all pass, writes the base's commit into its component.json as `tested-with`.
 */
function checkComponent(components: Component[], name: string, record: boolean): number {
  const c = components.find((x) => x.name === name);
  if (!c) { console.error(`components: check <name>: one of ${components.map((x) => x.name).join(", ")}`); return 2; }
  if (!c.dir) { console.error(`${c.name}: not there (${where(c.wanted)})`); return 1; }
  const base = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (record && execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" }).trim()) {
    console.error("components: --record names the base's commit, and the base has changes not committed: commit them first");
    return 1;
  }
  const tests = join(c.dir, "tests");
  const files = existsSync(tests) ? readdirSync(tests) : [];
  const env = { ...process.env, OSSYS_COMPONENT_TESTS: c.name };
  let failed = 0;
  const run = (what: string, args: string[]) => {
    console.log(`\n== ${c.name}: ${what} ==`);
    const r = spawnSync("pnpm", ["exec", ...args], { cwd: repo, env, stdio: "inherit" });
    if (r.status !== 0) failed++;
  };
  if (files.some((f) => f.endsWith(".test.ts"))) run("unit tests", ["vitest", "run", where(tests)]);
  if (files.some((f) => f.endsWith(".spec.ts"))) run("e2e tests (Chromium)", ["playwright", "test", `--project=chromium:${c.name}`]);
  if (!files.some((f) => /\.(test|spec)\.ts$/.test(f))) console.log(`${c.name}: no tests in ${where(tests)}`);
  if (failed) { console.error(`\n${c.name}: ${failed} of the runs failed`); return 1; }
  console.log(`\n${c.name}: its tests passed against the base at ${base.slice(0, 12)}`);
  if (record) {
    const file = join(c.dir, "component.json");
    const json = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    json["tested-with"] = base;
    writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
    console.log(`${c.name}: tested-with ${base} written to ${where(file)}`);
  }
  return 0;
}

function runPorts(components: Component[], only: string[]): number {
  const env = { ...process.env, OSSYS_ROOT: repo, OSSYS_PORTS_PATH: portsPath(repo, components).join(":") };
  let steps = portSteps(repo, components);
  if (only.length) {
    const named = (s: (typeof steps)[number]) => only.includes(s.entry) || only.includes(s.entry.split("/")[0]!);
    const unknown = only.filter((n) => !steps.some((s) => s.entry === n || s.entry.split("/")[0] === n));
    // (A recipe that no list names, one other recipes run, is run by its own build.sh.)
    for (const n of unknown) {
      const dir = env.OSSYS_PORTS_PATH.split(":").map((d) => join(d, n)).find((d) => existsSync(join(d, "build.sh")));
      if (!dir) { console.error(`ports: no recipe ${n} along ${env.OSSYS_PORTS_PATH}`); return 1; }
      steps.push({ component: "", entry: n, script: join(dir, "build.sh") });
    }
    steps = steps.filter((s) => named(s));
  }
  for (const s of steps) {
    const r = spawnSync(s.script, [], { cwd: repo, env, stdio: "inherit" });
    if (r.status !== 0) { console.error(`ports: ${where(s.script)} failed${r.signal ? ` (${r.signal})` : ""}`); return r.status ?? 1; }
  }
  return 0;
}

function fetch(components: Component[]): number {
  let failed = 0;
  for (const c of components) {
    if (c.source === "override") { console.log(`${c.name}: a local checkout stands in (${overrideVariable(c.name)}): not fetched`); continue; }
    if (!c.entry.commit) { console.log(`${c.name}: in this tree (${c.entry.path ?? `components/${c.name}`}), with no pin: nothing to fetch`); continue; }
    const dir = join(repo, ".cache/components", c.name);
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
    if (existsSync(join(dir, ".git"))) {
      if (git("status", "--porcelain")) { console.error(`${c.name}: ${where(dir)} has changes of its own: left as it is`); failed++; continue; }
      if (git("rev-parse", "HEAD") === c.entry.commit) { console.log(`${c.name}: at ${c.entry.commit}`); continue; }
    } else execFileSync("git", ["init", "-q", dir]);
    // (Exactly the pinned commit, shallow: the repository must allow fetching a commit by its name, as GitHub does.)
    execFileSync("git", ["-C", dir, "fetch", "-q", "--depth=1", c.entry.repository, c.entry.commit], { stdio: "inherit" });
    execFileSync("git", ["-C", dir, "checkout", "-q", "--detach", c.entry.commit], { stdio: "inherit" });
    if (git("rev-parse", "HEAD") !== c.entry.commit) { console.error(`${c.name}: the checkout is not at ${c.entry.commit}`); failed++; continue; }
    console.log(`${c.name}: fetched ${c.entry.commit}`);
  }
  return failed ? 1 : 0;
}

function bump(components: Component[], name: string | undefined): number {
  const c = components.find((x) => x.name === name);
  if (!c) { console.error(`components: bump <name>: one of ${components.map((x) => x.name).join(", ")}`); return 2; }
  if (!c.dir) { console.error(`${c.name}: not there (${where(c.wanted)})`); return 1; }
  let top = "";
  try { top = execFileSync("git", ["-C", c.dir, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim(); } catch { /* not a repository */ }
  if (top !== c.dir) { console.error(`${c.name}: ${where(c.dir)} is part of this tree, not a repository of its own: there is no commit of its own to pin yet`); return 1; }
  if (execFileSync("git", ["-C", c.dir, "status", "--porcelain"], { encoding: "utf8" }).trim()) { console.error(`${c.name}: ${where(c.dir)} has changes not committed: commit them first`); return 1; }
  const commit = execFileSync("git", ["-C", c.dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const file = join(repo, "components.json");
  const all = JSON.parse(readFileSync(file, "utf8")) as Record<string, { commit: string | null; path?: string }>;
  all[c.name]!.commit = commit;
  delete all[c.name]!.path;
  writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`);
  console.log(`${c.name}: pinned at ${commit}`);
  return 0;
}

const [command = "status", ...args] = process.argv.slice(2);
let components: Component[];
// (status and fetch must work while a component is absent: fetch is what brings it.)
try { components = readComponents(repo, process.env, command !== "status" && command !== "fetch"); } catch (e) { console.error((e as Error).message); process.exit(1); }
switch (command) {
  case "status": status(components); break;
  case "ports":
    for (const s of portSteps(repo, components)) console.log(`${s.component}\t${where(s.script)}`);
    break;
  case "check": {
    if (args[0] && !args[0].startsWith("-")) { process.exitCode = checkComponent(components, args[0], args.includes("--record")); break; }
    const problems = check(components);
    for (const p of problems) console.error(`components: ${p}`);
    if (problems.length) process.exit(1);
    console.log(`components: ${components.filter((c) => c.dir).length} of ${components.length} there; ${readBasePorts(repo).ports.length} recipes of the base's and ${portSteps(repo, components).length} in all in the build; no problems`);
    break;
  }
  case "run": process.exitCode = runPorts(components, args); break;
  case "fetch": process.exitCode = fetch(components); break;
  case "bump": process.exitCode = bump(components, args[0]); break;
  default:
    console.error("usage: pnpm components [status | ports | check [<name> [--record]] | fetch | bump <name>]; pnpm ports [<recipe>...]");
    process.exitCode = 2;
}
