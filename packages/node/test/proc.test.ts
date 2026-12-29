// The Node personality's child processes and threads, on the whole stack in Node: child_process over
// the kernel's start-child (the children are dash, coreutils and Node itself), fork's channel, and worker_threads as
// threads of the process speaking over socket pairs.
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "../../abi/src/index.ts";
import { bootStack, type Stack } from "../../personalities/test/stack.ts";
import { NODE_STUB } from "../src/stub.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = existsSync(new URL("bin/dash", out)) && existsSync(new URL("bin/coreutils", out));
const dir = mkdtempSync(join(tmpdir(), "ossys-node-proc-"));
writeFileSync(join(dir, "node.wasm"), NODE_STUB);

let s: Stack;
async function put(path: string, text: string, mode = 0o644): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) await s.root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
  const f = await s.root.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, mode);
  if (!f.ok) throw new Error(`open ${path}: ${f.error}`);
  await f.value.writeAsync(new TextEncoder().encode(text));
  await f.value.dropAsync();
}

describe.skipIf(!ready)("the Node personality's child processes and threads", () => {
  beforeAll(async () => {
    const files: Record<string, URL> = { "usr/bin/node": pathToFileURL(join(dir, "node.wasm")), "bin/sh": new URL("bin/dash", out), "usr/bin/env": new URL("bin/coreutils", out) };
    for (const name of ["cat", "echo", "sleep", "true", "pwd"]) files[`bin/${name}`] = new URL("bin/coreutils", out);
    s = await bootStack(files);
    await s.run("*set NO_COLOR 1");
    await s.run("*set PATH /bin:/usr/bin");
  }, 60_000);

  it("spawns, execs and waits: pipes, the shell, exit codes and signals, synchronously and not", async () => {
    await put("home/cp.js", `
const cp = require("child_process");
const { promisify } = require("util");
(async () => {
  console.log(cp.execSync("echo hi from sh; pwd", { cwd: "/tmp" }).toString().trim().split("\\n").join(" "));
  const big = cp.spawnSync("cat", [], { input: "x".repeat(200000) });
  console.log("spawnSync", big.status, big.signal, big.stdout.length, big.pid > 0);
  console.log("status", cp.spawnSync("sh", ["-c", "exit 3"]).status);
  try { cp.execFileSync("/nowhere"); } catch (e) { console.log("missing", e.code, e.syscall); }
  try { cp.execSync("echo bad >&2; exit 4", { stdio: "pipe" }); } catch (e) { console.log("failed", e.status, String(e.stderr).trim()); }
  const r = await promisify(cp.exec)("echo out; echo err >&2").catch((e) => e);
  console.log("exec", JSON.stringify(r.stdout), JSON.stringify(r.stderr));
  await new Promise((done) => cp.exec("exit 2", (err) => { console.log("exec code", err.code); done(); }));
  await new Promise((done) => {
    const c = cp.spawn("cat");
    let got = 0;
    c.stdout.on("data", (d) => { got += d.length; });
    c.on("exit", (code, sig) => console.log("cat exit", code, sig));
    c.on("close", (code) => { console.log("cat close", code, got); done(); });
    c.stdin.end(Buffer.alloc(300000, 97));
  });
  await new Promise((done) => {
    const c = cp.spawn("sleep", ["10"]);
    c.on("spawn", () => console.log("spawned", typeof c.pid));
    c.on("close", (code, sig) => { console.log("killed", code, sig, c.killed); done(); });
    setTimeout(() => c.kill(), 50);
  });
  await new Promise((done) => {
    const c = cp.spawn("sleep", ["10"], { timeout: 100, killSignal: "SIGINT" });
    c.on("close", (code, sig) => { console.log("timed out", sig); done(); });
  });
  await new Promise((done) => {
    const c = cp.spawn("no-such-program");
    c.on("error", (e) => console.log("error", e.code, e.message));
    c.on("close", (code) => { console.log("close", code); done(); });
  });
  const inherit = cp.spawnSync("echo", ["inherited"], { stdio: "inherit" });
  console.log("inherit", inherit.status, inherit.stdout);
})();
`);
    expect(await s.run("/usr/bin/node /home/cp.js", 60_000)).toBe([
      "hi from sh /tmp",
      "spawnSync 0 null 200000 true",
      "status 3",
      "missing ENOENT spawnSync /nowhere",
      "failed 4 bad",
      'exec "out\\n" "err\\n"',
      "exec code 2",
      "cat exit 0 null",
      "cat close 0 300000",
      "spawned number",
      "killed null SIGTERM true",
      "timed out SIGINT",
      "error ENOENT spawn no-such-program ENOENT",
      "close -2",
      "inherited",
      "inherit 0 null",
      "",
    ].join("\n"));
  }, 90_000);

  it("has parent 1 once its parent has ended", async () => {
    await put("home/orphan.js", `
const had = process.ppid > 1;
setInterval(() => { if (process.ppid === 1) { console.log(had, process.ppid); process.exit(); } }, 20);
`);
    await put("home/orphan.sh", "/bin/sh -c '/usr/bin/node /home/orphan.js & sleep 1' | cat\n");
    // (The inner shell ends; cat reads until the orphan has let go of the pipe.)
    expect(await s.run("/bin/sh /home/orphan.sh", 30_000)).toBe("true 1\n");
  }, 40_000);

  it("ends while an unref'ed child still writes to the pipes it reads (esbuild's service)", async () => {
    await put("home/unref.js", `
const { spawn } = require("child_process");
const talk = "setInterval(() => process.stdout.write('x'), 30); setTimeout(() => process.exit(), 20000)";
const opts = { stdio: ["pipe", "pipe", "ignore"] };
const unref = (c) => { c.unref(); c.stdout.unref(); if (c.stdin.unref) c.stdin.unref(); };
const a = spawn("/usr/bin/node", ["-e", talk], opts);
a.stdout.on("data", () => {});
unref(a);
const b = spawn("/usr/bin/node", ["-e", talk], opts);
b.stdout.once("data", () => { unref(b); console.log("b talks", typeof b.stdin.ref); });
b.stdout.on("data", () => {});
process.on("exit", () => console.log("ended"));
`);
    expect(await s.run("/usr/bin/node /home/unref.js", 15_000)).toBe("b talks function\nended\n");
  }, 30_000);

  it("forks a Node child with an IPC channel, and reads all of a piped standard input", async () => {
    await put("home/parent.js", `
const { fork, spawn } = require("child_process");
const child = fork("/home/child.js", ["arg"]);
child.on("message", (m) => {
  console.log("parent got", JSON.stringify(m));
  if (m.echo === "hello") child.send("bye");
});
child.on("disconnect", () => console.log("parent: disconnected"));
child.on("exit", (code) => {
  console.log("child exit", code);
  const n = spawn("/usr/bin/node", ["-e", "let n = 0; process.stdin.on('data', (d) => { n += d.length; }).on('end', () => console.log(n));"]);
  n.stdout.on("data", (d) => process.stdout.write("piped " + d));
  n.stdin.end(Buffer.alloc(1 << 20, 98));
});
child.send("hello");
`);
    await put("home/child.js", `
process.on("message", (m) => {
  process.send({ echo: m, argv: process.argv.slice(2), connected: process.connected, channel: typeof process.env.NODE_CHANNEL_FD });
  if (m === "bye") process.disconnect();
});
`);
    expect(await s.run("/usr/bin/node /home/parent.js", 60_000)).toBe([
      'parent got {"echo":"hello","argv":["arg"],"connected":true,"channel":"undefined"}',
      'parent got {"echo":"bye","argv":["arg"],"connected":true,"channel":"undefined"}',
      "parent: disconnected",
      "child exit 0",
      "piped 1048576",
      "",
    ].join("\n"));
  }, 90_000);

  it("cluster: workers forked, one port shared by the primary handing connections round-robin, messages, disconnect and exit", async () => {
    await put("home/cluster.js", `
const cluster = require("cluster"), http = require("http");
if (cluster.isPrimary) {
  const seen = [];
  let listening = 0;
  cluster.on("online", (w) => seen.push("online " + w.id));
  cluster.on("listening", async (w, a) => {
    if (++listening < 3) return;
    console.log(seen.sort().join(", "), a.addressType, a.port >= 32768);
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await new Promise((ok) => http.get({ port: a.port, host: "127.0.0.1", agent: false }, (r) => { let t = ""; r.on("data", (d) => t += d); r.on("end", () => ok(t)); })));
    console.log("served in turn", new Set(ids.slice(0, 3)).size === 3 && ids.every((x, i) => i < 3 || x === ids[i - 3]));
    for (const w of Object.values(cluster.workers)) w.send({ ask: w.id });
  });
  let replies = 0;
  cluster.on("message", (w, m) => { if (++replies === 3) { console.log("replies", replies, m.isWorker, m.env); cluster.disconnect(() => { all = true; }); } });
  // (As in Node, a worker's exit may come before or after the last disconnect: the end is told once both are in.)
  const exits = [];
  let all = false;
  process.on("exit", () => console.log(all ? "all disconnected" : "not disconnected", "exits", exits.sort().join(" ")));
  cluster.on("exit", (w, code) => exits.push(w.id + ":" + code + ":" + w.exitedAfterDisconnect));
  for (let i = 0; i < 3; i++) cluster.fork();
} else {
  http.createServer((req, res) => res.end(String(cluster.worker.id))).listen(0);
  process.on("message", (m) => process.send({ got: m.ask, isWorker: cluster.isWorker, env: process.env.NODE_UNIQUE_ID ?? "gone" }));
}
`);
    expect(await s.run("/usr/bin/node /home/cluster.js", 60_000)).toBe("online 1, online 2, online 3 6 true\nserved in turn true\nreplies 3 true gone\nall disconnected exits 1:0:true 2:0:true 3:0:true\n");
  }, 90_000);

  it("runs worker_threads as threads: workerData, messages, transfers, ports, shared memory, errors and exit codes", async () => {
    await put("home/w/worker.mjs", `
import { parentPort, workerData, isMainThread, threadId } from "node:worker_threads";
const ia = new Int32Array(workerData.sab);
parentPort.on("message", (m) => {
  if (m.port) { m.port.postMessage("via port " + m.n); m.port.close(); return; }
  if (m.buf) { parentPort.postMessage({ len: m.buf.byteLength, sum: new Uint8Array(m.buf).reduce((a, b) => a + b, 0) }); return; }
  if (m === "sync") { Atomics.store(ia, 0, 7); Atomics.notify(ia, 0); return; }
  if (m === "done") process.exit(5);
});
parentPort.postMessage({ hello: workerData.n, isMainThread, threadId: threadId > 0, map: workerData.map });
`);
    await put("home/w/main.js", `
const { Worker, MessageChannel, receiveMessageOnPort, isMainThread } = require("worker_threads");
const sab = new SharedArrayBuffer(8);
const ia = new Int32Array(sab);
const w = new Worker("/home/w/worker.mjs", { workerData: { n: 41, sab, map: new Map([["k", new Date(0)]]) } });
let step = 0;
w.on("online", () => console.log("online"));
w.on("message", (m) => {
  step++;
  if (step === 1) {
    console.log("hello", m.hello, m.isMainThread, m.threadId, m.map.get("k").getTime(), isMainThread);
    const buf = new Uint8Array([1, 2, 3, 4]).buffer;
    w.postMessage({ buf }, [buf]);
    console.log("transferred", buf.byteLength);
  } else if (step === 2) {
    console.log("buffer", m.len, m.sum);
    const { port1, port2 } = new MessageChannel();
    w.postMessage({ port: port2, n: 3 }, [port2]);
    port1.on("message", (v) => {
      console.log(v);
      port1.close();
      w.postMessage("sync");
      // (The thread may store before this waits: then not-equal, as in Node.)
      const waited = Atomics.wait(ia, 0, 0, 10000);
      console.log("wait", waited === "ok" || waited === "not-equal" ? "woken" : waited, Atomics.load(ia, 0));
      const { port1: a, port2: b } = new MessageChannel();
      b.postMessage({ sync: true });
      console.log("received", JSON.stringify(receiveMessageOnPort(a)), receiveMessageOnPort(a));
      a.close(); b.close();
      w.postMessage("done");
    });
  }
});
w.on("exit", (code) => {
  console.log("exit", code);
  const bad = new Worker("throw new RangeError('in the worker')", { eval: true });
  bad.on("error", (e) => console.log("error", e.name, e.message));
  bad.on("exit", (c) => {
    console.log("bad exit", c);
    const busy = new Worker("for (;;) {}", { eval: true });
    busy.on("online", () => busy.terminate().then((t) => { console.log("terminated", t); first(); }));
  });
});
// A SharedArrayBuffer in the first message to a thread not yet online, the sender blocking at once (esbuild's transformSync).
function first() {
  const f = new Worker("require('worker_threads').parentPort.on('message', (m) => { const v = new Int32Array(m.sab); Atomics.store(v, 0, 1); Atomics.notify(v, 0); process.exit(0); })", { eval: true });
  const v = new Int32Array(new SharedArrayBuffer(4));
  f.postMessage({ sab: v.buffer });
  const r = Atomics.wait(v, 0, 0, 10000);
  console.log("first message", r === "ok" || r === "not-equal" ? "woken" : r, Atomics.load(v, 0));
}
`);
    expect(await s.run("/usr/bin/node /home/w/main.js", 60_000)).toBe([
      "online",
      "hello 41 false true 0 true",
      "transferred 0",
      "buffer 4 10",
      "via port 3",
      "wait woken 7",
      'received {"message":{"sync":true}} undefined',
      "exit 5",
      "error RangeError in the worker",
      "bad exit 1",
      "terminated 1",
      "first message woken 1",
      "",
    ].join("\n"));
  }, 90_000);
});
