// Records a desktop C program's wait-path list: the functions on its stack at its waits, which a
// wait-path build (OSSYS_CC_FREEZE_LIST) instruments with Asyncify, and by which its stack is checked at a freeze.
//
//   node packages/cli/src/freeze-list.ts <program> [--check | --fresh] [--seconds <n>] [--type <lines>] [--keys <keys>] [--rest <ms>] [-- <args>...]
//
// <program> is an application in C (packages/apps/!Edit, packages/apps/Utilities/!Usage) or a test program
// (programs/posix/freezetest.c). It is compiled as scripts/build-programs.sh compiles it, keeping function names and
// with no list, then run on OSSys here in Node (the image `pnpm image` built, with the Wimp and a stand-in screen) with
// OSSYS_FREEZE_RECORD set: the personality rehearses a freeze at each of its waits, down to the C library's freeze
// function, and notes the stack there. Every icon it puts on the bar is clicked once, and every window it opens gets
// the focus (--type: these lines, "|" between them, are typed at its terminal one by one, so that waits in read end
// and are seen; --keys: these keys, "|" between them, are pressed in its newest window, below); then it is ended.
// The list is written beside it (!RunImage.freeze, or <name>.freeze), what it had kept unless --fresh (so that runs
// with other arguments add the waits they reach), or with --check compared with the one there: a list that misses a
// function now on a wait's stack, or names one the program no longer has, is stale (exit status 1). Run in the build
// environment.
//
//   node packages/cli/src/freeze-list.ts <program.wasm> --list <file> --as <path> [--check | --fresh] [--seconds <n>] -- <command>...
//
// A port's program (Xossys), linked by its recipe with OSSYS_CC_FREEZE_LIST set empty (so
// keeping its function names): it is put at <path> (in /tmp; <path>'s directory goes first on PATH) and <command> is run,
// which starts it (xstart, say, with a client); the stacks of the process running <path> are recorded into <file>.
// The same for a port's program linked keeping its names for packages/cli/src/freeze-build.ts:
// a game, WebDog. --busy rehearses a freeze at a sample of its other system calls too (every 50 ms the next),
// for a program busy drawing that may not wait in a system call between frames. Its presents are taken as the page
// takes them, and it has a stand-in for the page's audio, so its sound thread runs and waits as in the browser.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { FsOpenFlags, type FsFileswitch, type IoConsole, type KernelProcess } from "@ossys/abi";
import type { DisplayEvent, RawInputKind } from "@ossys/kernel";
import { boot } from "./system.ts";
import { SURFACE, SURFACE_STATE, surfaceOf } from "../../abi/src/pixel-surface.ts";
import { FakeAudio } from "../../modules/test/fake-audio.ts";

const repo = join(dirname(new URL(import.meta.url).pathname), "../../..");
const argv = process.argv.slice(2);
const rest = argv.includes("--") ? argv.splice(argv.indexOf("--")).slice(1) : [];
const check = argv.includes("--check");
const seconds = argv.includes("--seconds") ? Number(argv[argv.indexOf("--seconds") + 1]) : 3;
const option = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const target = argv.find((a, i) => !a.startsWith("--") && !["--seconds", "--list", "--as", "--type", "--from", "--keys", "--rest"].includes(argv[i - 1]!));
// (--from <seconds>: nothing is noted in the program's first seconds, its start, whose waits a suspend seldom meets and
// whose functions (an allocator, a file's parser) would cost in use if instrumented.)
const from = option("--from");
// (--rest <ms>: only waits that lasted as long are noted, those of a program at rest, not its round trips on the way
// there: a dialog's own main loop, reached with --keys, without what made the dialog.)
const atRest = option("--rest");
const record = [argv.includes("--busy") ? "busy" : "1", ...(from ? [`from=${Date.now() + Number(from) * 1000}`] : []), ...(atRest ? [`wait=${Number(atRest)}`] : [])].join(",");
if (!target) { console.error("usage: freeze-list <packages/apps/!App | components/<name>/apps/!App | programs/posix/name.c> [--check] [--seconds <n>] [-- <args>...]"); process.exit(2); }

// What to compile, and where it runs from.
const at = join(repo, target);
let sources: string[] = [], flags: string[] = [], listFile: string, exe: string;
const prebuilt = at.endsWith(".wasm") || option("--as") !== undefined;
if (prebuilt) {
  listFile = join(repo, option("--list") ?? "");
  exe = option("--as") ?? "";
  if (!option("--list") || !exe.startsWith("/tmp/") || rest.length === 0) { console.error("freeze-list: a .wasm needs --list <file>, --as </tmp/...> and -- <command>"); process.exit(2); }
} else if (at.endsWith(".c")) {
  const first = readFileSync(at, "utf8").split("\n")[0]!;
  flags = first.startsWith("// build: ") ? first.slice(10).trim().split(/\s+/) : [];
  sources = [at];
  listFile = at.replace(/\.c$/, ".freeze");
  exe = `/bin/${basename(at, ".c")}`;
} else {
  const main = existsSync(join(at, "!RunImage.c")) ? "!RunImage" : "!Run";
  sources = [...readdirSync(at).filter((f) => f.endsWith(".c")).map((f) => join(at, f)), ...["ossys", "wimp", "templates", "toolbox"].map((n) => `packages/c/${n}.c`)];
  flags = ["-Ipackages/c/include"];
  listFile = join(at, `${main}.freeze`);
  // (An application's place under /apps: its path below packages/apps, or below a component's apps/.)
  const appsRoot = /^(.*\/components\/[^/]+\/apps)\//.exec(at)?.[1] ?? join(repo, "packages/apps");
  exe = `/apps/${relative(appsRoot, at)}/${main}`;
}
mkdirSync(join(repo, ".cache/freeze"), { recursive: true });
const named = join(repo, ".cache/freeze", `${basename(listFile, ".freeze").replace(/[^\w-]/g, "_")}-${basename(at).replace(/[^\w-]/g, "_")}.wasm`);
// (A port's program is recorded from a copy with Asyncify on the freeze function alone, freeze-build.ts --record, so
// that the freeze tried at the end is not refused for a program that cannot unwind.)
if (prebuilt && spawnSync(process.execPath, [join(repo, "packages/cli/src/freeze-build.ts"), at, "--record", named], { stdio: "inherit" }).status !== 0) process.exit(1);
if (!prebuilt) {
  const cc = spawnSync(join(repo, "toolchains/musl/ossys-cc"), ["-O2", "-Wall", "-Wextra", "-Werror", ...flags, "-o", named, ...sources], { cwd: repo, stdio: "inherit", env: { ...process.env, OSSYS_CC_FREEZE_LIST: "" } });
  if (cc.status !== 0) process.exit(1);
}

// The functions' names, by number (the name section's subsection 1).
const names = new Map<number, string>();
{
  const wasm = readFileSync(named);
  const leb = (p: number): [number, number] => { let v = 0, s = 0; for (;;) { const b = wasm[p++]!; v += (b & 0x7f) * 2 ** s; s += 7; if (!(b & 0x80)) return [v, p]; } };
  for (let p = 8; p < wasm.length;) {
    const id = wasm[p]!;
    const [size, start] = leb(p + 1);
    if (id === 0) {
      const [len, q] = leb(start);
      if (wasm.subarray(q, q + len).toString() === "name") {
        for (let r = q + len; r < start + size;) {
          const [sub, s] = [wasm[r]!, leb(r + 1)];
          if (sub === 1) {
            let [n, t] = leb(s[1]);
            while (n-- > 0) { let i: number, l: number; [i, t] = leb(t); [l, t] = leb(t); names.set(i, wasm.subarray(t, t + l).toString()); t += l; }
          }
          r = s[1] + s[0];
        }
      }
    }
    p = start + size;
  }
}

// The run: what the workers say of the stacks they saw is picked out of this process's output.
const seen = new Set<number>();
let pid = -1;
/** (A prebuilt program's stacks, by pid, until it is known which process runs it.) */
const byPid = new Map<number, Set<number>>();
/**
 * Takes a line the personality wrote of the stacks it noted (`ossys-freeze-record <pid> [functions] <name>`), if it is
 * one. A prebuilt program's are kept by pid, and only its own: a process that ran another program before it exec'd
 * this one (the shell or env that started it) noted that program's functions under the same pid.
 */
function take(line: string): boolean {
  const m = /^ossys-freeze-record (\d+) (\[[^\]]*\])(?: (.*?))?\r?\n?$/.exec(line);
  if (!m) return false;
  if (prebuilt) {
    if (m[3] !== undefined && m[3] !== basename(exe)) return true;
    const set = byPid.get(Number(m[1])) ?? new Set<number>();
    byPid.set(Number(m[1]), set);
    for (const f of JSON.parse(m[2]!) as number[]) set.add(f);
  } else if (Number(m[1]) === pid) for (const f of JSON.parse(m[2]!) as number[]) seen.add(f);
  return true;
}
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: string | Uint8Array, ...more: unknown[]) => {
  const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
  let passed = "";
  for (const line of text.split(/(?<=\n)/)) {
    if (!take(line)) passed += line;
  }
  return passed ? (write as (c: string, ...m: unknown[]) => boolean)(passed, ...more) : true;
}) as typeof process.stdout.write;

// (What the personality notes in a process's worker is written to this file as it is noted: packages/personalities/src/node/process-thread.ts.)
const recordFile = join(repo, ".cache/freeze", `record-${process.pid}.txt`);
rmSync(recordFile, { force: true });
process.env.OSSYS_FREEZE_RECORD_FILE = recordFile;
const system = await boot({});
const { kernel, host } = system;
if (!(await kernel.load("wimp")).ok) throw new Error("could not load the Wimp");
if (!(await kernel.load("checkpoint")).ok) throw new Error("could not load the Checkpoint module");
// (The page's audio, as a stand-in playing in real time, and its part for pixel surfaces: each present taken.)
const audio = new FakeAudio("running");
host.audio = audio;
audio.run(1);
await kernel.load("audio");
const page = setInterval(() => {
  for (const c of host.displayed) {
    const buffer = (c as { type: string; buffer?: SharedArrayBuffer | null }).buffer;
    if (c.type !== "surface-attach" || !buffer) continue;
    const h = surfaceOf(buffer)?.header;
    if (!h) continue;
    Atomics.or(h, SURFACE.STATE, SURFACE_STATE.ATTACHED | SURFACE_STATE.SHOWN);
    const seq = Atomics.load(h, SURFACE.SEQ);
    if (seq !== Atomics.load(h, SURFACE.TAKEN)) { Atomics.store(h, SURFACE.TAKEN, seq); Atomics.add(h, SURFACE.FRAMES, 1); Atomics.notify(h, SURFACE.TAKEN); }
  }
}, 16);
let client!: import("@ossys/abi").Client;
await kernel.install({
  manifest: { title: "FreezeList", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:kernel/process@0.4", "ossys:io/console@0.1"] },
  init: (ctx) => { client = ctx.client; return {}; },
});
const fs = await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
const root = await fs.rootAsync();
if (!root.ok) throw new Error("no root");
const installed = prebuilt ? exe.slice(1) : "tmp/freeze-list";
if (prebuilt) await root.value.createDirAtAsync(dirname(installed), 0o755).catch(() => {});
const f = await root.value.openAtAsync(installed, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
if (!f.ok) throw new Error(f.error);
await f.value.writeAsync(readFileSync(named));
await f.value.dropAsync();
const con = await client.lookupAsync<IoConsole>("ossys:io/console@0.1");
const procs = await client.lookupAsync<KernelProcess>("ossys:kernel/process@0.4");
const stdio = [await con.openAsync(), await con.openAsync(), await con.openAsync()];
const started = prebuilt
  ? await procs.startAsync(rest[0]!, rest, [["OSSYS_FREEZE_RECORD", record], ["HOME", "/home"], ["PATH", `${dirname(exe)}:/usr/bin:/bin`]], "/home", stdio, [], 0)
  : await procs.startAsync("/tmp/freeze-list", [exe, ...rest], [["OSSYS_FREEZE_RECORD", record], ["HOME", "/home"], ["PATH", "/bin"]], "/home", stdio, [], 0);
if (!started.ok) throw new Error(`could not start ${prebuilt ? rest[0] : exe}: ${started.error}`);
pid = await started.value.pidAsync();
// (A prebuilt program is run by the command: the processes running it are found as they come.)
const runners = new Set<number>();
const spot = prebuilt ? setInterval(() => { for (const p of kernel.processes()) if (p.running && basename(p.name) === basename(exe)) runners.add(p.pid); }, 50) : undefined;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
await pause(seconds * 500);
for (const line of option("--type")?.split("|") ?? []) { host.type(`${line}\r`); await pause(seconds * 100); }
// Its icons clicked, its windows given the focus: the waits those lead to are on its list too.
for (const c of [...host.displayed]) if (c.type === "icon-add") host.user({ type: "icon-click", id: c.id, button: 1 });
await pause(seconds * 250);
for (const c of [...host.displayed]) if (c.type === "window-open") host.user({ type: "window-focus", id: c.id });
await pause(seconds * 250);
// --keys: what the user does in its newest window (given the focus first), "|" between the steps, so that waits reached
// only so are seen too (a modal dialog's own main loop, a menu's): a key by its code ("Escape", "KeyW", "F10"), after
// "Ctrl+", "Shift+" or "Alt+" for those held with it; "click:<x>,<y>", a click there; "close", the window's close icon;
// "pause:<ms>" waits. Each is followed by a pause of a tenth of --seconds.
const HELD = { Ctrl: ["ControlLeft", 2], Shift: ["ShiftLeft", 1], Alt: ["AltLeft", 4] } as const;
for (const step of option("--keys")?.split("|") ?? []) {
  if (step.startsWith("pause:")) { await pause(Number(step.slice(6))); continue; }
  const shut = new Set(host.displayed.flatMap((c) => (c.type === "window-close" ? [c.id] : [])));
  const win = [...host.displayed].reverse().find((c) => c.type === "window-open" && c.kind === "canvas" && !shut.has(c.id));
  if (!win || win.type !== "window-open") { console.error(`freeze-list: no window for ${step}`); continue; }
  host.user({ type: "window-focus", id: win.id });
  const parts = step.split("+"), code = parts.pop()!, held = parts.map((p) => HELD[p as keyof typeof HELD]).filter(Boolean);
  const mods = held.reduce((m, [, bit]) => m | bit, 0);
  const input = (kind: RawInputKind, more: Partial<Extract<DisplayEvent, { type: "input" }>>) => host.user({ type: "input", id: win.id, kind, code: "", key: "", mods, x: 0, y: 0, button: 0, buttons: 0, clicks: 0, location: 0, repeat: false, dx: 0, dy: 0, time: Date.now() >>> 0, text: "", ...more });
  const key = (kind: "key-down" | "key-up", code: string) => input(kind, { code, key: code.replace(/^Key/, "").toLowerCase() });
  if (step === "close") host.user({ type: "window-close-request", id: win.id });
  else if (step.startsWith("click:")) {
    const [x, y] = step.slice(6).split(",").map(Number) as [number, number];
    input("pointer-move", { x, y });
    input("pointer-down", { x, y, button: 1, buttons: 1, clicks: 1 });
    await pause(50);
    input("pointer-up", { x, y, button: 1 });
  } else {
    for (const [c] of held) key("key-down", c);
    key("key-down", code);
    key("key-up", code);
    for (const [c] of [...held].reverse()) key("key-up", c);
  }
  await pause(seconds * 100);
}
// A freeze tried, as Suspend tries one: every wait of every thread is cut short, and in a recording run each comes to
// the freeze function, which notes its stack (a wait that had not ended by itself, a thread parked for good, is seen so).
// It never completes (nothing is unwound), and is given up after its time.
for (const p of kernel.processes()) {
  if (!p.running || !(p.pid === pid || runners.has(p.pid))) continue;
  let said = "";
  await kernel.runCommand(`freeze -t ${seconds * 100} /tmp/.freeze-list ${p.pid}`, { write: async (t) => { said += t; } }).catch(() => {});
  if (process.env.FREEZE_LIST_SAY) console.error(said);
}
await pause(200);
clearInterval(spot);
clearInterval(page);
audio.stop();
for (const p of kernel.processes()) if (p.running && (p.pid === pid || runners.has(p.pid))) await procs.killAsync(p.pid, 9).catch(() => {});
await pause(200);
// (The lines a program's personality wrote on its standard error, to the console, as well.)
let output = "";
const noted = existsSync(recordFile) ? readFileSync(recordFile, "utf8") : "";
rmSync(recordFile, { force: true });
for (const line of [...host.output().split("\n"), ...noted.split("\n")]) {
  if (!take(line)) output += `${line}\n`;
}
for (const r of runners) for (const fn of byPid.get(r) ?? []) seen.add(fn);
if (output.trim()) console.error(output.trim().split("\n").slice(-6).map((l) => `  | ${l}`).join("\n"));
const imported = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(named))).filter((i) => i.kind === "function").length;
const found = [...new Set([...seen].filter((i) => i >= imported).map((i) => names.get(i) ?? `#${i}`))].sort();
if (found.length === 0) { console.error(`freeze-list: no wait of ${exe} was seen`); process.exit(1); }

const typed = `${option("--seconds") ? ` --seconds ${seconds}` : ""}${option("--type") ? ` --type '${option("--type")}'` : ""}${option("--keys") ? ` --keys '${option("--keys")}'` : ""}`;
/** An argument as a shell would need it written. */
const quoted = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`);
const how = prebuilt ? `${target}${argv.includes("--busy") ? " --busy" : ""}${from ? ` --from ${from}` : ""}${atRest ? ` --rest ${atRest}` : ""}${typed} --list ${option("--list")} --as ${exe} -- ${rest.map(quoted).join(" ")}` : target;
const header = `# The wait-path list of ${prebuilt ? basename(exe) : relative(repo, at)}: the functions on its stack at its waits, recorded by\n# node packages/cli/src/freeze-list.ts ${how}. Only these are instrumented with Asyncify.\n`;
if (check) {
  const had = existsSync(listFile) ? readFileSync(listFile, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean) : [];
  const missing = found.filter((n) => !had.includes(n)), gone = had.filter((n) => ![...names.values()].includes(n));
  if (missing.length || gone.length) {
    console.log(`${relative(repo, listFile)} is stale:${missing.length ? ` missing ${missing.join(" ")}` : ""}${gone.length ? `; names what the program no longer has: ${gone.join(" ")}` : ""}`);
    process.exit(1);
  }
  console.log(`${relative(repo, listFile)} is current (${had.length} functions)`);
} else {
  // (Added to what the list had of the program's functions, unless --fresh: runs with other arguments add their waits.)
  const had = existsSync(listFile) && !argv.includes("--fresh") ? readFileSync(listFile, "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter((n) => n && [...names.values()].includes(n)) : [];
  const all = [...new Set([...had, ...found])].sort();
  writeFileSync(listFile, header + all.join("\n") + "\n");
  console.log(`${relative(repo, listFile)}: ${all.length} functions (${found.length} seen at its waits now)`);
}
process.exit(0);
