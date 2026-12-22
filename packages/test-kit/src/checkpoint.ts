// @ossys/test-kit/checkpoint: a program frozen in one whole stack in Node and thawed in another, freshly booted,
// for Vitest. The base's packages/personalities/test/checkpoint.test.ts and the components' tests of
// their own programs share it: each program is one test, made by `drawsOn` (a program with a window that draws) or
// `carriesOnAtTerminal` (a program at a terminal), with what it needs and the command that starts it.
import { readdirSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { expect, it } from "vitest";
import { FsOpenFlags, type FsDescriptor } from "../../abi/src/index.ts";
import { SURFACE, SURFACE_STATE, surfaceOf } from "../../abi/src/pixel-surface.ts";
import { FakeAudio } from "../../modules/test/fake-audio.ts";
import { pythonBuilt, pythonFiles } from "../../personalities/test/python-port.ts";
import { bootStack, type Stack } from "../../personalities/test/stack.ts";
import { leftRunning, out, programs, shutDown } from "./index.ts";

/** Waits until `test` is true, or throws saying `what`, with the end of the console's output and of the logs, and what still runs. */
export const wait = async (test: () => boolean, what: string, s: Stack, ms = 10_000): Promise<void> => {
  const until = Date.now() + ms;
  while (!test()) {
    if (Date.now() > until) throw new Error(`${what}; console shows:\n${s.host.output().slice(-600)}\nlogs:\n${s.host.logs.slice(-20).join("\n")}\nrunning: ${leftRunning(s)}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** Writes a file into a stack's tree. */
export async function write(root: FsDescriptor, path: string, bytes: Uint8Array | string): Promise<void> {
  const f = await root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(`${path}: ${f.error}`);
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  // (A volume that is full takes what fits and says how much: a file cut short is not to be taken for the whole.)
  const w = await f.value.writeAsync(data);
  await f.value.dropAsync();
  if (!w.ok || w.value !== data.length) throw new Error(`${path}: ${w.ok ? `only ${w.value} of ${data.length} bytes written` : w.error}`);
}

/** Reads a file of a stack's tree. */
export async function read(root: FsDescriptor, path: string): Promise<Uint8Array> {
  const f = await root.openAtAsync(path, FsOpenFlags.read, 0);
  if (!f.ok) throw new Error(`${path}: ${f.error}`);
  const parts: Uint8Array[] = [];
  for (;;) {
    const r = await f.value.readAsync(1 << 20);
    if (!r.ok) throw new Error(`${path}: ${r.error}`);
    if (r.value.length === 0) break;
    parts.push(r.value);
  }
  await f.value.dropAsync();
  return new Uint8Array(Buffer.concat(parts));
}

/** The page's part for pixel surfaces: each present taken, as the page takes it. */
export function page(s: Stack): () => void {
  const timer = setInterval(() => {
    for (const c of s.host.displayed) {
      const buffer = (c as { type: string; buffer?: SharedArrayBuffer | null }).buffer;
      if (c.type !== "surface-attach" || !buffer) continue;
      const h = surfaceOf(buffer)!.header;
      Atomics.or(h, SURFACE.STATE, SURFACE_STATE.ATTACHED | SURFACE_STATE.SHOWN);
      const seq = Atomics.load(h, SURFACE.SEQ);
      if (seq !== Atomics.load(h, SURFACE.TAKEN)) { Atomics.store(h, SURFACE.TAKEN, seq); Atomics.add(h, SURFACE.FRAMES, 1); Atomics.notify(h, SURFACE.TAKEN); }
    }
  }, 16);
  return () => clearInterval(timer);
}

/** Runs a command of the kernel's (the Checkpoint module's) and returns what it printed. */
export async function command(s: Stack, line: string): Promise<string> {
  let text = "";
  const r = await s.kernel.runCommand(line, { write: async (t) => { text += t; } });
  if (!r.ok) throw new Error(`${line}: ${r.error}`);
  return text;
}

/** The bash running the script (the Supervisor's child) and every process under it. */
export function tree(s: Stack): number[] {
  const all = s.kernel.processes().filter((p) => p.running);
  const root = all.find((p) => p.ppid === 0)!;
  const pids = [root.pid];
  for (let i = 0; i < pids.length; i++) for (const p of all) if (p.ppid === pids[i] && !pids.includes(p.pid)) pids.push(p.pid);
  return pids.sort((x, y) => x - y);
}

/** The files every system of these tests has: bash, coreutils and the freeze test programs. */
export function systemFiles(): Record<string, URL> {
  const files: Record<string, URL> = {};
  for (const name of ["bash", "sh"]) files[`bin/${name}`] = new URL(`bin/${name}`, out);
  files["bin/freezetest"] = new URL("posix/freezetest.wasm", programs);
  files["bin/threadfreeze"] = new URL("posix/threadfreeze.wasm", programs);
  for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", out);
  return files;
}

/** Every file under a directory (`at`), each to be put at `to`/<its path under `at`> in a stack's tree. */
export const filesOf = (at: URL, to: string): Record<string, URL> => Object.fromEntries(readdirSync(at, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => { const rel = relative(at.pathname, `${e.parentPath}/${e.name}`); return [`${to}/${rel}`, new URL(rel, at)]; }));

/** Shuts down the stacks a test made: what still runs in them ended, their modules' workers stopped. */
async function stop(stacks: Stack[]): Promise<void> {
  for (const s of stacks.splice(0)) await shutDown(s);
}

/**
 * A test: `name`, a program with a window (a pixel surface), is frozen as it runs and thawed in a new system, where it
 * draws on under the same pid (ports built with threads, -ossys-sjlj or exceptions, given a wait-path list
 * after the link). `files` is what it needs beside systemFiles(), `line` the command that starts it at the Supervisor;
 * `moving`: whether it draws all the time (a game does), or draws once and then waits for the user and is given a key
 * and the pointer after the thaw; `script`, if given, is /tmp/run.sh, and /tmp/a.mkv is carried over to the new system.
 */
export function drawsOn(name: string, files: Record<string, URL>, line: string, moving = true, script?: string): void {
  it(`${name} is frozen as it runs, and thawed in a new system draws on under the same pid`, async () => {
    const stacks: Stack[] = [];
    try {
      // (Without Python: with it, a large snapshot no longer fits on the volume.)
      const sys = { ...systemFiles(), ...files };
      const frames = (s: Stack) => {
        const attached = s.host.displayed.filter((c) => c.type === "surface-attach" && (c as { buffer?: SharedArrayBuffer | null }).buffer);
        const last = attached.at(-1) as { buffer: SharedArrayBuffer } | undefined;
        return last ? Atomics.load(surfaceOf(last.buffer)!.header, SURFACE.SEQ) : -1;
      };
      // (For a program that waits for the user: its window loses the keyboard and has it again, a key (WebDog's page
      // scrolls), the pointer down the middle of the window (a menu's buttons light up under it), a row at a time, so
      // that the movements are not collapsed into the last, which may be where the pointer was. It draws again.)
      const poke = async (s: Stack, dx = 0) => {
        const win = (s.host.displayed.findLast((c) => c.type === "surface-attach") as { id: number }).id;
        const input = { type: "input", id: win, x: 0, y: 0, button: 0, buttons: 0, clicks: 0, location: 0, mods: 0, repeat: false, dx: 0, dy: 0, time: 0, text: "", code: "", key: "" } as const;
        s.host.user({ ...input, kind: "focus-out" });
        s.host.user({ ...input, kind: "focus-in" });
        for (const kind of ["key-down", "key-up"] as const) s.host.user({ ...input, kind, code: "PageDown", key: "PageDown" });
        s.host.user({ ...input, kind: "enter", x: 400, y: 100 });
        for (let y = 100; y <= 500; y += 10) {
          for (const x of [300, 400, 500]) s.host.user({ ...input, kind: "pointer-move", x: x + dx, y, time: y * 10 + x });
          await new Promise((r) => setTimeout(r, 25));
        }
      };
      const before = new FakeAudio("running"), after = new FakeAudio("running");
      before.run(1);
      const one = await bootStack(sys, {}, { audio: before });
      stacks.push(one);
      for (const m of ["checkpoint", "wimp"]) if (!(await one.kernel.load(m)).ok) throw new Error(`could not load ${m}`);
      const stopA = page(one);
      let pid = 0;
      try {
        if (script) await write(one.root, "tmp/run.sh", script);
        one.host.type(`${line}\r`);
        await wait(() => frames(one) > (moving ? 30 : 0), `${name} did not draw`, one, 60_000);
        if (!moving) {
          await new Promise((r) => setTimeout(r, 3000));
          const drawn = frames(one);
          await poke(one);
          await wait(() => frames(one) > drawn, `${name} did not draw what it was given`, one, 30_000);
          await new Promise((r) => setTimeout(r, 1000));
        }
        pid = one.kernel.processes().find((p) => p.running && p.ppid === 0)!.pid;
        const frozen = await command(one, `freeze -t 8000 /tmp/snap ${pid}`);
        expect(frozen, name).toMatch(/^Frozen: /);
        expect(frozen, name).toMatch(/\nSnapshot: /);
      } finally { stopA(); before.stop(); }
      after.run(1);
      const two = await bootStack(sys, {}, { audio: after });
      stacks.push(two);
      for (const m of ["checkpoint", "wimp"]) if (!(await two.kernel.load(m)).ok) throw new Error(`could not load ${m}`);
      const stopB = page(two);
      try {
        await write(two.root, "tmp/snap", await read(one.root, "tmp/snap"));
        if (script) await write(two.root, "tmp/a.mkv", await read(one.root, "tmp/a.mkv"));
        expect(await command(two, "thaw /tmp/snap")).toContain(`Thawed: ${pid}`);
        await wait(() => frames(two) > 0, `${name}: its surface was not attached again`, two, 30_000);
        const at = frames(two);
        if (!moving) await poke(two, 50);
        await wait(() => frames(two) > at + (moving ? 30 : 0), `${name}: the thawed program did not draw on`, two, 30_000);
        expect(two.kernel.processes().find((p) => p.pid === pid)?.running).toBe(true);
      } finally { stopB(); after.stop(); }
    } finally { await stop(stacks); }
  }, 240_000);
}

/**
 * A test: `name`, a program that stays open at a terminal, started by `line` in a pseudo-terminal (python's pty.spawn),
 * is frozen at its wait and carries on in a new system (given a wait-path list after the link). It shows
 * `ready` once started; `type` is typed after the thaw and `after` is what that shows; `before`, if given, is typed before
 * the freeze, with what that shows, for state the thawed program must still have. /tmp/lines (500 lines) and /tmp/said
 * ("said before", then "said after" in the new system) are there for it.
 */
export function carriesOnAtTerminal(name: string, line: string, ready: RegExp, type: string, after: RegExp, before?: [string, RegExp]): void {
  it(`${name} in a pseudo-terminal is frozen at its wait and carries on in a new system`, async () => {
    if (!pythonBuilt) throw new Error("The Python port is not built. Run: pnpm image");
    const stacks: Stack[] = [];
    try {
      const program = line.split(" ")[0]!.slice(1);
      const sys = pythonFiles({ ...systemFiles(), [program]: new URL(program, out) });
      const layout = { mounts: "/=memfs /dev=devfs /proc=procfs" };
      const lines = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
      const script = `export TERM=xterm; /bin/python -c 'import pty; pty.spawn(${JSON.stringify(line.split(" "))})'\n`;
      const one = await bootStack(sys, {}, layout);
      stacks.push(one);
      if (!(await one.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
      for (const [path, text] of [["tmp/s.sh", script], ["tmp/lines", lines], ["tmp/said", "said before\n"]]) await write(one.root, path!, text!);
      const at = one.host.output().length;
      one.host.type("/bin/bash /tmp/s.sh\r");
      await wait(() => ready.test(one.host.output().slice(at)), `${name} did not start`, one, 60_000);
      if (before) {
        one.host.type(before[0]);
        await wait(() => before[1].test(one.host.output().slice(at)), `${name} did not take what was typed before the freeze`, one);
      }
      await new Promise((r) => setTimeout(r, 1500));
      const pids = tree(one);
      const frozen = await command(one, `freeze -t 4000 /tmp/snap ${pids[0]}`);
      expect(frozen, name).toMatch(/^Frozen: /);
      const two = await bootStack(sys, {}, layout);
      stacks.push(two);
      if (!(await two.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
      for (const path of ["tmp/s.sh", "tmp/lines", "tmp/snap"]) await write(two.root, path, await read(one.root, path));
      await write(two.root, "tmp/said", "said after\n");
      const thawed = await command(two, "thaw /tmp/snap");
      expect(thawed.match(/Thawed/g)?.length, thawed).toBe(pids.length);
      const bt = two.host.output().length;
      if (type) two.host.type(type);
      await wait(() => after.test(two.host.output().slice(bt)), `the thawed ${name} did not go on`, two, 30_000);
      expect(two.kernel.processes().find((p) => p.pid === pids.at(-1))?.running).toBe(true);
    } finally { await stop(stacks); }
  }, 180_000);
}
