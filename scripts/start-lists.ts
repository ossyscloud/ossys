// Records the start lists (packages/image/src/start-lists.ts): for each list start-lists.json names (the base's, and
// those of the components that are here), OSSys is booted in Node (the `ossys` command's system: HTTPFS over the image
// as built, .cache/img, with an empty cache), the program is started, and every blob it has fetched until it has started
// (its `until`, then `settle` ms without a fetch; two minutes at most) is written to start-lists/<name>.list, in order,
// as the image names it: a file's path, "dir/*" for a bundle, "dir/" for a piece. What boot fetched is not counted,
// and the image's own start lists are hidden from it, so it reads only on demand.
//
//   node scripts/start-lists.ts [name...]      (in the dev container, after `pnpm image`; each list in a process of its own)
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { readComponents } from "../packages/image/src/components.ts";
import { startListSpecs, type StartListSpec } from "../packages/image/src/start-lists.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const img = join(repo, ".cache/img");
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every list: its name, its spec, and the directory its .list goes in. */
function lists(): { name: string; spec: StartListSpec; dir: string }[] {
  const dirs = [join(repo, "packages/image"), ...readComponents(repo).filter((c) => c.dir).map((c) => c.dir!)];
  return dirs.flatMap((dir) => Object.entries(startListSpecs(dir)).map(([name, spec]) => ({ name, spec, dir })));
}

/** What each blob of the image is, as a list's lines: the paths of the files that hold it, "dir/*" for a bundle, "dir/" for a piece. */
function index(): { lines: Map<string, string[]>; along: Set<string> } {
  const lines = new Map<string, string[]>();
  const add = (hash: string, line: string) => { const l = lines.get(hash); if (l) l.push(line); else lines.set(hash, [line]); };
  const blob = (hash: string, packed?: number) => { const b = readFileSync(join(img, "blobs", `${hash}${packed ? ".gzip" : ""}`)); return packed ? gunzipSync(b) : b; };
  type List = { files: Record<string, { hash: string; bundle?: string }>; bundles?: Record<string, { hash: string }>; pieces?: Record<string, { hash: string; packed?: number }>; along?: Record<string, string> };
  const top = JSON.parse(readFileSync(join(img, "manifest.json"), "utf8")) as List;
  const visit = (list: List) => {
    for (const [path, f] of Object.entries(list.files)) add(f.hash, path);
    for (const [dir, b] of Object.entries(list.bundles ?? {})) add(b.hash, `${dir}/*`);
    for (const [dir, p] of Object.entries(list.pieces ?? {})) {
      add(p.hash, `${dir}/`);
      try { visit(JSON.parse(blob(p.hash, p.packed).toString()) as List); } catch { /* (a group's piece this checkout did not build: left out) */ }
    }
  };
  visit(top);
  return { lines, along: new Set(Object.values(top.along ?? {})) };
}

async function recordOne(name: string): Promise<void> {
  const found = lists().find((l) => l.name === name);
  if (!found) throw new Error(`no start list ${name}`);
  const { spec, dir } = found;
  const { lines, along } = index();
  const { boot } = await import("../packages/cli/src/system.ts");
  const fetched: string[] = [];
  let last = Date.now();
  // (The image's start lists hidden, so that each blob is fetched when it is read; every blob's request noted. The
  // image is a directory, read here as the system's own fetch would, which then leaves this one in place.)
  const recording = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const blob = /\/blobs\/([0-9a-f]{64})(\.gzip)?$/.exec(url.pathname);
    if (blob) { fetched.push(blob[1]!); last = Date.now(); }
    let bytes: Buffer;
    try { bytes = await readFile(url); } catch { return new Response(null, { status: 404 }); }
    if (!url.pathname.endsWith("/manifest.json")) return new Response(bytes);
    const manifest = JSON.parse(bytes.toString()) as { along?: unknown };
    delete manifest.along;
    return new Response(JSON.stringify(manifest));
  }) as typeof fetch & { files: boolean };
  recording.files = true;
  globalThis.fetch = recording;
  const { KernelStartOptions } = await import("../packages/abi/src/index.ts");
  const system = await boot({ image: img, services: true });
  const { kernel, host, client } = system;
  if (spec.wimp && !(await kernel.load("wimp")).ok) throw new Error("could not load the Wimp");
  // (What boot reads, and its services' starts, are over: then what is fetched is the program's.)
  for (const until = Date.now() + 30_000; Date.now() - last < 2000 && Date.now() < until;) await pause(100);
  const from = fetched.length;
  const procs = await client.lookupAsync<import("../packages/abi/src/index.ts").KernelProcess>("ossys:kernel/process@0.4");
  const con = await client.lookupAsync<import("../packages/abi/src/index.ts").IoConsole>("ossys:io/console@0.1");
  const env = await client.lookupAsync<import("../packages/abi/src/index.ts").SystemEnv>("ossys:system/env@1.1");
  const variables = (await env.allAsync()).filter(([n]) => !(spec.env && n in spec.env));
  for (const [n, v] of Object.entries(spec.env ?? {})) variables.push([n, v]);
  const stdio = [await con.openAsync(), await con.openAsync(), await con.openAsync()];
  const started = await procs.startAsync(spec.argv[0]!, spec.argv, variables, spec.cwd ?? "/home", stdio, [], KernelStartOptions.newSession);
  if (!started.ok) throw new Error(`${name}: ${spec.argv.join(" ")} did not start (${started.error})`);
  const t0 = Date.now();
  let exited = false;
  void started.value.waitAsync().then(() => { exited = true; });
  const windows = () => host.displayed.some((c) => c.type === "window-open");
  const before = host.output().length;
  const there = () => spec.until === "quiet" ? true : spec.until === "exit" ? exited : spec.until === "window" ? windows() : host.output().slice(before).includes(spec.until);
  for (; !there(); await pause(100)) if (Date.now() - t0 > 120_000) throw new Error(`${name}: not started in two minutes (until ${spec.until}); the console shows:\n${host.output().slice(-2000)}`);
  const settle = spec.settle ?? 3000;
  for (; Date.now() - last < settle && Date.now() - t0 < 120_000;) await pause(100);
  const own = new Set<string>();
  const out: string[] = [];
  // (A blob several files hold is named by the path most likely to be in any image: the system's own (/usr, /etc, /bin)
  // before another application's, which may be a component's that a build is without, and the first of those, sorted.)
  const appDir = spec.program.split("/").slice(0, spec.program.split("/").findIndex((p) => p.startsWith("!")) + 1).join("/");
  const rank = (line: string) => (line.startsWith("apps/") && !(appDir && line.startsWith(`${appDir}/`)) ? 1 : 0);
  for (const hash of fetched.slice(from)) {
    const line = lines.get(hash)?.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))[0];
    if (!line || along.has(hash) || own.has(hash)) continue;
    own.add(hash);
    out.push(line);
  }
  mkdirSync(join(dir, "start-lists"), { recursive: true });
  writeFileSync(join(dir, "start-lists", `${name}.list`), `# ${name}: what ${spec.argv.join(" ")} fetches from the image as it starts (scripts/start-lists.ts)\n${out.join("\n")}\n`);
  console.log(`${name}: ${out.length} blobs, ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  process.exit(0);
}

if (process.argv[2] === "--one") await recordOne(process.argv[3]!);
else {
  const wanted = process.argv.slice(2);
  const all = lists().filter((l) => !wanted.length || wanted.includes(l.name));
  for (const w of wanted) if (!all.some((l) => l.name === w)) throw new Error(`no start list ${w}`);
  let failed = 0;
  for (const l of all) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--one", l.name], { stdio: "inherit", timeout: 300_000 });
    if (r.status !== 0) { failed++; console.error(`${l.name}: not recorded (${r.error?.message ?? `exit ${r.status ?? r.signal}`})`); }
  }
  process.exit(failed ? 1 : 0);
}
