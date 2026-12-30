// Suspended sessions, the exact core: bash trees frozen in one whole stack and thawed in another,
// freshly booted, carrying on where they were. The second stack is given the files the first had (what the page's
// archive of the memory volumes does in the browser), then the snapshot.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DROPBOX, FsOpenFlags, type Client, type FsFileswitch, type SystemServiceAdmin } from "@ossys/abi";
import { CloudDir, CloudTree } from "../../modules/src/cloudfs.ts";
import { FakeDropbox } from "../../modules/test/fake-dropbox.ts";
import { checkpointOf } from "@ossys/modules";
import type { ModuleDefinition } from "@ossys/kernel";
import { decodeSnapshot, freeze, thaw } from "../../modules/src/checkpoint.ts";
import { keep, PROGRAM, reference, whole, ZERO } from "../../modules/src/checkpoint-memory.ts";
import { KERNEL_VERSION, OSSYS_VERSION } from "@ossys/kernel";
import { install } from "../conformance/harness.ts";
import { NodeRelay as FakeRelay } from "@ossys/modules/node";
import { ETC, loopbackServers } from "./net-helpers.ts";
import { pythonBuilt, pythonFiles, pythonLib } from "./python-port.ts";
import { bootStack, type Stack } from "./stack.ts";
import { FakeAudio } from "../../modules/test/fake-audio.ts";
import { caughtCalls, inCatch } from "../src/freeze.ts";
// (The helpers and the two kinds of test by program are the test kit's, which the components' own programs' tests share.)
import { carriesOnAtTerminal, command, drawsOn, page, read, tree, wait, write } from "../../test-kit/src/checkpoint.ts";
import { SharedStack, shutDown } from "../../test-kit/src/index.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
if (!existsSync(new URL("bin/bash", out))) throw new Error("The ports are not built. Run: pnpm image");

/** The files every system has, and Python's once the tests that need it have added them (about 300 MB more on each volume). */
const files: Record<string, URL> = {};
/** The first stack, which most tests share: tidied after each (`shared.tidy`), booted again after one that failed. */
let a: Stack;
const shared = new SharedStack(async () => {
  const s = await bootStack(files);
  if (!(await s.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
  return s;
});
/** The stacks a test boots for itself (the second systems): shut down after it. */
const stacks: Stack[] = [];

beforeAll(async () => {
  for (const name of ["bash", "sh"]) files[`bin/${name}`] = new URL(`bin/${name}`, out);
  files["bin/freezetest"] = new URL("../../../.cache/programs/posix/freezetest.wasm", import.meta.url);
  files["bin/threadfreeze"] = new URL("../../../.cache/programs/posix/threadfreeze.wasm", import.meta.url);
  files["bin/dlfreeze"] = new URL("../../../.cache/programs/posix/dlfreeze.wasm", import.meta.url);
  files["bin/ipcfreeze"] = new URL("../../../.cache/programs/posix/ipcfreeze.wasm", import.meta.url);
  for (const lib of ["libdltest", "libdlbase", "libdlnext", "libdllate", "libdlother"]) files[`lib/${lib}-threads.so`] = new URL(`../../../.cache/programs/posix/lib/${lib}-threads.so`, import.meta.url);
  files["bin/standin"] = new URL("../../../.cache/programs/system/standin.wasm", import.meta.url);
  for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) files[`bin/${name}`] = new URL("bin/coreutils", out);
  a = await shared.start();
}, 60_000);

afterEach(async ({ task }) => {
  for (const s of stacks.splice(0)) await shutDown(s);
  a = await shared.tidy(task.result?.state === "fail");
}, 60_000);

/** Starts a bash script at the first stack's Supervisor and waits for it to print `ready`. Returns where its output starts. */
async function start(script: string, ready: string): Promise<number> {
  await write(a.root, "tmp/s.sh", `${script}\n`);
  const at = a.host.output().length;
  a.host.type("/bin/bash /tmp/s.sh\r");
  await wait(() => a.host.output().slice(at).includes(ready), `no ${JSON.stringify(ready)}`, a);
  return at;
}

/** Freezes the script's tree into /tmp/snap, then boots a second stack with the first one's files in /tmp, and thaws it there. */
async function freezeAndThaw(copy: string[] = [], pause = 0): Promise<{ b: Stack; frozen: string; thawed: string; pids: number[] }> {
  const pids = tree(a);
  const frozen = await command(a, `freeze -t 2000 /tmp/snap ${pids[0]}`);
  await wait(() => a.host.output().endsWith("\n*"), `the first stack's prompt did not come back after the freeze, which said:\n${frozen}`, a);
  const b = await bootStack(files);
  stacks.push(b);
  if (!(await b.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
  for (const path of ["tmp/s.sh", "tmp/snap", ...copy]) await write(b.root, path, await read(a.root, path));
  await new Promise((r) => setTimeout(r, pause));
  const thawed = await command(b, "thaw /tmp/snap");
  return { b, frozen, thawed, pids };
}

describe("a bash tree frozen and thawed in a new system", () => {
  it("bash in `read` mid-script finishes after a thaw, under the same pids", async () => {
    await start('echo start; read x; echo "got [$x]"; echo end', "start\n");
    const { b, frozen, thawed, pids } = await freezeAndThaw();
    expect(frozen).toMatch(/^Frozen: /);
    expect(thawed).toContain(`Thawed: ${pids[0]}`);
    expect(tree(b)).toEqual(pids);
    const at = b.host.output().length;
    b.host.type("hello\r");
    await wait(() => b.host.output().slice(at).includes("end\n"), "the script did not finish", b);
    expect(b.host.output().slice(at)).toContain("got [hello]\nend\n");
    await wait(() => b.host.output().endsWith("\n*"), "no prompt after the thawed script", b);
  }, 60_000);

  it("producer | consumer loses and doubles no byte of what was in the pipe", async () => {
    await write(a.root, "tmp/want.sh", "seq 1 6000 | cksum\n");
    const want = await a.run("/bin/bash /tmp/want.sh", 30_000);
    // The producer has written half and waits for a line; the consumer has read one line and sleeps: the pipe holds about 14 KiB.
    await start("{ seq 1 3000; echo filled >&2; read x; seq 3001 6000; } | { read first; sleep 1; { echo $first; cat; } | cksum; }", "filled\n");
    const { b, thawed } = await freezeAndThaw();
    expect(thawed.match(/Thawed/g)?.length).toBeGreaterThanOrEqual(3);
    const at = b.host.output().length;
    b.host.type("go\r");
    await wait(() => b.host.output().endsWith("\n*"), "the pipeline did not finish", b);
    expect(b.host.output().slice(at)).toContain(want.trim());
  }, 60_000);

  it("a pipe made larger (F_SETPIPE_SZ) holding more than 64 KiB is made as large again before its bytes go back, and none is lost", async () => {
    if (!pythonBuilt) throw new Error("The Python port is not built. Run: pnpm image");
    pythonFiles(files);
    a = await shared.replace(await bootStack(files));
    if (!(await a.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
    await write(a.root, "tmp/p.py", [
      "import fcntl, os, sys",
      "print('size', fcntl.fcntl(1, fcntl.F_SETPIPE_SZ, 1 << 20), file=sys.stderr, flush=True)",
      "os.write(1, b'x' * 200_000)",
      "print('filled', file=sys.stderr, flush=True)",
      "sys.stdin.readline()",
    ].join("\n") + "\n");
    // (Without the capacity set first, the thaw's write of 200 KB into a new pipe of 64 KiB, which nobody reads yet, would wait for ever.)
    await start("/bin/python /tmp/p.py | { sleep 2; wc -c; }", "filled\n");
    expect(a.host.output()).toContain("size 1048576");
    const { b, thawed } = await freezeAndThaw(["tmp/p.py"]);
    expect(thawed.match(/Thawed/g)?.length).toBeGreaterThanOrEqual(3);
    const at = b.host.output().length;
    b.host.type("go\r");
    await wait(() => b.host.output().endsWith("\n*"), "the pipeline did not finish", b, 30_000);
    expect(b.host.output().slice(at)).toMatch(/\b200000\b/);
  }, 180_000);

  it("a stopped job stays stopped, and a background sleep keeps only what was left of it", async () => {
    await start("set -m; sleep 100 & stopped=$!; kill -STOP $stopped; sleep 2 & t=$!; start=$(date +%s%N); echo waiting; read x; wait $t; echo slept $(( ($(date +%s%N) - start) / 1000000 )); jobs -l; kill -9 $stopped", "waiting\n");
    await new Promise((r) => setTimeout(r, 1000));
    const { b } = await freezeAndThaw();
    // A while in the new system before the sleep could end on its own clock: it sleeps what was left (about 1 s), not 2 s again.
    const at = b.host.output().length, from = Date.now();
    b.host.type("\r");
    // (The whole line: the number may come in more than one write.)
    await wait(() => /slept \d+\n/.test(b.host.output().slice(at)), "the sleep did not end", b);
    const took = Date.now() - from;
    expect(took).toBeGreaterThan(300);
    expect(took).toBeLessThan(1900);
    // (The time of the script's own clocks goes on from where it was: the 2 s sleep took about 2 s for it.)
    const slept = Number(/slept (\d+)\n/.exec(b.host.output().slice(at))![1]);
    expect(slept).toBeGreaterThan(1800);
    // (`jobs -l` prints after the echo: the script has ended once the prompt is back.)
    await wait(() => b.host.output().endsWith("\n*"), "no prompt after the thawed script", b);
    expect(b.host.output().slice(at)).toMatch(/slept \d+\n\[1\]\+ +\d+ Stopped/);
  }, 60_000);

  it("a file half read goes on from its place, and a file deleted while open keeps its bytes, and its holes", async () => {
    await write(a.root, "tmp/data", "line one\nline two\nline three\n");
    await write(a.root, "tmp/gone", "the deleted file's bytes\n");
    // (Sized 3 TiB, "end" written at 1 GiB: read whole, it would take for ever.)
    await start("exec 3</tmp/data 4</tmp/gone 5>/dev/null; exec 6<>/tmp/wide; truncate -s 3T /tmp/wide; printf end | dd of=/tmp/wide bs=1M seek=1024 conv=notrunc 2>/dev/null; rm /tmp/gone /tmp/wide; read -u 3 l; echo \"first: $l\"; read x; read -u 3 l; echo \"then: $l\"; cat <&4; echo gone >&5 && echo null-ok; stat -c '%s %b' - <&6; dd bs=1M skip=1024 count=1 <&6 2>/dev/null | head -c 3; ls /tmp", "first: line one\n");
    const { b } = await freezeAndThaw(["tmp/data"]);
    const at = b.host.output().length;
    b.host.type("\r");
    await wait(() => b.host.output().endsWith("\n*"), "the script did not finish", b);
    const shown = b.host.output().slice(at);
    expect(shown).toContain("then: line two\nthe deleted file's bytes\nnull-ok\n3298534883328 128\nend");
    expect(shown).not.toContain("gone");
    expect(shown).not.toContain(".thaw-");
  }, 60_000);

  it("a file held open for writing on a /home kept in a Dropbox is sent to it at the freeze, not at a close that may never come", async () => {
    let client!: Client;
    await a.kernel.install({
      manifest: { title: "Mounter", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { client = ctx.client; return {}; },
    });
    const fsw = await client.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3");
    const dropbox = new FakeDropbox(), endpoints = { ...DROPBOX, api: "https://api.test", content: "https://content.test" };
    const cloud: CloudTree = new CloudTree({
      fetch: dropbox.fetch, cache: null, log: () => {},
      post: (m) => { if (m.op === "token-please") queueMicrotask(() => cloud.receive({ op: "token", token: "good-token", account: "dbid:fake", name: "Ann", endpoints })); },
    });
    expect((await fsw.registerAsync("keptcloud", new CloudDir(cloud, cloud.root) as never)).ok).toBe(true);
    expect((await fsw.mountAsync("/home", "keptcloud", false)).ok).toBe(true);
    try {
      await start("exec 3>/home/kept.txt; echo 'written before the freeze' >&3; echo ready; read x", "ready\n");
      // (Long past the quiet time a file waits after its last close: while it is open, nothing is sent.)
      await new Promise((r) => setTimeout(r, 1500));
      expect([...dropbox.files.keys()]).toEqual([]);
      expect(await command(a, `freeze -t 2000 /tmp/snap ${tree(a)[0]}`)).toMatch(/^Frozen: /);
      expect([...dropbox.files.values()].map((f) => [f.path, new TextDecoder().decode(f.data)])).toEqual([["/kept.txt", "written before the freeze\n"]]);
    } finally {
      cloud.close();
      await fsw.unmountAsync("/home");
      await fsw.unregisterAsync("keptcloud");
    }
  }, 60_000);

  it("an inotify instance (tail -f's) is made again with its watch: what is added to the file after the thaw is followed", async () => {
    await write(a.root, "tmp/log", "one\n");
    await start("tail -f /tmp/log & sleep 1; echo ready; read x; echo two >> /tmp/log; sleep 1; kill $!; echo done", "ready\n");
    const { b, frozen, thawed } = await freezeAndThaw(["tmp/log"]);
    expect(frozen).toMatch(/^Frozen: /);
    expect(thawed.match(/Thawed/g)?.length).toBeGreaterThanOrEqual(2);
    const at = b.host.output().length;
    b.host.type("\r");
    await wait(() => b.host.output().slice(at).includes("done\n"), "the script did not finish", b);
    expect(b.host.output().slice(at)).toMatch(/two\n[^]*done\n/);
  }, 60_000);

  it("refuses a tree that does not come to a wait, saying why, and leaves it running", async () => {
    await start("echo spinning; while :; do :; done", "spinning\n");
    const pids = tree(a);
    const said = await command(a, `freeze -t 300 /tmp/snap ${pids[0]}`);
    expect(said).toContain(`Will be started again: pid ${pids[0]} (/bin/bash): pid ${pids[0]}: it did not come to a wait in time`);
    expect(a.kernel.processes().find((p) => p.pid === pids[0])?.running).toBe(true);
    a.host.type("\x03");
    await wait(() => a.host.output().endsWith("\n*"), "the loop did not end at Ctrl-C", a);
  }, 60_000);

  it("says before anything is frozen what a tree holds that cannot be put back (a dry run)", async () => {
    await start("mkfifo /tmp/f; exec 3<>/tmp/f; echo held; read x", "held\n");
    const pids = tree(a);
    const said = await checkpointOf(a.host)!.check(pids);
    expect(said).toMatch(/^pid \d+: .* holds a descriptor that cannot be put back \(fifo\)$/);
    // (Nothing was frozen: it carries on, and the freeze itself gives the same reason.)
    expect(await command(a, `freeze -t 2000 /tmp/snap ${pids[0]}`)).toContain("cannot be put back (fifo)");
    a.host.type("\r");
    await wait(() => a.host.output().endsWith("\n*"), "the script did not go on", a);
  }, 60_000);

  it("a child that cannot be frozen is left out: the shell comes back with its variables and its other job, and sees that child end by SIGHUP", async () => {
    // (A cat built with neither Asyncify nor a list cannot be frozen: it reads a pipe that the shell and a sleep that can be also hold; another sleep can.)
    await write(a.root, "tmp/plaincat", await readFile(new URL("../../../.cache/programs/posix/cat.wasm", import.meta.url)));
    const at = await start('v=kept; chmod +x /tmp/plaincat; exec 3< <(sleep 100); /tmp/plaincat <&3 & spin=$!; sleep 100 & nap=$!; echo "ready $spin"; read x; echo "v=$v"; wait $spin; echo "spin=$?"; kill $nap; wait $nap; echo "nap=$?"', "ready ");
    await wait(() => /ready \d+\n/.test(a.host.output().slice(at)), "no pid", a);
    const spin = Number(/ready (\d+)\n/.exec(a.host.output().slice(at))![1]);
    await wait(() => a.kernel.processes().some((p) => p.pid === spin && /plaincat/.test(p.name)), "plaincat did not start", a);
    // (The dry run for a suspend's form says the same.)
    expect(await checkpointOf(a.host)!.apart(tree(a))).toEqual([[spin, `pid ${spin}: ${"its program cannot be frozen (it is built with neither Asyncify nor a wait-path list, with the C library of 4 Dec 2026 or later)"}`]]);
    const { b, frozen, thawed, pids } = await freezeAndThaw();
    a.kernel.signal(spin, 9);
    expect(frozen).toContain(`Left out: pid ${spin}: pid ${spin}: its program cannot be frozen`);
    expect(thawed).toContain(`Hung up: ${spin}`);
    expect(tree(b)).toEqual(pids.filter((p) => p !== spin));
    const bt = b.host.output().length;
    b.host.type("\r");
    await wait(() => b.host.output().endsWith("\n*"), "the thawed script did not finish", b);
    // (bash says so as of any job hung up, and `wait` gives 128 + SIGHUP.)
    expect(b.host.output().slice(bt)).toMatch(new RegExp(`v=kept\n.*line 1: +${spin} Hangup +/tmp/plaincat.*\nspin=129\nnap=143\n`));
  }, 60_000);

  it("what a tree frozen later writes into a pipe whose reader's tree was frozen first is kept: no line is lost across the thaw", async () => {
    // (The reader, cat, is frozen and described first; the writer runs on, writing a line at a time, until its own tree is
    // frozen. What it wrote meanwhile is in the pipe, and must come back with it: an X client's request written after its
    // server was frozen was lost so, and the client waited for ever for the reply.)
    const size = async (s: Stack) => (await read(s.root, "tmp/out").catch(() => new Uint8Array())).length;
    const until = async (test: () => Promise<boolean>, what: string) => {
      for (const end = Date.now() + 20_000; !(await test());) { if (Date.now() > end) throw new Error(what); await new Promise((r) => setTimeout(r, 20)); }
    };
    await write(a.root, "tmp/w.sh", "i=0; while :; do echo $i; i=$((i+1)); done\n");
    await start("/bin/bash /tmp/w.sh | /bin/cat > /tmp/out & echo ready; wait", "ready\n");
    await until(async () => (await size(a)) > 2000, "the writer did not start");
    const [root, ...below] = tree(a);
    const all = a.kernel.processes().filter((p) => p.running && below.includes(p.pid));
    const cat = all.find((p) => /cat$/.test(p.name))!.pid, writer = all.find((p) => p.ppid === root && p.pid !== cat)!.pid;
    const frozen = await command(a, `freeze -t 2000 /tmp/snap ${cat} ${writer}`);
    expect(frozen).toMatch(/^Frozen: /);
    const b = await bootStack(files);
    stacks.push(b);
    if (!(await b.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
    for (const path of ["tmp/w.sh", "tmp/snap", "tmp/out"]) await write(b.root, path, await read(a.root, path));
    const thawed = await command(b, "thaw /tmp/snap");
    expect(thawed).toContain(`Thawed: ${cat}`);
    expect(thawed).toContain(`Thawed: ${writer}`);
    const before = await size(b);
    await until(async () => (await size(b)) > before + 2000, "the pipeline did not go on after the thaw");
    b.kernel.signal(writer, 9);
    await wait(() => !b.kernel.processes().some((p) => p.running && p.pid === cat), "cat did not end", b);
    const lines = new TextDecoder().decode(await read(b.root, "tmp/out")).split("\n").slice(0, -1);
    const gap = lines.findIndex((l, i) => l !== String(i));
    expect(gap === -1 ? "none" : `line ${gap}: ${lines[gap]}`).toBe("none");
  }, 60_000);

  it("a pseudo-terminal's tree (python's pty.spawn running bash) carries on, its pseudo-terminal under its own number", async () => {
    if (!pythonBuilt) throw new Error("The Python port is not built. Run: pnpm image");
    pythonFiles(files);
    a = await shared.replace(await bootStack(files));
    if (!(await a.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
    await write(a.root, "tmp/inner.sh", 'echo start; read x; tty; echo "got [$x]"; echo end\n');
    await start(`/bin/python -c 'import pty; pty.spawn(["/bin/bash", "/tmp/inner.sh"])'`, "start");
    const { b, frozen, thawed, pids } = await freezeAndThaw(["tmp/inner.sh"]);
    expect(frozen).toMatch(/^Frozen: /);
    expect(thawed.match(/Thawed/g)?.length).toBe(pids.length);
    expect(tree(b)).toEqual(pids);
    const at = b.host.output().length;
    b.host.type("hello\r");
    await wait(() => b.host.output().slice(at).includes("end"), "the script in the pseudo-terminal did not finish", b, 20_000);
    expect(b.host.output().slice(at)).toContain("got [hello]");
    expect(b.host.output().slice(at)).toContain("/dev/pts/0");
    await wait(() => b.host.output().endsWith("\n*"), "no prompt after the thawed tree", b);
  }, 120_000);

  it("a child that cannot be frozen, of a parent with threads alone (python): left out all the same, and subprocess sees it end by SIGHUP", async () => {
    await write(a.root, "tmp/plaincat", await readFile(new URL("../../../.cache/programs/posix/cat.wasm", import.meta.url)));
    const at = await start(`chmod +x /tmp/plaincat; exec /bin/python -c 'import subprocess, threading, time
p = subprocess.Popen(["/tmp/plaincat"], stdin=subprocess.PIPE)
threading.Thread(target=time.sleep, args=(100,), daemon=True).start()
print("ready", p.pid, flush=True)
input()
print("rc", p.wait(), flush=True)'`, "ready ");
    await wait(() => /ready \d+\n/.test(a.host.output().slice(at)), "no pid", a);
    const cat = Number(/ready (\d+)\n/.exec(a.host.output().slice(at))![1]);
    const { b, frozen, thawed, pids } = await freezeAndThaw();
    a.kernel.signal(cat, 9);
    expect(frozen).toContain(`Left out: pid ${cat}: pid ${cat}: its program cannot be frozen`);
    expect(frozen).not.toContain("Will be started again");
    expect(thawed).toContain(`Hung up: ${cat}`);
    expect(tree(b)).toEqual(pids.filter((p) => p !== cat));
    const bt = b.host.output().length;
    b.host.type("\r");
    await wait(() => b.host.output().endsWith("\n*"), "the thawed python did not finish", b, 20_000);
    expect(b.host.output().slice(bt)).toContain("rc -1\n");
  }, 120_000);

  it("a sealed snapshot opens with the account's key only, and only under its own name", async () => {
    await start('echo start; read x; echo "got [$x]"', "start\n");
    const pids = tree(a);
    const key = crypto.getRandomValues(new Uint8Array(32));
    const api = checkpointOf(a.host)!;
    const held = await api.freeze([pids[0]!], { ms: 2000 });
    expect(held.exact.map((t) => t.root)).toEqual([pids[0]]);
    await held.write(api.sealed("/tmp/sealed", key, "Work/processes"));
    held.release(false);
    await wait(() => a.host.output().endsWith("\n*"), "the first stack's prompt did not come back", a);
    const sealedBytes = await read(a.root, "tmp/sealed");
    expect(new TextDecoder().decode(sealedBytes.subarray(0, 15))).toBe("OSSYS-SEALED 2\n");
    // (Nothing of the program's memory can be read in it: bash's own name is not there to be found.)
    expect(Buffer.from(sealedBytes).includes("/bin/bash")).toBe(false);
    const b = await bootStack(files);
    stacks.push(b);
    if (!(await b.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
    await write(b.root, "tmp/s.sh", await read(a.root, "tmp/s.sh"));
    await write(b.root, "tmp/sealed", sealedBytes);
    const other = checkpointOf(b.host)!;
    await expect(other.thaw(other.sealed("/tmp/sealed", crypto.getRandomValues(new Uint8Array(32)), "Work/processes"), {})).rejects.toThrow(/key/);
    await expect(other.thaw(other.sealed("/tmp/sealed", key, "Play/processes"), {})).rejects.toThrow(/key/);
    expect(b.kernel.processes().filter((p) => p.running)).toEqual([]);
    const done = await other.thaw(other.sealed("/tmp/sealed", key, "Work/processes"), {});
    expect(done.trees).toEqual([{ root: pids[0], why: "" }]);
    const at = b.host.output().length;
    b.host.type("hello\r");
    await wait(() => b.host.output().slice(at).includes("got [hello]"), "the thawed script did not go on", b);
  }, 60_000);

  it("a service's process, adopted after the thaw, has its output kept by the Services module again", async () => {
    // (Systems of their own, with the Services module: as the X service's server is, frozen and given back to it.)
    const manifest = JSON.stringify({ name: "svc", version: "1.0.0", program: "/bin/bash /tmp/svc.sh", start: "manual" });
    const script = 'echo before; while [ ! -e /tmp/go ]; do /bin/sleep 0.1; done; echo "after: out"; echo "after: err" >&2; exec /bin/sleep 1000\n';
    const system = async () => {
      const s = await bootStack(files);
      stacks.push(s);
      for (const m of ["checkpoint", "services"]) if (!(await s.kernel.load(m)).ok) throw new Error(`could not load ${m}`);
      await write(s.root, "tmp/svc.json", manifest);
      await write(s.root, "tmp/svc.sh", script);
      expect(await s.run("svload /tmp/svc.json")).toBe("");
      return s;
    };
    const one = await system();
    expect(await one.run("svstart svc")).toBe("");
    let shown = "";
    for (const until = Date.now() + 10_000; !/\| before\n/.test(shown) && Date.now() < until;) shown = await one.run("services svc");
    const pid = Number(/^svc +\S+ +running +(\d+)/m.exec(shown)?.[1]);
    expect(pid, shown).toBeGreaterThan(0);
    expect(await command(one, `freeze -t 2000 /tmp/snap ${pid}`)).toMatch(/^Frozen: /);
    const two = await system();
    await write(two.root, "tmp/snap", await read(one.root, "tmp/snap"));
    expect(await command(two, "thaw /tmp/snap")).toContain(`Thawed: ${pid}`);
    let admin!: SystemServiceAdmin;
    await two.kernel.install({
      manifest: { title: "Resumer", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:system/service-admin@0.4"] },
      init: async (ctx) => { admin = await ctx.lookup("ossys:system/service-admin@0.4"); return {}; },
    });
    expect(await admin.adoptAsync("svc", pid)).toEqual({ ok: true, value: undefined });
    // What it writes after the thaw is the service's, standard output and error alike, as for a program Services started.
    await write(two.root, "tmp/go", "");
    for (const until = Date.now() + 10_000; !shown.includes("| after: err\n") && Date.now() < until;) shown = await two.run("services svc");
    expect(shown).toMatch(new RegExp(`^svc +\\S+ +running +${pid} `, "m"));
    expect(shown).toContain("| after: out\n");
    expect(shown).toContain("| after: err\n");
  }, 90_000);
});

describe("the Sync module's objects", () => {
  it("an eventfd, timerfds, System V and POSIX queues, a set with SEM_UNDO, a named semaphore and a signalfd come back as they were; a child left out has its undo undone; the boot-time clock and its timers count the time away", async () => {
    // (The child runs a cat built with neither Asyncify nor a list, reading a pipe nobody writes: it is left out.)
    await write(a.root, "tmp/plaincat", await readFile(new URL("../../../.cache/programs/posix/cat.wasm", import.meta.url)));
    const at = await start("chmod +x /tmp/plaincat; /bin/ipcfreeze /tmp/plaincat & read x; /bin/ipcfreeze send; wait; echo end", "ready ");
    await wait(() => /ready \d+ child \d+ ids -?\d+ -?\d+ sem 1 2\n/.test(a.host.output().slice(at)), "ipcfreeze did not get ready", a);
    const [, pid, child, q, s] = /ready (\d+) child (\d+) ids (-?\d+) (-?\d+)/.exec(a.host.output().slice(at))!.map(Number);
    await wait(() => a.kernel.processes().some((p) => p.pid === child && /plaincat/.test(p.name)), "plaincat did not start", a);
    // (The dry run finds nothing it holds that cannot be kept.)
    expect(await checkpointOf(a.host)!.check(tree(a).filter((p) => p !== child))).toBe("");
    const from = Date.now();
    const { b, frozen, thawed } = await freezeAndThaw([], 2000);
    const most = Date.now() - from;
    a.kernel.signal(child!, 9);
    expect(frozen).toContain(`Left out: pid ${child}`);
    expect(frozen).not.toContain("Will be started again");
    expect(thawed).toContain(`Thawed: ${pid} (/bin/ipcfreeze)`);
    const bt = b.host.output().length;
    b.host.type("go\r");
    await wait(() => b.host.output().slice(bt).includes("end\n"), "the thawed ipcfreeze did not finish", b);
    expect(b.host.output().slice(bt).replace(/boottime ahead [^\n]*\n/, "")).toContain([
      "woken go", "eventfd 3", "monotonic expired interval 100 ms", "realtime ECANCELED then EAGAIN",
      `msg one two qnum 0 mode 640 ids ${q} ${s}`, "sem 1 0", "mq high:5 low:1 curmsgs 0 maxmsg 4", "notified", "named 1", "signalfd 12", "done",
    ].join("\n"));
    // Never frozen, the boot-time clock read as the monotonic clock; after the thaw it is ahead by the time away (at
    // least the pause, at most the whole freeze and thaw), and its timers, by a timerfd and by timer_create, nearer their end by as much.
    const [, ahead, before, fd, posix] = /boottime ahead (-?\d+) ms \((-?\d+) before\), timerfd (-?\d+) ms nearer, timer_create (-?\d+) ms nearer\n/.exec(b.host.output().slice(bt))!.map(Number);
    expect(Math.abs(before!)).toBeLessThanOrEqual(1);
    expect(ahead).toBeGreaterThanOrEqual(2000);
    expect(ahead).toBeLessThanOrEqual(most);
    expect(Math.abs(fd! - ahead!)).toBeLessThan(250);
    expect(Math.abs(posix! - ahead!)).toBeLessThan(250);
  }, 60_000);
});

describe("a process with threads frozen as a group", () => {
  it("three threads (in read, on a condition variable, computing) are frozen each at its own wait and carry on in a new system under the same ids", async () => {
    const at = a.host.output().length;
    a.host.type("/bin/threadfreeze 400000000\r");
    await wait(() => /ready \d+/.test(a.host.output().slice(at)) && (a.host.output().slice(at).match(/started \d+/g)?.length ?? 0) === 3, "threadfreeze did not start its threads", a);
    const before = a.host.output().slice(at);
    const tids = [...before.matchAll(/started (\d+)/g)].map((m) => Number(m[1])).sort((x, y) => x - y);
    const pid = Number(/ready (\d+)/.exec(before)![1]);
    const frozen = await command(a, `freeze -t 8000 /tmp/snap ${pid}`);
    expect(frozen).toMatch(/^Frozen: /);
    // (The computing thread was still at it: it came to its wait late, after the others.)
    expect(a.host.output().slice(at)).not.toContain("computer");
    await wait(() => a.host.output().endsWith("\n*"), "the first stack's prompt did not come back", a);
    const b = await bootStack(files);
    stacks.push(b);
    if (!(await b.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
    await write(b.root, "tmp/snap", await read(a.root, "tmp/snap"));
    expect(await command(b, "thaw /tmp/snap")).toContain(`Thawed: ${pid}`);
    const bt = b.host.output().length;
    b.host.type("hello\r");
    await wait(() => b.host.output().slice(bt).includes(`done ${pid}`), "the thawed threads did not finish", b, 30_000);
    const after = b.host.output().slice(bt);
    expect(after).toMatch(new RegExp(`reader (${tids.join("|")}) read \\[hello\\] \\(its own 1\\)`));
    expect(after).toMatch(new RegExp(`waiter (${tids.join("|")}) woke to \\[hello\\] \\(its own 2\\)`));
    expect(after).toMatch(new RegExp(`computer (${tids.join("|")}) summed 1400000000 \\(its own 3\\)`));
    const said = [...after.matchAll(/(?:reader|waiter|computer) (\d+)/g)].map((m) => Number(m[1])).sort((x, y) => x - y);
    expect(said).toEqual(tids);
    await wait(() => b.host.output().endsWith("\n*"), "no prompt after the thawed program", b);
  }, 120_000);

  it("threads parked on futexes with no time limit are woken by the freeze, not by a clock, and carry on after it", async () => {
    const at = a.host.output().length;
    a.host.type("/bin/threadfreeze 0\r");
    await wait(() => /computer \d+ summed 0/.test(a.host.output().slice(at)) && /ready \d+/.test(a.host.output().slice(at)), "threadfreeze did not start", a);
    const pid = Number(/ready (\d+)/.exec(a.host.output().slice(at))![1]);
    // (The first thread joins the reader and the waiter waits on its condition variable: both parked on futexes. Parked
    // threads once looked twice a second, so three freezes in a row each took up to half a second.)
    await new Promise((r) => setTimeout(r, 200));
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      expect(await command(a, `freeze -k -t 4000 /tmp/snap ${pid}`)).toMatch(/^Frozen: /);
      expect(performance.now() - t0).toBeLessThan(250);
    }
    a.host.type("again\r");
    await wait(() => a.host.output().slice(at).includes(`done ${pid}`), "threadfreeze did not carry on after the freezes", a);
    expect(a.host.output().slice(at)).toMatch(/waiter \d+ woke to \[again\]/);
  }, 60_000);

  it("libraries loaded by dlopen (one while the other thread ran, one closed) are loaded again at the thaw, each thread's thread-local values in them as they were", async () => {
    const at = a.host.output().length;
    a.host.type("/bin/dlfreeze /lib\r");
    await wait(() => /ready \d+/.test(a.host.output().slice(at)), "dlfreeze did not start", a);
    const pid = Number(/ready (\d+)/.exec(a.host.output().slice(at))![1]);
    expect(await command(a, `freeze -t 8000 /tmp/snap ${pid}`)).toMatch(/^Frozen: /);
    await wait(() => a.host.output().endsWith("\n*"), "the first stack's prompt did not come back", a);
    const b = await bootStack(files);
    stacks.push(b);
    if (!(await b.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
    await write(b.root, "tmp/snap", await read(a.root, "tmp/snap"));
    expect(await command(b, "thaw /tmp/snap")).toContain(`Thawed: ${pid}`);
    const bt = b.host.output().length;
    b.host.type("go\r");
    await wait(() => /done|FAIL/.test(b.host.output().slice(bt)) || !b.kernel.processes().some((p) => p.pid === pid && p.running), "the thawed dlfreeze did not finish", b, 30_000);
    const after = b.host.output().slice(bt);
    // (What it died of, if it did, is in the logs.)
    if (!after.includes("done")) console.log(b.host.logs.join("\n"));
    expect(after).toContain("second: lib_tls 21 late_tls 11 lib_add 5 late_add 7");
    expect(after).toContain("first: lib_tls 9 late_tls 9 other 77 other_tls 51");
    expect(after).toContain("done");
  }, 120_000);

  it("Python with a thread waiting on an Event, its first thread in a read, carries on", async () => {
    if (!pythonBuilt) throw new Error("The Python port is not built. Run: pnpm image");
    pythonFiles(files);
    a = await shared.replace(await bootStack(files));
    if (!(await a.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
    await write(a.root, "tmp/t.py", [
      "import sys, threading",
      "ev, got = threading.Event(), []",
      "def work():",
      "    ev.wait()",
      "    print('worker saw', got[0], threading.get_native_id(), flush=True)",
      "t = threading.Thread(target=work); t.start()",
      "print('ready', t.native_id, flush=True)",
      "got.append(sys.stdin.readline().strip()); ev.set(); t.join()",
      "print('done', flush=True)",
    ].join("\n") + "\n");
    const at = a.host.output().length;
    a.host.type("/bin/python /tmp/t.py\r");
    await wait(() => /ready \d+/.test(a.host.output().slice(at)), "t.py did not start", a, 30_000);
    const worker = /ready (\d+)/.exec(a.host.output().slice(at))![1];
    await write(a.root, "tmp/s.sh", "");
    const { b, frozen, thawed, pids } = await freezeAndThaw(["tmp/t.py"]);
    expect(frozen).toMatch(/^Frozen: /);
    expect(thawed).toContain(`Thawed: ${pids[0]}`);
    const bt = b.host.output().length;
    b.host.type("hello\r");
    await wait(() => b.host.output().slice(bt).includes("done"), "the thawed Python did not finish", b, 30_000);
    expect(b.host.output().slice(bt)).toContain(`worker saw hello ${worker}`);
  }, 180_000);

  it("a file the first thread opens after the thaw is that file for the other threads too, not one opened before the freeze", async () => {
    if (!pythonBuilt) throw new Error("The Python port is not built. Run: pnpm image");
    pythonFiles(files);
    a = await shared.replace(await bootStack(files));
    if (!(await a.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
    await write(a.root, "tmp/before", "opened before\n");
    await write(a.root, "tmp/after", "opened after\n");
    await write(a.root, "tmp/t.py", [
      "import os, sys, threading",
      "ev, box = threading.Event(), []",
      "def work():",
      "    ev.wait()",
      "    print('the thread read', sorted(set(os.read(fd, 100) for fd in box)), flush=True)",
      "t = threading.Thread(target=work); t.start()",
      // (Files opened and closed before the freeze: numbers the first thread gave, which those it opens after must not take.)
      "for _ in range(40): os.close(os.open('/tmp/before', os.O_RDONLY))",
      "kept = [os.open('/tmp/before', os.O_RDONLY) for _ in range(3)]",
      "print('ready', flush=True)",
      "sys.stdin.readline()",
      "box.extend(os.open('/tmp/after', os.O_RDONLY) for _ in range(60)); ev.set(); t.join()",
      "print('done', flush=True)",
    ].join("\n") + "\n");
    const at = a.host.output().length;
    a.host.type("/bin/python /tmp/t.py\r");
    await wait(() => a.host.output().slice(at).includes("ready"), "t.py did not start", a, 30_000);
    await write(a.root, "tmp/s.sh", "");
    const { b } = await freezeAndThaw(["tmp/t.py", "tmp/before", "tmp/after"]);
    const bt = b.host.output().length;
    b.host.type("\r");
    await wait(() => b.host.output().slice(bt).includes("done"), "the thawed Python did not finish", b, 30_000);
    expect(b.host.output().slice(bt)).toContain("the thread read [b'opened after\\n']");
  }, 180_000);

});

describe("what the Net module held", () => {
  it("a connected socket is reset at the thaw, a loopback connection is kept, and a socket listening inside OSSys listens again on its port", async () => {
    if (!pythonBuilt) throw new Error("The Python port is not built. Run: pnpm image");
    const relay = new FakeRelay();
    const servers = await loopbackServers();
    try {
      const net = { net: relay.port(), options: [["network.token", relay.token]] as [string, string][] };
      const sys = pythonFiles({ ...files, ...ETC });
      a = await shared.replace(await bootStack(sys, net));
      if (!(await a.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
      await write(a.root, "tmp/s.sh", "");
      await write(a.root, "tmp/n.py", [
        "import socket, sys",
        `s = socket.create_connection(("echo.test", ${servers.tcp}))`,
        "s.sendall(b'ping'); print('echoed', s.recv(10).decode(), flush=True)",
        "srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); srv.bind(('127.0.0.1', 8123)); srv.listen(4)",
        "c0 = socket.create_connection(('127.0.0.1', 8123)); d0, _ = srv.accept(); c0.sendall(b'queued')",
        "print('ready', flush=True)",
        "sys.stdin.readline()",
        "try:",
        "    s.sendall(b'again'); print('received', s.recv(10), flush=True)",
        "except OSError as e:",
        "    print('reset:', type(e).__name__, flush=True)",
        "print('kept', d0.recv(10).decode(), flush=True)",
        "c = socket.create_connection(('127.0.0.1', 8123)); c.sendall(b'hi')",
        "d, _ = srv.accept(); print('accepted', d.recv(10).decode(), flush=True)",
      ].join("\n") + "\n");
      const at = a.host.output().length;
      a.host.type("/bin/python /tmp/n.py\r");
      await wait(() => a.host.output().slice(at).includes("ready"), "n.py did not start", a, 30_000);
      expect(a.host.output().slice(at)).toContain("echoed ping");
      const pid = tree(a)[0]!;
      expect(await command(a, `freeze -t 3000 /tmp/snap ${pid}`)).toMatch(/^Frozen: /);
      await wait(() => a.host.output().endsWith("\n*"), "the first stack's prompt did not come back", a);
      const b = await bootStack(sys, net);
      stacks.push(b);
      if (!(await b.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
      for (const path of ["tmp/n.py", "tmp/snap"]) await write(b.root, path, await read(a.root, path));
      expect(await command(b, "thaw /tmp/snap")).toContain(`Thawed: ${pid}`);
      const bt = b.host.output().length;
      b.host.type("\r");
      await wait(() => b.host.output().slice(bt).includes("accepted"), "the thawed program did not go on", b, 30_000);
      expect(b.host.output().slice(bt)).toContain("reset: ConnectionResetError");
      expect(b.host.output().slice(bt)).toContain("accepted hi");
      // (A loopback connection both of whose ends it held is kept, with what was waiting in it.)
      expect(b.host.output().slice(bt)).toContain("kept queued");
    } finally {
      relay.kill();
      await servers.close();
    }
  }, 180_000);
});

describe("a desktop program frozen in an interface call", () => {
  it("waiting in the Wimp's poll, it is frozen there and carries on in a new system with its icon and what it held; at a wait its list does not name, it is refused, saying why", async () => {
    if (!(await a.kernel.load("wimp")).ok) throw new Error("could not load the Wimp");
    const at = a.host.output().length;
    a.host.type("/bin/freezetest\r");
    await wait(() => /ready \d+/.test(a.host.output().slice(at)), "freezetest did not start", a);
    const icon = Number(/ready (\d+)/.exec(a.host.output().slice(at))![1]);
    a.host.user({ type: "icon-click", id: icon, button: 1 });
    await wait(() => a.host.output().slice(at).includes(`click 1 ${icon}`), "no first click", a);
    const pid = tree(a)[0]!;
    // In a sleep of its own, which its wait-path list does not name: refused at once, with the reason.
    a.host.user({ type: "icon-click", id: icon, button: 2 });
    await wait(() => a.host.output().slice(at).includes("stalling"), "no stall", a);
    const from = Date.now();
    const refused = await command(a, `freeze -t 5000 /tmp/snap ${pid}`);
    expect(refused).toMatch(new RegExp(`Will be started again: pid ${pid} .*it was at a wait its wait-path list does not name`));
    expect(Date.now() - from).toBeLessThan(4000);
    // Back in the Wimp's poll: frozen there (the call answers "signalled"), and thawed in another system.
    await new Promise((r) => setTimeout(r, 1500));
    const frozen = await command(a, `freeze -t 2000 /tmp/snap ${pid}`);
    expect(frozen).toMatch(/^Frozen: /);
    await wait(() => a.host.output().endsWith("\n*"), "the first stack's prompt did not come back", a);
    const b = await bootStack(files);
    stacks.push(b);
    for (const m of ["checkpoint", "wimp"]) if (!(await b.kernel.load(m)).ok) throw new Error(`could not load ${m}`);
    await write(b.root, "tmp/snap", await read(a.root, "tmp/snap"));
    const thawed = await command(b, "thaw /tmp/snap");
    expect(thawed).toContain(`Thawed: ${pid}`);
    // Its icon is made again under its number, and its click count goes on.
    expect(b.host.displayed).toContainEqual(expect.objectContaining({ type: "icon-thawed", id: icon }));
    const bt = b.host.output().length;
    b.host.user({ type: "icon-click", id: icon, button: 1 });
    await wait(() => b.host.output().slice(bt).includes(`click 2 ${icon}`), "the thawed program did not go on", b);
    b.host.user({ type: "icon-click", id: icon, button: 3 });
    await wait(() => b.host.output().endsWith("\n*"), "no prompt after the thawed program", b);
  }, 60_000);

  // Python's and QuickJS's runtimes take route b too: the same program in each, frozen in the Wimp's poll.
  it("a Python program and a QuickJS program, each waiting in the Wimp's poll, carry on in a new system with their icons and counts", async () => {
    if (!pythonBuilt) throw new Error("The Python port is not built. Run: pnpm image");
    pythonFiles(files);
    files["bin/qjs"] = new URL("bin/qjs", out);
    a = await shared.replace(await bootStack(files));
    for (const m of ["checkpoint", "wimp"]) if (!(await a.kernel.load(m)).ok) throw new Error(`could not load ${m}`);
    await write(a.root, "tmp/count.py", [
      "from ossys import wimp",
      "icon = wimp.create_icon('Freeze', '!edit')",
      "print('ready', icon.id(), flush=True)",
      "clicks = 0",
      "while True:",
      "    e = wimp.poll()",
      "    if e['kind'] != 'icon-click': continue",
      "    if e['button'] > 2: break",
      "    clicks += 1",
      "    print('click', clicks, e['target'], flush=True)",
    ].join("\n") + "\n");
    await write(a.root, "tmp/count.js", [
      'import * as wimp from "ossys/wimp";',
      'const icon = wimp.createIcon("Freeze", "!edit");',
      "console.log(`ready ${icon.id()}`);",
      "let clicks = 0;",
      // (With a timeout, which a call made again after a freeze shortens by what it had waited.)
      "for (;;) { const e = wimp.poll(60000); if (e.kind !== \"icon-click\") continue; if (e.button > 2) break; console.log(`click ${++clicks} ${e.target}`); }",
    ].join("\n") + "\n");
    for (const program of ["/bin/python /tmp/count.py", "/bin/qjs /tmp/count.js"]) {
      const at = a.host.output().length;
      a.host.type(`${program}\r`);
      await wait(() => /ready \d+/.test(a.host.output().slice(at)), `${program} did not start`, a, 30_000);
      const icon = Number(/ready (\d+)/.exec(a.host.output().slice(at))![1]);
      a.host.user({ type: "icon-click", id: icon, button: 1 });
      await wait(() => a.host.output().slice(at).includes(`click 1 ${icon}`), `${program}: no first click`, a);
      const pid = tree(a)[0]!;
      const frozen = await command(a, `freeze -t 2000 /tmp/snap ${pid}`);
      expect(frozen, program).toMatch(/^Frozen: /);
      await wait(() => a.host.output().endsWith("\n*"), "the first stack's prompt did not come back", a);
      const b = await bootStack(files);
      stacks.push(b);
      for (const m of ["checkpoint", "wimp"]) if (!(await b.kernel.load(m)).ok) throw new Error(`could not load ${m}`);
      await write(b.root, "tmp/snap", await read(a.root, "tmp/snap"));
      const thawed = await command(b, "thaw /tmp/snap");
      expect(thawed, program).toContain(`Thawed: ${pid}`);
      expect(b.host.displayed).toContainEqual(expect.objectContaining({ type: "icon-thawed", id: icon }));
      const bt = b.host.output().length;
      b.host.user({ type: "icon-click", id: icon, button: 1 });
      await wait(() => b.host.output().slice(bt).includes(`click 2 ${icon}`), `${program}: the thawed program did not go on`, b);
      b.host.user({ type: "icon-click", id: icon, button: 3 });
      await wait(() => b.host.output().endsWith("\n*"), `${program}: no prompt after the thawed program`, b);
    }
  }, 180_000);

  // Pixel surfaces: made again under their tokens with their pixels, the window attached to its own again.
  it("a Python program drawing in a pixel surface carries on with its picture, and what it presents next reaches the window", async () => {
    if (!pythonBuilt) throw new Error("The Python port is not built. Run: pnpm image");
    pythonFiles(files);
    a = await shared.replace(await bootStack(files));
    for (const m of ["checkpoint", "wimp"]) if (!(await a.kernel.load(m)).ok) throw new Error(`could not load ${m}`);
    await write(a.root, "tmp/draw.py", [
      "from ossys import wimp",
      "win = wimp.create_canvas('Draw', 16, 16)",
      "s = wimp.Surface(win, 16, 16)",
      "s.fill((255, 0, 0)); s.present()",
      "icon = wimp.create_icon('Draw', '!edit')",
      "print('ready', icon.id(), win.id(), flush=True)",
      "while True:",
      "    e = wimp.poll()",
      "    if e['kind'] != 'icon-click': continue",
      "    if e['button'] > 2: break",
      "    s.fill((0, 255, 0), 0, 0, 4, 16); s.present()",
      "    print('drew', flush=True)",
    ].join("\n") + "\n");
    const at = a.host.output().length;
    a.host.type("/bin/python /tmp/draw.py\r");
    await wait(() => /ready \d+ \d+/.test(a.host.output().slice(at)), "draw.py did not start", a, 30_000);
    const [, icon, win] = /ready (\d+) (\d+)/.exec(a.host.output().slice(at))!.map(Number);
    const pid = tree(a)[0]!;
    const frozen = await command(a, `freeze -t 2000 /tmp/snap ${pid}`);
    expect(frozen).toMatch(/^Frozen: /);
    await wait(() => a.host.output().endsWith("\n*"), "the first stack's prompt did not come back", a);
    const b = await bootStack(files);
    stacks.push(b);
    for (const m of ["checkpoint", "wimp"]) if (!(await b.kernel.load(m)).ok) throw new Error(`could not load ${m}`);
    await write(b.root, "tmp/snap", await read(a.root, "tmp/snap"));
    expect(await command(b, "thaw /tmp/snap")).toContain(`Thawed: ${pid}`);
    // Its window is made again and attached to the surface made again, whose pixels are the red it presented.
    type Attach = { type: string; id: number; buffer?: SharedArrayBuffer | null };
    const attached = () => b.host.displayed.find((c) => c.type === "surface-attach" && (c as Attach).id === win && (c as Attach).buffer) as Attach | undefined;
    await wait(() => attached() !== undefined, "the window was not attached to its surface again", b);
    const pixel = (x: number) => new Uint32Array(attached()!.buffer!, 1024, 256)[x]! >>> 0;
    expect(pixel(0)).toBe(0xff0000ff);
    const bt = b.host.output().length;
    b.host.user({ type: "icon-click", id: icon!, button: 1 });
    await wait(() => b.host.output().slice(bt).includes("drew"), "the thawed program did not go on", b);
    expect([pixel(0), pixel(7)]).toEqual([0xff00ff00, 0xff0000ff]);
    b.host.user({ type: "icon-click", id: icon!, button: 3 });
    await wait(() => b.host.output().endsWith("\n*"), "no prompt after the thawed program", b);
  }, 180_000);
});

describe("sound", () => {
  it("a Python program's open sound stream is opened again at the thaw, at its rate, and what it writes next is played", async () => {
    if (!pythonBuilt) throw new Error("The Python port is not built. Run: pnpm image");
    pythonFiles(files);
    const before = new FakeAudio("running"), after = new FakeAudio("running");
    try {
      before.run(20);
      a = await shared.replace(await bootStack(files, {}, { audio: before }));
      if (!(await a.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
      await write(a.root, "tmp/t.py", [
        "import array, sys",
        "from ossys import audio",
        "s = audio.Stream(rate=8000, channels=2, format=\"f32le\")",
        "s.write(array.array(\"f\", [0.5, -0.5] * 400)); s.drain()",
        "print('ready', flush=True)",
        "sys.stdin.readline()",
        "s.write(array.array(\"f\", [0.25, -0.25] * 400)); s.drain()",
        "print('played', s.info()['channels'], s.info()['format'], flush=True)",
      ].join("\n") + "\n");
      const at = a.host.output().length;
      a.host.type("/bin/python /tmp/t.py\r");
      await wait(() => a.host.output().slice(at).includes("ready"), "t.py did not start", a, 30_000);
      const pids = tree(a);
      expect(await command(a, `freeze -t 4000 /tmp/snap ${pids[0]}`)).toMatch(/^Frozen: /);
      after.run(20);
      const b = await bootStack(files, {}, { audio: after });
      stacks.push(b);
      if (!(await b.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
      for (const path of ["tmp/t.py", "tmp/snap"]) await write(b.root, path, await read(a.root, path));
      expect(await command(b, "thaw /tmp/snap")).toContain(`Thawed: ${pids[0]}`);
      const bt = b.host.output().length;
      b.host.type("go\r");
      await wait(() => b.host.output().slice(bt).includes("played"), "the thawed program did not play", b, 30_000);
      expect(b.host.output().slice(bt)).toContain("played 2 f32le");
      // (The new system's audio was asked for a stream like the old one, and played what came after the thaw.)
      const streams = [...after.streams.values(), ...after.gone];
      expect(streams.some((x) => x.ring.rate === 8000 && x.ring.channels === 2 && x.played.slice(0, 2).join() === "0.25,-0.25")).toBe(true);
    } finally { before.stop(); after.stop(); }
  }, 180_000);
});

describe("X: the server and its clients frozen as one tree", () => {
  const x11 = new URL("../../../.cache/ports/x11/root/", import.meta.url);
  /** What the image carries of X (/usr from the staged tree) and its /etc, into a stack. */
  async function withX(s: Stack): Promise<void> {
    const copy = async (from: string, to: string): Promise<void> => {
      await s.root.createDirAtAsync(to, 0o755).catch(() => {});
      for (const name of readdirSync(from)) {
        const p = `${from}/${name}`, st = lstatSync(p);
        if (st.isSymbolicLink()) await s.root.symlinkAtAsync(readlinkSync(p), `${to}/${name}`);
        else if (st.isDirectory()) await copy(p, `${to}/${name}`);
        else if (st.isFile()) await install(s, `${to}/${name}`, readFileSync(p), st.mode & 0o111 ? 0o755 : 0o644);
      }
    };
    await copy(new URL("usr", x11).pathname, "usr");
    // (And xplanet, with its data, from the ports' tree.)
    await install(s, "usr/bin/xplanet", readFileSync(new URL("usr/bin/xplanet", out)), 0o755);
    await copy(new URL("usr/share/xplanet", out).pathname, "usr/share/xplanet");
    const etc = new URL("../../image/root/etc/", import.meta.url);
    for (const d of ["etc", "run"]) await s.root.createDirAtAsync(d, 0o755).catch(() => {});
    for (const f of readdirSync(etc)) if (lstatSync(new URL(f, etc)).isFile()) await install(s, `etc/${f}`, readFileSync(new URL(f, etc)), 0o644);
    // (The first system may have the Wimp already, from the tests before.)
    for (const m of ["checkpoint", "wimp"]) if (!(await s.kernel.load(m)).ok && s !== a) throw new Error(`could not load ${m}`);
  }
  const scripts = {
    "tmp/s.sh": [
      "export XSTART_DISPLAY=:1 DISPLAY=:1",
      "/usr/bin/xstart /usr/bin/xterm -T before -e /bin/bash /tmp/in.sh &",
      "until [[ $(/usr/bin/xwininfo -root -tree 2>/dev/null) == *'\"before\"'* ]]; do sleep 0.2; done",
      // (And xclock, a plain client with a wait-path list: redrawn each second, it ends if its connection does.)
      "/usr/bin/xclock -update 1 &",
      "until [[ $(/usr/bin/xwininfo -root -tree 2>/dev/null) == *'\"xclock\"'* ]]; do sleep 0.2; done",
      // (And xplanet, built with threads and -ossys-sjlj, its list given after the link: drawn once, then waiting.)
      "/usr/bin/xplanet -window -wait 30 -geometry 160x160 -window_title planet &",
      "until [[ $(/usr/bin/xwininfo -root -tree 2>/dev/null) == *'\"planet\"'* ]]; do sleep 0.2; done",
      "sleep 2",
      "echo ready",
      "read line",
      "touch /tmp/go",
      "for i in $(seq 100); do [[ $(/usr/bin/xwininfo -root -tree 2>&1) =~ thawed-[0-9]+ ]] && break; sleep 0.2; done",
      "echo \"x-said ${BASH_REMATCH[0]:-nothing}\"",
    ].join("\n") + "\n",
    // (In the xterm: once told, it sets the window's title, which the server must take from it and the next client see.
    // It looks for the word with read's timeout, not a sleep: a short child ending during a freeze has the tree refused.)
    "tmp/in.sh": "while [ ! -f /tmp/go ]; do read -t 0.2 _; done\nprintf '\\033]2;thawed-%s\\007' \"$$\"\nexec sleep 100\n",
  };

  it("Xossys (by its wait-path list), an xterm with its shell, xclock and xplanet come back in a new system: the connections kept, the window's title set after the thaw seen by a new client", async () => {
    if (!existsSync(new URL("usr/bin/Xossys", x11))) throw new Error("X is not built. Run: toolchains/ports/xossys/build-all.sh");
    await withX(a);
    const plain: number[] = []; // (xclock's and xplanet's pids)
    const stopA = page(a);
    try {
      for (const [path, text] of Object.entries(scripts)) await write(a.root, path, text);
      const at = a.host.output().length;
      a.host.type("/bin/bash /tmp/s.sh\r");
      await wait(() => a.host.output().slice(at).includes("ready"), "the xterm's window did not come", a, 60_000);
      const pids = tree(a);
      // (bash running the script, xstart, Xossys, the xterm and the shell in its pseudo-terminal.)
      const procs = a.kernel.processes().filter((p) => pids.includes(p.pid));
      expect(procs.map((p) => p.name).join(" ")).toMatch(/Xossys.*xterm|xterm.*Xossys/);
      for (const name of [/xclock$/, /xplanet$/]) plain.push(procs.find((p) => name.test(p.name))!.pid);
      // The xterm without its server: its connection would be reset, which ends it, so it is started again, saying why.
      const xterm = procs.find((p) => /xterm$/.test(p.name))!.pid;
      expect(await command(a, `freeze -t 4000 /tmp/alone ${xterm}`)).toMatch(new RegExp(`pid ${xterm}: it is connected to the X server \\(pid \\d+\\), which is not frozen with it`));
      const frozen = await command(a, `freeze -t 4000 /tmp/snap ${pids[0]}`);
      expect(frozen).toMatch(/^Frozen: /);
      await wait(() => a.host.output().endsWith("\n*"), "the first stack's prompt did not come back", a);
    } finally { stopA(); }
    const b = await bootStack(files);
    stacks.push(b);
    await withX(b);
    const stopB = page(b);
    try {
      for (const [path, text] of Object.entries(scripts)) await write(b.root, path, text);
      // (A session carries /tmp and /run, memory volumes: here the server's log, open in it, and the socket's directory.)
      await write(b.root, "tmp/snap", await read(a.root, "tmp/snap"));
      await write(b.root, "run/Xossys.1.log", await read(a.root, "run/Xossys.1.log"));
      await b.root.createDirAtAsync("tmp/.X11-unix", 0o1777).catch(() => {});
      const thawed = await command(b, "thaw /tmp/snap");
      expect(thawed).toContain("Thawed:");
      expect(thawed).not.toContain("Not thawed");
      const bt = b.host.output().length;
      b.host.type("go\r");
      await wait(() => /x-said \S+/.test(b.host.output().slice(bt)), "the thawed script did not go on", b, 60_000);
      const said = /x-said (\S+)/.exec(b.host.output().slice(bt))![1]!;
      expect(said).toMatch(/^thawed-\d+$/);
      for (const pid of plain) expect(b.kernel.processes().find((p) => p.pid === pid)?.running).toBe(true);
      expect(b.host.displayed.some((c) => c.type === "window-title" && (c as { title: string }).title === said)).toBe(true);
    } finally { stopB(); }
  }, 240_000);
});

// Ports built with threads, -ossys-sjlj or exceptions, given a wait-path list after the link
// (packages/cli/src/freeze-build.ts): each is frozen as it draws and plays, and in a new system draws on.
describe("ports with a wait-path list made after the link", () => {
  it("a freeze at a call made inside a catch body is refused: the calls are read from the section ossys.caught", () => {
    // (A module of no code with the section: offsets 0x29 and 0x29 + 300, as differences in LEB128.)
    const name = [..."ossys.caught"].map((c) => c.charCodeAt(0)), body = [name.length, ...name, 0x29, 0xac, 0x02];
    const calls = caughtCalls(new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0, body.length, ...body])));
    expect([...calls!]).toEqual([0x29, 0x29 + 300]);
    expect(inCatch("Error\n    at f (x.js:1:2)\n    at wasm://wasm/1:wasm-function[1]:0x155\n    at wasm://wasm/1:wasm-function[7]:0x10", calls!)).toBe(true);
    expect(inCatch("Error\n    at wasm://wasm/1:wasm-function[1]:0x29a\n", calls!)).toBe(false);
    expect(caughtCalls(new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])))).toBeNull();
  });

  const games = new URL("apps/Games/", out);
  // (Each with what it needs, the command that starts it, and whether it draws all the time. The components' programs,
  // Doom, LinCity-NG, WebDog and the PDF viewer among them, are their components' tests: components/<name>/tests.)
  const programs: [name: string, files: Record<string, URL>, line: string, moving?: boolean, script?: string][] = [
    ["Scrapyard", { "bin/scrapyard": new URL("!Scrapyard/!RunImage", games) }, "/bin/scrapyard"],
    ["Mechanism", { "bin/mechanism": new URL("!Mechanism/!RunImage", games), "usr/share/fonts/dejavu/DejaVuSans.ttf": new URL("!Mechanism/fonts/DejaVuSans.ttf", games), "usr/share/fonts/dejavu/DejaVuSans-Bold.ttf": new URL("!Mechanism/fonts/DejaVuSans-Bold.ttf", games) }, "/bin/mechanism"],
    // (ffplay, playing a film ffmpeg makes first, which the second system is given too, as a session's /tmp is.)
    ["ffplay", { "bin/ffmpeg": new URL("usr/bin/ffmpeg", out), "bin/ffplay": new URL("usr/bin/ffmpeg", out) }, "/bin/bash /tmp/run.sh", true,
      "/bin/ffmpeg -loglevel error -f lavfi -i testsrc=duration=20:size=160x120:rate=10 -f lavfi -i sine=duration=20 -c:v mpeg4 -c:a libvorbis /tmp/a.mkv && exec /bin/ffplay -loop 0 /tmp/a.mkv\n"],
  ];
  for (const [name, more, line, moving = true, script] of programs) drawsOn(name, more, line, moving, script);
});

// Programs that stay open at a terminal (less, top and watch without threads), given a wait-path list after the link
// (packages/cli/src/freeze-build.ts), each in a pseudo-terminal (python's pty.spawn), frozen and thawed in a new system.
describe("plain programs that stay open, with a wait-path list", () => {
  // (Each with its command, what it shows once started, what is typed after the thaw and what that shows; and what is
  // typed before the freeze, with what that shows, for state the thawed program must still have.)
  const programs: [name: string, line: string, ready: RegExp, type: string, after: RegExp, before?: [string, RegExp]][] = [
    ["less", "/usr/bin/less /tmp/lines", /line 1\b/, "G", /line 500\b/],
    // (top and watch send only what changed on the screen: top's clock, the new word of the file watch shows.)
    ["top", "/usr/bin/top -d 1", /PID +USER/, "", /top - \d\d:\d\d:\d\d/],
    ["watch", "/usr/bin/watch -n 1 /bin/cat /tmp/said", /Every 1\.0s/, "", /after/],
    // (gnuplot and calc at their prompts are ossys-lgpl's tests: components/ossys-lgpl/tests/checkpoint.test.ts.)
    // (lua at its prompt, -ossys-sjlj, its prompt read outside lua_pcall: a variable and a function kept.)
    ["lua", "/usr/bin/lua", /> /, "print(f(2))\r", /\b42\b/, ["x = 40\rfunction f(a) return a + x end\rprint(f(1))\r", /\b41\b/]],
  ];
  for (const [name, line, ready, type, after, before] of programs) carriesOnAtTerminal(name, line, ready, type, after, before);
});

// A process's memory kept as one byte a page (zero, as its program's own data, or stored) and the snapshot gzipped:
// each memory a thaw gives the personality must be, byte for byte, what the freeze handed over. A module of the test's
// own, given the kernel's hooks, watches both and freezes and thaws through the Checkpoint module's own code.
describe("each frozen memory comes back byte for byte", () => {
  type Hooks = NonNullable<Parameters<ModuleDefinition["init"]>[0]["checkpoint"]>;
  type Ctx = Parameters<ModuleDefinition["init"]>[0];
  /** A module of the test's that has the hooks, wrapped to keep a copy of each memory handed over, by pid. */
  async function watcher(s: Stack): Promise<{ ctx: Ctx; hooks: Hooks; memories: Map<number, Uint8Array> }> {
    let got!: { ctx: Ctx; hooks: Hooks };
    const memories = new Map<number, Uint8Array>();
    const r = await s.kernel.install({
      manifest: { title: "Watcher", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", checkpoint: true, exports: [], imports: ["ossys:kernel/process@0.2", "ossys:kernel/modules@0.2", "ossys:fs/fileswitch@0.3"] },
      init: (ctx) => { got = { ctx, hooks: ctx.checkpoint! }; return {}; },
    });
    if (!r.ok) throw new Error(`could not install the watcher: ${r.error}`);
    const hooks: Hooks = {
      ...got.hooks,
      freeze: async (pid, ms) => {
        const f = await got.hooks.freeze(pid, ms);
        if (f.ok) memories.set(pid, new Uint8Array(f.value.image.memory.slice(0)));
        // (Its program is read by its path at the thaw, as the image's are, rather than carried: both systems have it.)
        if (f.ok) delete f.value.program;
        return f;
      },
      thaw: (p) => { memories.set(p.state.pid, new Uint8Array(p.image.memory.slice(0))); return got.hooks.thaw(p); },
    };
    return { ctx: got.ctx, hooks, memories };
  }
  const edit = new URL("../../../.cache/apps/!Edit/", import.meta.url), editRes = new URL("../../apps/!Edit/", import.meta.url);
  const spam = new URL("../../../.cache/programs/posix/lib/", import.meta.url);
  /**
   * Each: what it is, the program (in `files`) for the sizes, the command, what it shows once ready, what is typed after
   * the thaw and what that shows; and whether it ends then (else it must still be running).
   */
  const cases: [name: string, program: string, line: string, ready: RegExp, type: string, after: RegExp, ends?: boolean][] = [
    ["bash at a prompt", "bin/bash", "/bin/bash --norc -i", /\$ $/, "echo $((6 * 7))\r", /\n42\r?\n/],
    ["Python with imports and live objects", "bin/python", "/bin/python /tmp/live.py", /ready\n/, "go\r", /live 3 \['a', 'b'\] 1234567891011121314151617181920 \{"k": \[1, 2\]\}/],
    // (Its threads joined, it ends as soon as it has said so: "done" is the whole of it carrying on.)
    ["a program with threads", "bin/threadfreeze", "/bin/threadfreeze 0", /ready \d+/, "hello\r", /reader \d+ read \[hello\][^]*\ndone \d+\n/, true],
    ["a dynamically linked program (Python with an extension module loaded)", "bin/python", "/bin/python /tmp/dl.py", /ready 42\n/, "go\r", /dl 5\n/],
    ["a desktop program (Edit)", "apps/!Edit/!RunImage", "/apps/!Edit/!RunImage /tmp/e.txt", /^/, "", /^/],
    ["a program whose memory has grown well past its start", "bin/python", "/bin/python /tmp/grown.py", /grown\n/, "go\r", /sum 7999998000000/],
  ];
  const scripts: Record<string, string> = {
    "tmp/live.py": [
      "import collections, decimal, json, re",
      "q = collections.deque(['a', 'b']); n = decimal.Decimal(''.join(str(i) for i in range(1, 21))); d = json.loads('{\"k\": [1, 2]}')",
      "pat = re.compile(r'(\\d+)')",
      "print('ready', flush=True)",
      "input()",
      "print('live', len(pat.findall('1 2 3')), list(q), n, json.dumps(d), flush=True)",
    ].join("\n") + "\n",
    "tmp/dl.py": "import spam\nprint('ready', spam.answer, flush=True)\ninput()\nprint('dl', spam.add(2, 3), flush=True)\n",
    "tmp/grown.py": "big = list(range(4_000_000))\nprint('grown', flush=True)\ninput()\nprint('sum', sum(big), flush=True)\n",
    "tmp/e.txt": "Some text for Edit\n",
  };
  // (Two systems for them all, the second given what the first had: as a session's memory volumes are.)
  // (Each tidied after every test, and booted again after one that failed.)
  let one: Stack, two: Stack, w1: Awaited<ReturnType<typeof watcher>>, w2: Awaited<ReturnType<typeof watcher>>, sys: Record<string, URL>;
  const system = (watched: (w: Awaited<ReturnType<typeof watcher>>) => void) => new SharedStack(async () => {
    const s = await bootStack(sys);
    for (const m of ["checkpoint", "wimp"]) if (!(await s.kernel.load(m)).ok) throw new Error(`could not load ${m}`);
    for (const [path, text] of Object.entries(scripts)) await write(s.root, path, text);
    watched(await watcher(s));
    return s;
  });
  const first = system((w) => { w1 = w; }), second = system((w) => { w2 = w; });
  beforeAll(async () => {
    if (!pythonBuilt) throw new Error("The Python port is not built. Run: pnpm image");
    const version = pythonLib.replace(/^usr\/lib\/python/, ""), ext = `spam.cpython-${version.replace(".", "")}.so`;
    if (!existsSync(new URL(ext, spam))) throw new Error("The extension module is not built: run dl.test.ts first");
    sys = pythonFiles({ ...files, "bin/qjs": new URL("bin/qjs", out), "apps/!Edit/!RunImage": new URL("!RunImage", edit), "apps/!Edit/Res": new URL("Res", editRes), [`${pythonLib}/site-packages/${ext}`]: new URL(ext, spam) });
    [one, two] = await Promise.all([first.start(), second.start()]);
  }, 120_000);
  afterEach(async ({ task }) => {
    const failed = task.result?.state === "fail";
    [one, two] = await Promise.all([first.tidy(failed), second.tidy(failed)]);
  }, 120_000);
  it.each(cases)("%s", async (name, program, line, ready, type, after, ends) => {
    const at = one.host.output().length, shown = one.host.displayed.length;
    one.host.type(`${line}\r`);
    if (name.includes("Edit")) await wait(() => one.host.displayed.slice(shown).some((c) => c.type === "window-open"), "Edit's window did not open", one, 30_000);
    else await wait(() => ready.test(one.host.output().slice(at)), `${name}: not ready`, one, 60_000);
    await new Promise((r) => setTimeout(r, 1000));
    const pids = tree(one);
    w1.memories.clear();
    w2.memories.clear();
    const held = await freeze(w1.ctx, w1.hooks, [pids[0]!], { ms: 4000 });
    expect(held.again, name).toEqual([]);
    const snap: { bytes: Uint8Array } = { bytes: new Uint8Array() };
    const size = await held.write({ write: async (b) => { snap.bytes = b; }, read: async () => snap.bytes });
    held.release(false);
    await wait(() => one.host.output().endsWith("\n*"), "the first system's prompt did not come back", one);
    const frozen = new Map(w1.memories);
    const thawedFrom = two.host.displayed.length;
    const done = await thaw(w2.ctx, w2.hooks, { write: async () => {}, read: async () => snap.bytes }, {});
    expect(done.trees.map((t) => t.why), name).toEqual([""]);
    // Every memory as it was handed over at the freeze, byte for byte.
    expect([...w2.memories.keys()].sort()).toEqual([...frozen.keys()].sort());
    for (const [pid, m] of frozen) expect(Buffer.compare(Buffer.from(w2.memories.get(pid)!), Buffer.from(m)), `${name}: pid ${pid}'s memory`).toBe(0);
    // (What was kept, for the record: the memory, its pages not all zero (as before), those as the program's own data, and the snapshot's size.)
    const main = frozen.get(pids.at(-1)!)!;
    const kept = await keep(main.buffer, reference(readFileSync(sys[program]!)));
    const nonzero = kept.kinds.filter((k) => k !== ZERO).length, own = kept.kinds.filter((k) => k === PROGRAM).length;
    console.log(`${name}: memory ${main.length} bytes, ${nonzero} pages not zero, ${own} as the program's own data, snapshot ${size} bytes`);
    if (program === "bin/python") expect(own, `${name}: no page was the program's own data`).toBeGreaterThan(0);
    if (name.includes("grown")) expect(main.length).toBeGreaterThan(64 << 20);
    if (name.includes("Edit")) expect(two.host.displayed.slice(thawedFrom)).toContainEqual(expect.objectContaining({ type: "window-thawed" }));
    // And it carries on.
    const bt = two.host.output().length;
    if (type) two.host.type(type);
    await wait(() => after.test(two.host.output().slice(bt)), `${name}: the thawed program did not go on`, two, 30_000);
    if (!ends) expect(two.kernel.processes().find((p) => p.pid === pids.at(-1))?.running).toBe(true);
  }, 240_000);

  it("a checkpoint the same as the last written to its file is not written again; a change, or the file deleted or replaced, has it written", async () => {
    await write(one.root, "tmp/vars.py", "import sys\nprint('ready', flush=True)\nfor line in sys.stdin:\n    exec(line)\n    print('done', flush=True)\n");
    const at = one.host.output().length;
    one.host.type("/bin/python /tmp/vars.py\r");
    await wait(() => one.host.output().slice(at).includes("ready\n"), "not ready", one, 60_000);
    await new Promise((r) => setTimeout(r, 1000));
    const api = checkpointOf(one.host)!, root = tree(one)[0]!, key = new Uint8Array(32).fill(5);
    const stood = async () => { const s = await one.root.statAtAsync("tmp/kept"); return s.ok ? `${s.value.ino} ${s.value.mtimeNs}` : "none"; };
    // (As a checkpoint is: the processes carry on as soon as all is taken, whether it is then written or not.)
    const checkpoint = async () => {
      const held = await api.freeze([root], { ms: 4000 });
      expect(held.again).toEqual([]);
      let carried = false;
      const size = await held.write(api.sealed("/tmp/kept", key, "T/processes"), () => { carried = true; held.release(true); }, true);
      expect(carried).toBe(true);
      return size;
    };
    const typed = async (line: string) => { const n = one.host.output().length; one.host.type(`${line}\r`); await wait(() => one.host.output().slice(n).includes("done\n"), `${line}: not done`, one); };
    expect(await checkpoint()).toBeGreaterThan(0);
    const first = await read(one.root, "tmp/kept"), was = await stood();
    await new Promise((r) => setTimeout(r, 300));
    expect(await checkpoint()).toBe(0);
    expect(await stood()).toBe(was);
    expect(Buffer.compare(await read(one.root, "tmp/kept"), first)).toBe(0);
    // A variable set in the running Python: written, and then not again.
    await typed("x = 42");
    expect(await checkpoint()).toBeGreaterThan(0);
    expect(await stood()).not.toBe(was);
    expect(await checkpoint()).toBe(0);
    // The file deleted, or replaced (as by another browser): written whole again, though nothing changed.
    await one.root.unlinkAtAsync("tmp/kept");
    expect(await checkpoint()).toBeGreaterThan(0);
    await write(one.root, "tmp/kept", "another browser's");
    expect(await checkpoint()).toBeGreaterThan(0);
    expect(await checkpoint()).toBe(0);
    one.host.type("raise SystemExit\r");
    await wait(() => one.host.output().endsWith("\n*"), "the script did not end", one);
  }, 120_000);

  it("a Python program and a QuickJS program waiting in the Wimp's poll are unchanged by a freeze: the poll cut short is made again, and nothing of it is left in memory", async () => {
    await write(one.root, "tmp/idle.py", "from ossys import wimp\nicon = wimp.create_icon('Idle', '!edit')\nprint('ready', flush=True)\nwhile True:\n    print('woke', wimp.poll()['kind'], flush=True)\n");
    await write(one.root, "tmp/idle.js", 'import * as wimp from "ossys/wimp";\nconst icon = wimp.createIcon("Idle", "!edit");\nconsole.log("ready");\nfor (;;) console.log(`woke ${wimp.poll().kind}`);\n');
    const api = checkpointOf(one.host)!, key = new Uint8Array(32).fill(6);
    for (const line of ["/bin/python /tmp/idle.py", "/bin/qjs /tmp/idle.js"]) {
      const at = one.host.output().length;
      one.host.type(`${line}\r`);
      await wait(() => one.host.output().slice(at).includes("ready\n"), `${line}: not ready`, one, 60_000);
      await new Promise((r) => setTimeout(r, 1000));
      const root = tree(one)[0]!;
      const checkpoint = async () => {
        const held = await api.freeze([root], { ms: 4000 });
        expect(held.again, line).toEqual([]);
        return held.write(api.sealed("/tmp/idle-kept", key, "I/processes"), () => held.release(true), true);
      };
      expect(await checkpoint(), line).toBeGreaterThan(0);
      for (let i = 0; i < 2; i++) {
        await new Promise((r) => setTimeout(r, 300));
        expect(await checkpoint(), `${line}: checkpoint ${i + 2}`).toBe(0);
      }
      // (Its poll never answered: it was made again after each freeze.)
      expect(one.host.output().slice(at), line).not.toContain("woke");
      one.kernel.signal(root, 9);
      await wait(() => one.host.output().endsWith("\n*"), `${line}: no prompt after it`, one);
      await one.root.unlinkAtAsync("tmp/idle-kept");
    }
  }, 120_000);

  it("a snapshot of format 1 (in no release) or of a later OSSys is refused, saying so, and nothing is made", async () => {
    // (Format 1: a 32-bit length, then the mark and the JSON, then the memory's pages uncompressed, as format 2.)
    const json = new TextEncoder().encode('OSSYS-SNAPSHOT\n{"format":1,"trees":[],"processes":[]}');
    const old = new Uint8Array(4 + json.length);
    new DataView(old.buffer).setUint32(0, json.length, true);
    old.set(json, 4);
    await write(a.root, "tmp/old", old);
    expect(await command(a, "thaw /tmp/old")).toBe("Not thawed: /tmp/old: it was made by a development build of OSSys before 1.2.0, and cannot be resumed\n");
    await write(a.root, "tmp/new", "OSSYS-SNAPSHOT 5\n");
    expect(await command(a, "thaw /tmp/new")).toBe("Not thawed: /tmp/new: it was made by a later OSSys and cannot be resumed by this one\n");
  }, 30_000);
});

// The desktop's own C programs (Clock, CPU load, Volume, Tasks, Storage) have wait-path lists (`!RunImage.freeze`
// beside each): a shell they were started from is frozen whole, and each carries on after a thaw.
describe("the desktop's C programs with a wait-path list, started from a shell", () => {
  it("a shell with the Clock and the CPU load as children is frozen whole and thawed with its variable; each window draws again, and closing the Clock ends it", async () => {
    const apps = new URL("../../../.cache/apps/", import.meta.url);
    const sys = { ...files, "apps/!Clock/!RunImage": new URL("!Clock/!RunImage", apps), "apps/!Clock/Res": new URL("../../packages/apps/!Clock/Res", apps), "apps/Utilities/!CPU/!RunImage": new URL("Utilities/!CPU/!RunImage", apps) };
    const one = await bootStack(sys);
    stacks.push(one);
    for (const m of ["checkpoint", "wimp"]) if (!(await one.kernel.load(m)).ok) throw new Error(`could not load ${m}`);
    await write(one.root, "tmp/s.sh", "KEPT=held-by-the-shell\n/apps/!Clock/!RunImage &\nCLOCK=$!\n/apps/Utilities/!CPU/!RunImage &\nsleep 2\necho ready\nwait $CLOCK\necho after $KEPT\nwait\necho finished\n");
    const at = one.host.output().length;
    one.host.type("/bin/bash /tmp/s.sh\r");
    await wait(() => one.host.output().slice(at).includes("ready"), "no ready", one, 30_000);
    const windows = one.host.displayed.filter((c) => c.type === "window-open").map((c) => (c as { id: number }).id);
    expect(windows.length).toBe(2);
    const drew = (s: Stack, from: number) => new Set(s.host.displayed.slice(from).filter((c) => c.type === "window-draw").map((c) => (c as { id: number }).id));
    await wait(() => windows.every((w) => drew(one, 0).has(w)), "the windows did not draw", one);
    const pids = tree(one);
    expect(pids.length).toBeGreaterThanOrEqual(3);
    const frozen = await command(one, `freeze -t 4000 /tmp/snap ${pids[0]}`);
    expect(frozen).toMatch(/^Frozen: /);
    expect(frozen).not.toMatch(/Left out|Will be started again/);
    const two = await bootStack(sys);
    stacks.push(two);
    for (const m of ["checkpoint", "wimp"]) if (!(await two.kernel.load(m)).ok) throw new Error(`could not load ${m}`);
    for (const path of ["tmp/s.sh", "tmp/snap"]) await write(two.root, path, await read(one.root, path));
    expect(await command(two, "thaw /tmp/snap")).toContain(`Thawed: ${pids[0]}`);
    // Both windows are made again and drawn on as the clock ticks.
    const from = two.host.displayed.length;
    await wait(() => windows.every((w) => drew(two, from).has(w)), "the thawed programs did not draw on", two, 20_000);
    // Closing the Clock's window ends the Clock: the shell, waiting for it, goes on with its variable.
    const mark = two.host.output().length;
    for (const w of windows) two.host.user({ type: "window-closed", id: w });
    await wait(() => two.host.output().slice(mark).includes("after held-by-the-shell"), "the shell did not go on with its variable", two, 20_000);
    for (const p of tree(two).slice(1)) two.kernel.signal(p, 9);
    await wait(() => two.host.output().slice(mark).includes("finished"), "the shell did not finish", two, 20_000);
  }, 120_000);
});

describe("snapshots of format 4: pages in packs, only what changed written; earlier formats brought up to date", () => {
  /** What a freeze printed of its snapshot: its size in bytes, and its packs (with -p). */
  const said = (text: string) => { const m = /Snapshot: \d+ processes, (\d+) bytes(?:, (\d+) packs \((\d+) removed\))?/.exec(text); if (!m) throw new Error(`no snapshot: ${text}`); return { bytes: Number(m[1]), packs: Number(m[2] ?? 0), removed: Number(m[3] ?? 0) }; };
  const packsOf = async (s: Stack, dir: string) => { const d = await s.root.openAtAsync(dir, FsOpenFlags.read | FsOpenFlags.directory, 0); if (!d.ok) return []; const l = await d.value.readDirAsync(); await d.value.dropAsync(); return l.ok ? l.value.map((e) => e.name).sort() : []; };
  /** A second stack with the first one's files at `paths` and the snapshot's packs. */
  const second = async (paths: string[], packs?: string) => {
    const b = await bootStack(files);
    stacks.push(b);
    if (!(await b.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
    for (const path of paths) await write(b.root, path, await read(a.root, path));
    if (packs) await b.root.createDirAtAsync(packs, 0o755);
    if (packs) for (const n of await packsOf(a, packs)) await write(b.root, `${packs}/${n}`, await read(a.root, `${packs}/${n}`));
    return b;
  };

  it("keeps a shell's pages in packs: a second keeping adds no pack and writes a table of a few pages, and the third thaws byte for byte", async () => {
    // (Two megabytes the shell holds that do not compress, so that its pages pass the tail's 1 MiB and go into packs.)
    const from = await start('x=$(head -c 1500000 /dev/urandom | base64 -w0); echo "ready $(printf %s "$x" | cksum) end"; read y; echo "sum $(printf %s "$x" | cksum) end"; echo "got [$y]"', " end");
    const before = /ready (\d+ \d+) end/.exec(a.host.output().slice(from))![1];
    const pids = tree(a);
    const first = said(await command(a, `freeze -k -p -t 2000 /tmp/snap ${pids[0]}`));
    expect(first.packs).toBeGreaterThanOrEqual(1);
    const second1 = said(await command(a, `freeze -k -p -t 2000 /tmp/snap ${pids[0]}`));
    // Nothing the shell holds changed: no new pack, and a table far smaller than the first.
    expect(second1.packs).toBe(first.packs);
    expect(second1.bytes).toBeLessThan(first.bytes / 4);
    const third = said(await command(a, `freeze -p -t 2000 /tmp/snap ${pids[0]}`));
    expect(third.packs).toBe(first.packs);
    await wait(() => a.host.output().endsWith("\n*"), "the first stack's prompt did not come back", a);
    const b = await second(["tmp/s.sh", "tmp/snap"], "tmp/snap.packs");
    expect(await command(b, "thaw /tmp/snap")).toContain(`Thawed: ${pids[0]}`);
    const at = b.host.output().length;
    b.host.type("hi\r");
    await wait(() => b.host.output().slice(at).includes("got [hi]"), "the thawed shell did not finish", b, 20_000);
    // (What it held, by its sum, as it was: 1.5 MB in base64 is 2,000,000 characters.)
    expect(b.host.output().slice(at)).toContain(`sum ${before} end`);
    expect(before).toMatch(/ 2000000$/);
  }, 120_000);

  it("a pack missing, or not what it was, refuses the thaw whole, saying why, and nothing is made", async () => {
    await start('x=$(head -c 1500000 /dev/urandom | base64 -w0); echo "ready ${#x}"; read y; echo "got [$y]"', "ready ");
    const pids = tree(a);
    expect(said(await command(a, `freeze -p -t 2000 /tmp/snap ${pids[0]}`)).packs).toBeGreaterThanOrEqual(1);
    await wait(() => a.host.output().endsWith("\n*"), "the first stack's prompt did not come back", a);
    const names = await packsOf(a, "tmp/snap.packs");
    const b = await second(["tmp/s.sh", "tmp/snap"]);
    expect(await command(b, "thaw /tmp/snap")).toMatch(/^Not thawed: \/tmp\/snap: its pack [0-9a-f]{32} could not be read/);
    expect(b.kernel.processes().filter((p) => p.running && p.ppid === 0)).toEqual([]);
    // (One whose bytes are another pack's: refused as not whole, or as pages not what was stored.)
    const bytes = await read(a.root, `tmp/snap.packs/${names[0]!}`);
    bytes[bytes.length - 9]! ^= 0xff;
    await b.root.createDirAtAsync("tmp/snap.packs", 0o755);
    await write(b.root, `tmp/snap.packs/${names[0]!}`, bytes);
    expect(await command(b, "thaw /tmp/snap")).toMatch(/^Not thawed: \/tmp\/snap: its pack [0-9a-f]{32} is not whole|is not what was stored/);
    expect(b.kernel.processes().filter((p) => p.running && p.ppid === 0)).toEqual([]);
  }, 120_000);

  it("a snapshot of format 3, written by Checkpoint 0.10.1 (fixtures/snapshot-format-3: /bin/threadfreeze 0 frozen), is read and thawed, and its next keeping is of format 4", async () => {
    const fixture = await readFile(new URL("./fixtures/snapshot-format-3", import.meta.url));
    const b = await bootStack(files);
    stacks.push(b);
    if (!(await b.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
    await write(b.root, "tmp/snap", fixture);
    const thawed = await command(b, "thaw /tmp/snap");
    // (Exact only on the build that made it, as for any snapshot: Node's tests are "1.3.5" and the kernel's version;
    // once either moves on, the tree is started again by the build rule, which is what a release always meets.)
    const snap = await decodeSnapshot(new Uint8Array(fixture)) as { build: { ossys: string; kernel: string } };
    if (snap.build.ossys !== OSSYS_VERSION || snap.build.kernel !== KERNEL_VERSION) {
      expect(thawed).toContain(`Not thawed: pid 2: it was made by OSSys ${snap.build.ossys}`);
      return;
    }
    expect(thawed).toContain("Thawed: 2");
    // (Its next keeping is of format 4.)
    expect(await command(b, "freeze -k -t 4000 /tmp/snap2 2")).toMatch(/^Frozen: 2/);
    expect(new TextDecoder().decode((await read(b.root, "tmp/snap2")).subarray(0, 17))).toBe("OSSYS-SNAPSHOT 4\n");
    const at = b.host.output().length;
    b.host.type("hello\r");
    await wait(() => b.host.output().slice(at).includes("done 2"), "the thawed threads did not finish", b, 30_000);
    expect(b.host.output().slice(at)).toMatch(/reader \d+ read \[hello\] \(its own 1\)/);
  }, 60_000);

  /** The format 3 fixture as format 2 kept it (each memory whole, then its pages not all zero; uncompressed), after `change`. */
  const asFormat2 = async (change: (snap: { build: { ossys: string; kernel: string }; processes: { bytes?: Uint8Array; program: string }[] }) => void = () => {}) => {
    const snap = await decodeSnapshot(new Uint8Array(await readFile(new URL("./fixtures/snapshot-format-3", import.meta.url)))) as { format: number; build: { ossys: string; kernel: string }; processes: { bytes?: Uint8Array; program: string; state: { hash: string }; image: { memory: unknown } }[] };
    for (const p of snap.processes) {
      const m = p.image.memory as Parameters<typeof whole>[0];
      const all = new Uint8Array(whole(m, m.program === undefined ? null : reference(p.bytes!)));
      const pages: number[] = [];
      for (let i = 0; i * 4096 < all.length; i++) if (all.subarray(i * 4096, (i + 1) * 4096).some((x) => x !== 0)) pages.push(i);
      const bytes = new Uint8Array(pages.length * 4096);
      pages.forEach((pg, i) => bytes.set(all.subarray(pg * 4096, (pg + 1) * 4096), i * 4096));
      p.image.memory = { size: all.length, pages, bytes };
    }
    snap.format = 2;
    change(snap);
    const blobs: Uint8Array[] = [];
    const json = new TextEncoder().encode("OSSYS-SNAPSHOT\n" + JSON.stringify(snap, (_k, v: unknown) => (v instanceof Uint8Array ? { $b: blobs.push(v) - 1 } : v)));
    const parts = [new Uint8Array(new Uint32Array([json.length]).buffer), json, ...blobs.flatMap((x) => [new Uint8Array(new Uint32Array([x.length]).buffer), x])];
    const b = await bootStack(files);
    stacks.push(b);
    if (!(await b.kernel.load("checkpoint")).ok) throw new Error("could not load checkpoint");
    await write(b.root, "tmp/snap", new Uint8Array(Buffer.concat(parts)));
    return { b, build: snap.build };
  };

  it("a snapshot of format 2, as OSSys 1.2.0 to 1.3.2 wrote it, is brought to format 3 and thawed", async () => {
    const { b, build } = await asFormat2();
    if (build.ossys !== OSSYS_VERSION || build.kernel !== KERNEL_VERSION) return;
    expect(await command(b, "thaw /tmp/snap")).toContain("Thawed: 2");
    const at = b.host.output().length;
    b.host.type("hello\r");
    await wait(() => b.host.output().slice(at).includes("done 2"), "the thawed threads did not finish", b, 30_000);
  }, 60_000);

  it("a frozen program whose program changed, or whose system did (another build of OSSys or the kernel), is not thawed: it is to be started again", async () => {
    // (Its program's bytes not those it ran: never thawed into another program.)
    // (Said as this build's, so that a kernel's version bumped since the fixture was made is not what stops it.)
    let t = await asFormat2((snap) => { snap.build = { ...snap.build, ossys: OSSYS_VERSION, kernel: KERNEL_VERSION }; const p = snap.processes[0]!; p.bytes = p.bytes!.slice(); p.bytes[p.bytes.length - 1]! ^= 1; });
    expect(await command(t.b, "thaw /tmp/snap")).toBe(`Not thawed: pid 2: ${"/bin/threadfreeze"} has changed since the snapshot\n`);
    expect(t.b.kernel.processes().filter((p) => p.running && p.ppid === 0)).toEqual([]);
    // (Another build: the personality and the kernel are the build's, so its tables are not read by this one.)
    t = await asFormat2((snap) => { snap.build.ossys = "1.3.2_250"; });
    expect(await command(t.b, "thaw /tmp/snap")).toBe("Not thawed: pid 2: it was made by OSSys 1.3.2_250 (kernel " + t.build.kernel + ")\n");
    t = await asFormat2((snap) => { snap.build.kernel = "0.0.1"; });
    expect(await command(t.b, "thaw /tmp/snap")).toBe(`Not thawed: pid 2: it was made by OSSys ${t.build.ossys} (kernel 0.0.1)\n`);
  }, 60_000);
});
