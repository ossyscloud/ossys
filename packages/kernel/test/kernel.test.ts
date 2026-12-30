import { describe, expect, it, vi } from "vitest";
import {
  CallError, Client, CPU_WORD, err, FsReadiness, KernelStartOptions, interfaces, LookupError, ok, RingConn, RUN_WORD, runStamp,
  type Caller, type FsDescriptor, type FsFileswitch, type Stub, type FsDescriptorImpl, type FsFilesystem, type IoConsole, type KernelCore, type KernelModules, type KernelProcess, type SystemPersonalities,
} from "@ossys/abi";
import { Kernel, KERNEL_VERSION, pickPersonality, pipeContents, probeCaps, type CheckpointHooks, type CommandOutput, type ModuleDefinition, type ModuleInstance } from "../src/index.ts";
import { KernelLog } from "../src/klog.ts";
import { createPipe } from "../src/pipe.ts";
import { createTestHost } from "../src/testing.ts";

const FS = "ossys:fs/filesystem@0.11.0";
const CON = "ossys:io/console@0.2.0";

/** A descriptor that records what happens to it. */
class Probe implements Partial<FsDescriptorImpl> {
  static dropped = 0;
  written: string[] = [];
  write(data: Uint8Array) { this.written.push(new TextDecoder().decode(data)); return ok(data.length); }
  read() { return err("again" as const); }
  drop() { Probe.dropped++; }
}

function fsModule(title = "TestFS", extra: Partial<ModuleInstance> = {}, made: Probe[] = []): ModuleDefinition {
  return {
    manifest: { title, version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [FS], imports: [] },
    init: () => ({
      exports: { [FS]: { root: () => { const p = new Probe(); made.push(p); return ok(p as unknown as FsDescriptorImpl); } } },
      ...extra,
    }),
  };
}

/** A module that imports the filesystem, so tests can make calls as it. */
function userModule(title: string, imports: string[], state: { client?: Client }, extra: Partial<ModuleDefinition["manifest"]> = {}, instance: ModuleInstance = {}): ModuleDefinition {
  return {
    manifest: { title, version: "1.2.3", kind: "js", entry: "", isolation: "kernel", exports: [], imports, ...extra },
    init: (ctx) => { state.client = ctx.client; return instance; },
  };
}

async function setup() {
  const host = createTestHost();
  const kernel = new Kernel(host);
  const made: Probe[] = [];
  expect((await kernel.install(fsModule("TestFS", {}, made))).ok).toBe(true);
  const user: { client?: Client } = {};
  expect((await kernel.install(userModule("User", ["ossys:fs/filesystem@0.3", "ossys:kernel/modules@0.2", "ossys:kernel/process@0.2"], user))).ok).toBe(true);
  return { host, kernel, made, client: user.client! };
}

describe("call dispatch", () => {
  it("calls a module's interface and returns a handle to the resource it creates", async () => {
    const { client, made } = await setup();
    const fs = await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const root = await fs.rootAsync();
    expect(root.ok).toBe(true);
    if (!root.ok) return;
    expect(await root.value.writeAsync(new TextEncoder().encode("hi"))).toEqual({ ok: true, value: 2 });
    expect(made[0]!.written).toEqual(["hi"]);
    expect(await root.value.readAsync(1)).toEqual({ ok: false, error: "again" });
  });

  it("has no blocking form inside the kernel", async () => {
    const { client } = await setup();
    expect(() => client.lookup("ossys:fs/filesystem@0.3")).toThrow(/Async form/);
  });

  it("finalises an object when its last handle is closed", async () => {
    const { client } = await setup();
    const fs = await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const root = await fs.rootAsync();
    if (!root.ok) throw new Error("no root");
    const before = Probe.dropped;
    await root.value.dropAsync();
    expect(Probe.dropped).toBe(before + 1);
    await expect(client.invokeAsync(await client.bindAsync("ossys:fs/types@0.11.0|descriptor.stat"), root.value.handle, { name: "stat", js: "stat", params: [], result: null }, []))
      .rejects.toMatchObject({ status: "bad-handle" });
  });

  it("reports faults, missing methods and wrong handle types as call errors", async () => {
    const { client, kernel } = await setup();
    const fs = await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const root = await fs.rootAsync();
    if (!root.ok) throw new Error("no root");
    // The probe has no stat method.
    await expect(root.value.statAsync()).rejects.toMatchObject({ status: "no-such-method" });
    // A filesystem method on a descriptor handle.
    const rootId = await client.bindAsync(`${FS}|root`);
    await expect(client.invokeAsync(rootId, root.value.handle, interfaces[FS]!.funcs[0]!, [])).rejects.toMatchObject({ status: "wrong-type" });
    await expect(client.invokeAsync(9999, 0, interfaces[FS]!.funcs[0]!, [])).rejects.toMatchObject({ status: "no-such-method" });
    await expect(client.bindAsync(`${FS}|nope`)).rejects.toBeInstanceOf(CallError);

    const thrower: ModuleDefinition = {
      manifest: { title: "Thrower", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [CON], imports: [] },
      init: () => ({ exports: { [CON]: { open: () => { throw new Error("boom"); } } } }),
    };
    await kernel.install(thrower);
    const user: { client?: Client } = {};
    await kernel.install(userModule("User2", ["ossys:io/console@0.1"], user));
    const con = await user.client!.lookupAsync<IoConsole>("ossys:io/console@0.1");
    await expect(con.openAsync()).rejects.toMatchObject({ status: "fault", message: "fault: boom" });
  });

  it("rejects a malformed call without disturbing the caller's handles", async () => {
    const { client } = await setup();
    const lookupDesc = interfaces["ossys:kernel/core@0.7.0"]!.funcs[0]!;
    const reply = await client.conn.callAsync(1, 0, new Uint8Array([255, 255, 255, 255]));
    expect(reply.status).toBe("bad-message");
    expect(await client.invokeAsync(1, 0, lookupDesc, ["ossys:fs/filesystem@0.3"])).toMatchObject({ ok: true });
  });
});

describe("interface registry", () => {
  it("grants lookup only for interfaces a module imports", async () => {
    const { kernel } = await setup();
    const user: { client?: Client } = {};
    await kernel.install(userModule("Other", [], user));
    await expect(user.client!.lookupAsync("ossys:fs/filesystem@0.3")).rejects.toMatchObject({ reason: "denied" });
    // The core interface is always there, as handle 0.
    expect(await user.client!.core<KernelCore>().bindAsync(FS, "root")).toMatchObject({ ok: true });
  });

  it("refuses to load a module whose imports are missing", async () => {
    const host = createTestHost();
    const kernel = new Kernel(host);
    expect(await kernel.install(userModule("Needy", ["ossys:fs/filesystem@0.3"], {}))).toEqual({ ok: false, error: "not-found" });
    expect(host.logs.join("\n")).toContain("needs ossys:fs/filesystem@0.3");
    expect(kernel.enumerate().map((m) => m.title)).toEqual(["Kernel"]);
  });

  it("binds the most recently loaded of two modules exporting the same version", async () => {
    const { kernel, client } = await setup();
    const second: Probe[] = [];
    await kernel.install(fsModule("OtherFS", {}, second));
    const fs = await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    await fs.rootAsync();
    expect(second).toHaveLength(1);
    // Kill it and the first one answers again.
    await kernel.kill("OtherFS");
    await (await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3")).rootAsync();
    expect(second).toHaveLength(1);
  });

  it("binds a method as a lookup is satisfied: a client built for an older minor binds and calls, a newer one is refused", async () => {
    const { client, made } = await setup();
    const core = client.core<KernelCore>();
    const fs = await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.2");
    // A program built against 0.2.0 asks for its methods by that version, and gets 0.11.0's.
    const old = await core.bindAsync("ossys:fs/filesystem@0.2.0", "root");
    expect(old).toEqual({ ok: true, value: await client.bindAsync(`${FS}|root`) });
    const root = await client.invokeAsync(old.ok ? old.value : 0, fs.handle, interfaces[FS]!.funcs.find((f) => f.name === "root")!, []) as { ok: boolean; value: Stub };
    expect(root.ok).toBe(true);
    const write = await core.bindAsync("ossys:fs/types@0.2.1", "descriptor.write");
    expect(write.ok).toBe(true);
    const writeDesc = interfaces["ossys:fs/types@0.11.0"]!.resources.descriptor!.methods.find((f) => f.name === "write")!;
    expect(await client.invokeAsync(write.ok ? write.value : 0, root.value.handle, writeDesc, [new TextEncoder().encode("old")])).toEqual({ ok: true, value: 3 });
    expect(made[0]!.written).toEqual(["old"]);
    // Built for a newer minor than is here, or another major: refused, as its lookup is.
    expect(await core.bindAsync("ossys:fs/filesystem@0.12.0", "root")).toEqual({ ok: false, error: "not-found" });
    expect(await core.lookupAsync("ossys:fs/filesystem@0.12.0")).toEqual({ ok: false, error: "not-found" });
    expect(await core.bindAsync("ossys:fs/filesystem@1.0.0", "root")).toEqual({ ok: false, error: "not-found" });
    // An older version still names only methods that exist.
    expect(await core.bindAsync("ossys:fs/filesystem@0.2.0", "nope")).toEqual({ ok: false, error: "not-found" });
  });

  it("fails lookups for incompatible versions and unknown names", async () => {
    const { client } = await setup();
    await expect(client.lookupAsync("ossys:fs/filesystem@0.12")).rejects.toBeInstanceOf(CallError);
    const core = client.core<KernelCore>();
    expect(await core.lookupAsync("ossys:fs/filesystem@1")).toEqual({ ok: false, error: "not-found" });
    expect(await core.lookupAsync("rubbish")).toEqual({ ok: false, error: "denied" });
  });
});

describe("module manager", () => {
  it("validates manifests", async () => {
    const kernel = new Kernel(createTestHost());
    const base = fsModule("M");
    const with_ = (m: Partial<ModuleDefinition["manifest"]>): ModuleDefinition => ({ ...base, manifest: { ...base.manifest, ...m } });
    expect(await kernel.install(with_({ version: "1.0" }))).toEqual({ ok: false, error: "invalid" });
    expect(await kernel.install(with_({ kind: "wasm" }))).toEqual({ ok: false, error: "unsupported" });
    expect(await kernel.install(with_({ isolation: "worker" }))).toEqual({ ok: false, error: "unsupported" });
    expect(await kernel.install(with_({ exports: ["ossys:no/such@1.0.0"] }))).toEqual({ ok: false, error: "invalid" });
    expect(await kernel.install({ ...base, init: () => ({}) })).toEqual({ ok: false, error: "invalid" });
    expect(await kernel.install({ ...base, init: () => { throw new Error("no"); } })).toEqual({ ok: false, error: "failed" });
    expect((await kernel.install(base)).ok).toBe(true);
    expect(await kernel.install(with_({ title: "m" }))).toEqual({ ok: false, error: "exists" });
  });

  it("loads by name, kills, and revokes the killed module's handles", async () => {
    let finals = 0;
    const host = createTestHost({ testfs: fsModule("TestFS", { final: () => { finals++; } }) });
    const kernel = new Kernel(host);
    expect(await kernel.load("TestFS")).toMatchObject({ ok: true, value: { title: "TestFS", exports: [FS] } });
    expect(await kernel.load("nothing")).toEqual({ ok: false, error: "not-found" });
    const user: { client?: Client } = {};
    await kernel.install(userModule("User", ["ossys:fs/filesystem@0.3"], user));
    const fs = await user.client!.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const root = await fs.rootAsync();
    if (!root.ok) throw new Error("no root");

    expect(await kernel.kill("testfs")).toEqual({ ok: true, value: undefined });
    expect(finals).toBe(1);
    await expect(root.value.writeAsync(new Uint8Array(1))).rejects.toMatchObject({ status: "revoked" });
    await expect(fs.rootAsync()).rejects.toMatchObject({ status: "revoked" });
    await expect(user.client!.lookupAsync("ossys:fs/filesystem@0.3")).rejects.toBeInstanceOf(LookupError);
    expect(await kernel.kill("TestFS")).toEqual({ ok: false, error: "not-found" });
    expect(await kernel.kill("Kernel")).toEqual({ ok: false, error: "denied" });

    // Loaded again, a fresh lookup works; the old handles stay dead.
    expect((await kernel.load("testfs")).ok).toBe(true);
    expect((await (await user.client!.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3")).rootAsync()).ok).toBe(true);
    await expect(fs.rootAsync()).rejects.toMatchObject({ status: "revoked" });
  });

  it("reinitialises and checks versions", async () => {
    let inits = 0;
    const def = fsModule("TestFS");
    const host = createTestHost({ testfs: { ...def, init: () => { inits++; return def.init({} as never, ""); } } });
    const kernel = new Kernel(host);
    await kernel.load("testfs");
    expect((await kernel.reinit("TestFS")).ok).toBe(true);
    expect(inits).toBe(2);
    expect(await kernel.reinit("Kernel")).toEqual({ ok: false, error: "denied" });
    expect(kernel.ensure("TestFS", "0.1.0").ok).toBe(true);
    expect(kernel.ensure("TestFS", "0.0.9").ok).toBe(true);
    expect(kernel.ensure("TestFS", "0.2.0")).toEqual({ ok: false, error: "failed" });
    expect(kernel.ensure("Nope", "0.1.0")).toEqual({ ok: false, error: "not-found" });
    expect(kernel.ensure("Kernel", KERNEL_VERSION).ok).toBe(true);
  });

  it("runs *commands from module command tables", async () => {
    const { kernel, client, made } = await setup();
    await kernel.install({
      manifest: { title: "Echo", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: [], commands: [{ name: "echo", syntax: "*echo <text>", help: "Prints." }] },
      init: () => ({ command: async (_n: string, tail: string, out: CommandOutput) => { await out.write(`${tail}\n`); return 0; } }),
    });
    const fs = await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const out = await fs.rootAsync();
    if (!out.ok) throw new Error("no root");
    const modules = await client.lookupAsync<KernelModules>("ossys:kernel/modules@0.2");
    const written = () => made[made.length - 1]!.written.join("");

    expect(await modules.runCommandAsync("*echo  hello there ", out.value)).toEqual({ ok: true, value: 0 });
    expect(written()).toBe("hello there\n");
    expect(await modules.runCommandAsync("nonsense", out.value)).toEqual({ ok: false, error: "not-found" });
    // The lent handle is still the caller's afterwards.
    expect(await modules.runCommandAsync("modules", out.value)).toEqual({ ok: true, value: 0 });
    expect(written()).toMatch(/No\. Title\s+Version\s+Runs in\s+Exports\n\s+1 Kernel\s+0\.7\.22\s+kernel\s+ossys:kernel\/core@0\.7\.0/);
    expect(written()).toMatch(/\d TestFS\s+0\.1\.0\s+kernel\s+ossys:fs\/filesystem@0\.11\.0/);
    expect(written()).toMatch(/\d Echo\s+0\.1\.0\s+kernel\s+-\n/);

    // Module by module, leaving out modules (TestFS, User) that provide no commands.
    made[made.length - 1]!.written.length = 0;
    expect(await modules.runCommandAsync("help commands", out.value)).toEqual({ ok: true, value: 0 });
    expect(written()).toBe("Kernel: modules, rmload, rmkill, rmreinit, rmensure, sessionpids, help\nEcho: echo\n");

    expect(await modules.runCommandAsync("rmkill Echo", out.value)).toEqual({ ok: true, value: 0 });
    expect(await modules.runCommandAsync("echo x", out.value)).toEqual({ ok: false, error: "not-found" });
    expect(await modules.runCommandAsync("rmkill Echo", out.value)).toEqual({ ok: true, value: 1 });
    expect(written()).toContain("Module 'Echo' is not loaded");
    expect(await modules.runCommandAsync("rmload nothing", out.value)).toEqual({ ok: true, value: 1 });
    expect(written()).toContain("Module 'nothing' not found");
    expect(await modules.runCommandAsync("help", out.value)).toEqual({ ok: true, value: 0 });
    expect(written()).toContain("help commands   lists every command, module by module");
    expect(await modules.runCommandAsync("help rmkill", out.value)).toEqual({ ok: true, value: 0 });
    expect(written()).toContain("Syntax: *rmkill <title>");
    expect(await modules.enumerateAsync()).toHaveLength(3);

    // A module killed stays listed, unplugged, until *rmreinit loads it again.
    expect((await modules.unpluggedAsync()).map((m) => [m.title, m.version])).toEqual([["Echo", "0.1.0"]]);
    made[made.length - 1]!.written.length = 0;
    await modules.runCommandAsync("modules", out.value);
    expect(written()).toMatch(/\n\s+Echo\s+0\.1\.0\s+Unplugged \(\*rmreinit Echo\)\n$/);
    expect(await modules.runCommandAsync("rmreinit echo", out.value)).toEqual({ ok: true, value: 0 });
    expect(await modules.runCommandAsync("echo back", out.value)).toEqual({ ok: true, value: 0 });
    expect(await modules.unpluggedAsync()).toEqual([]);
    // And an interface it knows is described for people.
    const described = await modules.describeAsync("ossys:kernel/modules@0.7.0");
    expect(described.ok && described.value).toEqual(expect.arrayContaining(["ossys:kernel/modules@0.7.0", "  kill(title: string) -> result<_, error>", expect.stringMatching(/^ {2}record module-info \{ title: string, version: string/)]));
    expect(await modules.describeAsync("ossys:no/such@1.0.0")).toEqual({ ok: false, error: "not-found" });
  });
});

describe("event bus", () => {
  it("delivers in load order until a subscriber claims the event", async () => {
    const kernel = new Kernel(createTestHost());
    const seen: string[] = [];
    const sub = (title: string, claim: boolean) => userModule(title, [], {}, { events: ["test:topic/x"] }, {
      event: (topic, payload) => { seen.push(`${title}:${topic}:${payload[0]}`); return claim; },
    });
    await kernel.install(sub("A", false));
    await kernel.install(sub("B", true));
    await kernel.install(sub("C", false));
    await kernel.install(userModule("Deaf", [], {}, {}, { event: () => { seen.push("never"); } }));
    expect(await kernel.publish("test:topic/x", new Uint8Array([7]))).toBe(true);
    expect(seen).toEqual(["A:test:topic/x:7", "B:test:topic/x:7"]);
    expect(await kernel.publish("test:topic/unheard", new Uint8Array())).toBe(false);
  });

  it("announces startup after the boot modules have loaded", async () => {
    const seen: string[] = [];
    const host = createTestHost({
      a: userModule("A", [], {}, { events: ["ossys:system/startup"] }, { event: (t) => { seen.push(t); } }),
    });
    const kernel = new Kernel(host);
    await kernel.boot(["a"]);
    expect(seen).toEqual(["ossys:system/startup"]);
    // A module that will not load is left out, and the rest still load.
    let told = "";
    const partly = new Kernel(createTestHost({ a: { ...userModule("A", [], {}), init: (_ctx, args) => { told = args; return {}; } } }));
    const failed = await partly.boot(["missing", ["a", (soFar) => soFar.map((f) => f.name).join()]]);
    expect(failed.map((f) => f.name)).toEqual(["missing"]);
    expect(told).toBe("missing");
    expect(partly.enumerate().map((m) => m.title)).toContain("A");
  });
});

// (module (import "wasi_snapshot_preview1" "proc_exit" (func (param i32))))
const WASI_BINARY = new Uint8Array([
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  1, 5, 1, 0x60, 1, 0x7f, 0,
  2, 36, 1, 22, ...new TextEncoder().encode("wasi_snapshot_preview1"), 9, ...new TextEncoder().encode("proc_exit"), 0, 0,
]);
const EMPTY_BINARY = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

describe("processes", () => {
  async function spawnOne() {
    const s = await setup();
    const fs = await s.client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const procs = await s.client.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    const handles: FsDescriptor[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await fs.rootAsync();
      if (!r.ok) throw new Error("no root");
      handles.push(r.value);
    }
    return { ...s, procs, handles };
  }

  it("picks the personality from the binary's imports", async () => {
    expect(pickPersonality(await WebAssembly.compile(WASI_BINARY))).toBe("wasi");
    expect(pickPersonality(await WebAssembly.compile(EMPTY_BINARY))).toBeNull();
  });

  it("spawns a process with its own handle table and call buffer", async () => {
    const { host, kernel, procs, handles, made } = await spawnOne();
    const child = await procs.spawnAsync(WASI_BINARY, ["prog", "a"], [["K", "V"]], handles.slice(0, 3), [{ name: "/", dir: handles[3]! }]);
    if (!child.ok) throw new Error(`spawn failed: ${child.error}`);
    expect(await child.value.pidAsync()).toBe(2);
    expect(kernel.processes()).toEqual([{ pid: 2, ppid: 0, name: "prog", running: true }]);
    const { init } = host.started[0]!;
    expect(init).toMatchObject({ pid: 2, personality: "wasi", args: ["prog", "a"], env: [["K", "V"]], stdio: [1, 2, 3], preopens: [{ name: "/", handle: 4 }] });
    // The handles moved: the spawner no longer holds them.
    await expect(handles[0]!.writeAsync(new Uint8Array(1))).rejects.toThrow();

    // Drive the process's end of the call buffer from here, using the async form.
    const proc = new Client(new RingConn(init.sab), interfaces);
    const stdout = proc.wrap("ossys:fs/types@0.11.0#descriptor", init.stdio[1]!) as unknown as FsDescriptor;
    expect(await stdout.writeAsync(new TextEncoder().encode("from the process"))).toEqual({ ok: true, value: 16 });
    expect(made[1]!.written).toEqual(["from the process"]);
    // A process may look interfaces up (until per-app grants exist), getting its own handle.
    const fsFromProcess = await proc.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    expect(await fsFromProcess.rootAsync()).toMatchObject({ ok: true });

    const waiting = child.value.waitAsync();
    const before = Probe.dropped;
    void proc.core<KernelCore>().exitAsync(3);
    expect(await waiting).toEqual({ code: 3, signal: 0 });
    expect(host.started[0]!.terminated).toBe(true);
    // Its four inherited handles and the root it opened itself are all closed.
    expect(Probe.dropped).toBe(before + 5);
    expect(await child.value.waitAsync()).toEqual({ code: 3, signal: 0 });
    expect(await child.value.killAsync(9)).toEqual({ ok: false, error: "not-found" });
    await child.value.dropAsync();
    expect(kernel.processes()).toEqual([]);
  });

  it("reports processor time from each process's call buffer, and the system's uptime, busy time and load", async () => {
    const { host, kernel, procs, handles } = await spawnOne();
    const started = Date.now();
    const child = await procs.spawnAsync(WASI_BINARY, ["/bin/prog"], [], handles.slice(0, 3), []);
    if (!child.ok) throw new Error("spawn failed");
    const { init } = host.started[0]!;
    expect(init.cpu).toBe(0);
    expect(init.boot).toBeGreaterThan(Date.now() - 60_000);
    const header = new Int32Array(init.sab, 0, 8);
    // A new process is not running until its worker says so.
    expect(header[RUN_WORD]).toBe(0);
    expect((await procs.listAsync())[0]!.userTime).toBe(0n);
    const one = async () => (await procs.listAsync())[0]!;

    // Act as its worker: it has used a quarter of a second and is now waiting for the kernel.
    Atomics.store(header, RUN_WORD, 0);
    Atomics.store(header, CPU_WORD, 250_000);
    Atomics.store(header, 5, 3);
    const first = await one();
    expect(first).toMatchObject({ pid: 2, name: "prog", memory: 3n * 65536n, stopped: false, systemTime: 0n });
    expect(Number(first.userTime)).toBeGreaterThanOrEqual(250_000);
    expect(Number(first.userTime)).toBeLessThan(260_000);
    expect(Number(first.started)).toBeGreaterThanOrEqual(started);
    expect(Number(first.started)).toBeLessThanOrEqual(Date.now());
    // Waiting, it uses no more.
    await new Promise((r) => setTimeout(r, 60));
    expect((await one()).userTime).toBe(first.userTime);

    // Running again without a call: it is seen to use time as the clock goes.
    Atomics.store(header, RUN_WORD, runStamp());
    await new Promise((r) => setTimeout(r, 120));
    const running = Number((await one()).userTime - first.userTime);
    expect(running).toBeGreaterThan(100_000);
    expect(running).toBeLessThan(400_000);
    // What it publishes when it next waits is less than was guessed: the figure does not go back.
    Atomics.store(header, RUN_WORD, 0);
    Atomics.store(header, CPU_WORD, 300_000);
    expect(Number((await one()).userTime)).toBe(Number(first.userTime) + running);

    const shown = Number(first.userTime) + running;

    // Its calls are timed by the kernel: system time, and the kernel's own busy time.
    const proc = new Client(new RingConn(init.sab), interfaces);
    const own = await proc.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    const times = await own.timesAsync();
    expect(times).toMatchObject({ user: BigInt(shown), childrenUser: 0n, childrenSystem: 0n });
    expect(Number(times.system)).toBeGreaterThan(0);
    expect(Number((await one()).systemTime)).toBeGreaterThanOrEqual(Number(times.system));
    const a = kernel.stats();
    expect(a).toMatchObject({ processes: 1, memory: 3n * 65536n, userTime: BigInt(shown) });
    expect(Number(a.kernelTime)).toBeGreaterThanOrEqual(Number((await one()).systemTime) - 1000);
    expect(Number(a.bootTime)).toBeLessThanOrEqual(Date.now());
    expect(Number(a.bootTime)).toBeGreaterThan(Date.now() - 60_000);
    await new Promise((r) => setTimeout(r, 50));
    const b = await procs.statsAsync();
    expect(Number(b.uptime - a.uptime)).toBeGreaterThan(45_000);
    expect(Number(b.uptime - a.uptime)).toBeLessThan(2_000_000);
    expect(Number(b.bootTime - a.bootTime)).toBeLessThan(3);

    // The load: processor time used over time passed, damped. Two seconds' worth of work
    // moves the one-minute average by about 2/60, the five-minute one by 2/300.
    kernel.sampleLoad();
    const before = kernel.stats().load;
    await new Promise((r) => setTimeout(r, 200));
    Atomics.store(header, CPU_WORD, 300_000 + 2_000_000 + running);
    kernel.sampleLoad();
    const after = kernel.stats().load;
    expect((after[0] - before[0]) / 65536).toBeGreaterThan(0.025);
    expect((after[0] - before[0]) / 65536).toBeLessThan(0.04);
    expect((after[1] - before[1]) / 65536).toBeGreaterThan(0.005);
    expect((after[1] - before[1]) / 65536).toBeLessThan(0.008);
    expect(after[1]).toBeGreaterThan(after[2]);

    // The word is 32 bits of microseconds; the kernel counts the times it wraps.
    const base = 2_300_000 + running;
    for (let i = 1; i <= 5; i++) {
      Atomics.store(header, CPU_WORD, (base + i * 2 ** 30) | 0);
      expect((await one()).userTime).toBe(BigInt(base + i * 2 ** 30));
    }

    // When it ends, its time stays in the system's total.
    const total = kernel.stats().userTime;
    await child.value.killAsync(9);
    expect(await procs.listAsync()).toEqual([]);
    expect(kernel.stats()).toMatchObject({ processes: 0, memory: 0n, userTime: total });
  });

  it("kills a process and reports a crashed one", async () => {
    const { host, procs, handles } = await spawnOne();
    const child = await procs.spawnAsync(WASI_BINARY, ["a"], [], handles.slice(0, 3), []);
    if (!child.ok) throw new Error("spawn failed");
    expect(await child.value.killAsync(9)).toEqual({ ok: true, value: undefined });
    expect(await child.value.waitAsync()).toEqual({ code: 137, signal: 9 });
    expect(host.started[0]!.terminated).toBe(true);

    const b = await spawnOne();
    const second = await b.procs.spawnAsync(WASI_BINARY, ["b"], [], b.handles.slice(0, 3), []);
    if (!second.ok) throw new Error("spawn failed");
    b.host.started[0]!.crash("worker fell over");
    expect(await second.value.waitAsync()).toEqual({ code: 134, signal: 6 });
    expect(b.host.logs.join("\n")).toContain("pid 2 (b) crashed: worker fell over");
  });

  it("starts threads: workers calling as their process, its time theirs together, all ended with it", async () => {
    const { host, kernel, procs, handles } = await spawnOne();
    const child = await procs.spawnAsync(WASI_BINARY, ["/bin/prog"], [], handles.slice(0, 3), []);
    if (!child.ok) throw new Error("spawn failed");
    const main = host.started[0]!;
    const own = await new Client(new RingConn(main.init.sab), interfaces).lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    // The worker hands over what the thread needs (by message), then asks; the kernel passes it on untouched.
    kernel.threadImage(2, { marker: 1 });
    expect(await own.startThreadAsync()).toEqual({ ok: true, value: 3 });
    const first = host.started[1]!;
    expect(first.init).toMatchObject({ pid: 2, ppid: 0, args: ["/bin/prog"], thread: { tid: 3, image: { marker: 1 } } });
    expect(first.init.thread!.process).toBe(main.init.sab);
    expect(first.init.sab).not.toBe(main.init.sab);
    // It calls as the process, on a ring of its own.
    const thread = new Client(new RingConn(first.init.sab), interfaces);
    const ownT = await thread.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    expect((await ownT.listAsync()).map((p) => p.pid)).toEqual([2]);
    // One task, with its threads' time added up.
    Atomics.store(new Int32Array(main.init.sab, 0, 8), CPU_WORD, 50_000);
    Atomics.store(new Int32Array(first.init.sab, 0, 8), CPU_WORD, 100_000);
    expect((await procs.listAsync())[0]).toMatchObject({ pid: 2, threads: 2, userTime: 150_000n, running: false });
    Atomics.store(new Int32Array(first.init.sab, 0, 8), RUN_WORD, runStamp());
    expect((await procs.listAsync())[0]!.running).toBe(true);
    Atomics.store(new Int32Array(first.init.sab, 0, 8), RUN_WORD, 0);
    // A thread ends alone (its worker is stopped mid-call: no answer comes); what it used stays.
    void ownT.endThreadAsync(3);
    await expect.poll(() => first.terminated).toBe(true);
    const after = (await procs.listAsync())[0]!;
    expect(after.threads).toBe(1);
    expect(Number(after.userTime)).toBeGreaterThanOrEqual(150_000);
    expect(Number(after.userTime)).toBeLessThan(160_000);
    // The first thread may end before the others: the process goes on.
    kernel.threadImage(2, {});
    expect(await own.startThreadAsync()).toEqual({ ok: true, value: 4 });
    const second = host.started[2]!;
    void own.endThreadAsync(2);
    await expect.poll(() => main.terminated).toBe(true);
    expect((await procs.listAsync())[0]).toMatchObject({ pid: 2, threads: 1 });
    // Exit from any thread ends the process and every worker it has.
    kernel.threadImage(2, {});
    const last = new Client(new RingConn(second.init.sab), interfaces);
    expect(await (await last.lookupAsync<KernelProcess>("ossys:kernel/process@0.2")).startThreadAsync()).toEqual({ ok: true, value: 5 });
    void last.core<KernelCore>().exitAsync(5);
    expect(await child.value.waitAsync()).toEqual({ code: 5, signal: 0 });
    expect(host.started.map((w) => w.terminated)).toEqual([true, true, true, true]);
  });

  it("refuses binaries it cannot run and gives the handles back to nobody", async () => {
    const { procs, handles } = await spawnOne();
    const before = Probe.dropped;
    expect(await procs.spawnAsync(new Uint8Array([1, 2, 3]), ["x"], [], handles.slice(0, 3), [])).toEqual({ ok: false, error: "invalid" });
    expect(Probe.dropped).toBe(before + 3);
    const { procs: p2, handles: h2 } = await spawnOne();
    expect(await p2.spawnAsync(EMPTY_BINARY, ["x"], [], h2.slice(0, 3), [])).toEqual({ ok: false, error: "unsupported" });
    const { procs: p3, handles: h3 } = await spawnOne();
    expect(await p3.spawnAsync(WASI_BINARY, ["x"], [], h3.slice(0, 2), [])).toEqual({ ok: false, error: "invalid" });
  });

  it("compiles a program once: a start that comes while it is being compiled joins that compiling", async () => {
    const { procs, handles, client } = await spawnOne();
    const fs = await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const more: FsDescriptor[] = [];
    for (let i = 0; i < 3; i++) { const r = await fs.rootAsync(); if (r.ok) more.push(r.value); }
    const compile = vi.spyOn(WebAssembly, "compile");
    try {
      const both = await Promise.all([handles, more].map((h) => procs.spawnAsync(WASI_BINARY.slice(), ["a"], [], h.slice(0, 3), [])));
      expect(both.map((c) => c.ok)).toEqual([true, true]);
      expect(compile).toHaveBeenCalledTimes(1);
      // What is not a program is not kept.
      for (let i = 0; i < 2; i++) expect((await procs.spawnAsync(new Uint8Array([1, 2, 3]), ["x"], [], [], [])).ok).toBe(false);
      expect(compile).toHaveBeenCalledTimes(3);
    } finally {
      compile.mockRestore();
    }
  });

  it("starts a program by its path: read by the kernel, a script's interpreter followed, nothing read twice from a read-only filing system", async () => {
    const { host, procs, handles, client, kernel } = await spawnOne();
    const files: Record<string, Uint8Array> = { "bin/prog": WASI_BINARY, "apps/run": new TextEncoder().encode("#!/bin/prog -x\nrest") };
    let reads = 0;
    const open = (path: string) => {
      let left: Uint8Array | undefined = files[path];
      return {
        stat: () => ({ ok: true, value: { kind: "regular", size: BigInt(files[path]!.length), mtimeNs: 1n, mode: 0o755, ino: BigInt(Object.keys(files).indexOf(path)), dev: 2n, nlink: 1 } }),
        statFs: () => ({ ok: true, value: { fsType: "t", label: "t", dev: 2n, blockSize: 1, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: true } }),
        read: () => { reads++; const now = left ?? new Uint8Array(); left = undefined; return { ok: true, value: now }; },
      };
    };
    const tree = { openAt: (path: string) => (files[path] ? { ok: true, value: open(path) } : { ok: false, error: "noent" }) };
    expect((await kernel.install({
      manifest: { title: "FileSwitch", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: ["ossys:fs/fileswitch@0.11.0"], imports: [] },
      init: () => ({ exports: { "ossys:fs/fileswitch@0.11.0": { root: () => ({ ok: true, value: tree }) } as never } }),
    })).ok).toBe(true);
    const fs = await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const three = async () => { const out: FsDescriptor[] = []; for (let i = 0; i < 3; i++) { const r = await fs.rootAsync(); if (r.ok) out.push(r.value); } return out; };
    const first = await procs.startAsync("/apps/run", ["run", "a"], undefined, "/home", handles.slice(0, 3), [], 0);
    expect(first.ok).toBe(true);
    expect(host.started[0]!.init).toMatchObject({ args: ["/bin/prog", "-x", "/apps/run", "a"], env: [["PWD", "/home"]], preopens: [{ name: "/" }] });
    // The script's first read, then the program's two (its bytes, and the end).
    expect(reads).toBe(3);
    expect((await procs.startAsync("/bin/prog", ["prog"], [["A", "b"]], "", await three(), [], 0)).ok).toBe(true);
    expect(host.started[1]!.init.env).toEqual([["A", "b"], ["PWD", "/"]]);
    expect(reads).toBe(3);
    const before = Probe.dropped;
    expect(await procs.startAsync("/bin/none", ["none"], undefined, "/", await three(), [], 0)).toEqual({ ok: false, error: "not-found" });
    expect(Probe.dropped).toBe(before + 3);
    // A process's child is in its parent's session and group unless it asks for its own.
    const parent = new Client(new RingConn(host.started[0]!.init.sab), interfaces);
    const theirs = await parent.lookupAsync<KernelProcess>("ossys:kernel/process@0.3");
    const pfs = await parent.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const own = async () => { const out: FsDescriptor[] = []; for (let i = 0; i < 3; i++) { const r = await pfs.rootAsync(); if (r.ok) out.push(r.value); } return out; };
    for (const options of [0, KernelStartOptions.newSession]) expect((await theirs.startAsync("/bin/prog", ["prog"], undefined, "/", await own(), [], options)).ok).toBe(true);
    const list = await procs.listAsync();
    expect(list.map((p) => [p.pid, p.ppid, p.group, p.session])).toEqual([[2, 0, 2, 2], [3, 0, 3, 3], [4, 2, 2, 2], [5, 2, 5, 5]]);
  });

  it("keys compiled programs by their contents: the same bytes at another path or date are compiled once, changed bytes never reuse", async () => {
    const { host, procs, client, kernel } = await spawnOne();
    // (WASI_BINARY with a custom section at its end: two bytes of it changed give another program of the same size.)
    const marked = (b: number) => new Uint8Array([...WASI_BINARY, 0, 4, 1, 0x78, b, 0]);
    const files: Record<string, { bytes: Uint8Array; mtime: bigint }> = { "bin/a": { bytes: marked(1), mtime: 1n }, "usr/b": { bytes: marked(1), mtime: 9n }, "home/c": { bytes: marked(1), mtime: 1n } };
    const writable = (path: string) => path.startsWith("home/");
    const tree = { openAt: (path: string) => {
      const f = files[path];
      if (!f) return { ok: false, error: "noent" };
      let left: Uint8Array | undefined = f.bytes;
      return { ok: true, value: {
        stat: () => ({ ok: true, value: { kind: "regular", size: BigInt(f.bytes.length), mtimeNs: f.mtime, mode: 0o755, ino: BigInt(Object.keys(files).indexOf(path)), dev: 2n, nlink: 1 } }),
        statFs: () => ({ ok: true, value: { fsType: "t", label: "t", dev: 2n, blockSize: 1, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: !writable(path) } }),
        read: () => { const now = left ?? new Uint8Array(); left = undefined; return { ok: true, value: now }; },
      } };
    } };
    expect((await kernel.install({
      manifest: { title: "FileSwitch", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: ["ossys:fs/fileswitch@0.11.0"], imports: [] },
      init: () => ({ exports: { "ossys:fs/fileswitch@0.11.0": { root: () => ({ ok: true, value: tree }) } as never } }),
    })).ok).toBe(true);
    // The host's compile is handed the bytes and their SHA-256; one that fails is no answer (the kernel compiles them).
    const asked: string[] = [];
    host.compile = (image, hash) => { asked.push(hash); return asked.length === 1 ? WebAssembly.compile(image as Uint8Array<ArrayBuffer>) : Promise.reject(new Error("no")); };
    const hex = async (b: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", b as Uint8Array<ArrayBuffer>))].map((x) => x.toString(16).padStart(2, "0")).join("");
    const fs = await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const three = async () => { const out: FsDescriptor[] = []; for (let i = 0; i < 3; i++) { const r = await fs.rootAsync(); if (r.ok) out.push(r.value); } return out; };
    const start = async (path: string) => (await procs.startAsync(path, ["p"], [], "/", await three(), [], 0)).ok;
    for (const path of ["/bin/a", "/usr/b", "/home/c"]) expect(await start(path)).toBe(true);
    expect(asked).toEqual([await hex(marked(1))]);
    // Rewritten in place with its size and date kept (cp -p): read and hashed again, and compiled as what it now is.
    files["home/c"]!.bytes = marked(2);
    expect(await start("/home/c")).toBe(true);
    expect(asked).toEqual([await hex(marked(1)), await hex(marked(2))]);
    expect(host.started.at(-1)!.init.module).not.toBe(host.started[0]!.init.module);
    expect(host.started.slice(0, 3).every((s) => s.init.module === host.started[0]!.init.module)).toBe(true);
  });

  it("starts a file a personality recognises as its table says; one turned off refuses new starts and leaves those running", async () => {
    const { host, procs, client, kernel } = await spawnOne();
    // (A program that imports only `from`, as /usr/bin/node does ossys_node.)
    const only = (from: string) => Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, from.length + 6, 1, from.length, ...new TextEncoder().encode(from), 1, 0x78, 0, 0]);
    const files: Record<string, Uint8Array> = { "bin/emu": only("ossys"), "bin/node": only("ossys_node"), "home/doc,ab1": new TextEncoder().encode("PRINT 1\n"), "home/notes": new TextEncoder().encode("text\n") };
    const open = (path: string) => {
      let left: Uint8Array | undefined = files[path];
      return {
        stat: () => ({ ok: true, value: { kind: "regular", size: BigInt(files[path]!.length), mtimeNs: 1n, mode: 0o755, ino: BigInt(Object.keys(files).indexOf(path)), dev: 2n, nlink: 1 } }),
        statFs: () => ({ ok: true, value: { fsType: "t", label: "t", dev: 2n, blockSize: 1, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: true } }),
        read: () => { const now = left ?? new Uint8Array(); left = undefined; return { ok: true, value: now }; },
      };
    };
    await kernel.install({
      manifest: { title: "FileSwitch", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: ["ossys:fs/fileswitch@0.11.0"], imports: [] },
      init: () => ({ exports: { "ossys:fs/fileswitch@0.11.0": { root: () => ({ ok: true, value: { openAt: (p: string) => (files[p] ? { ok: true, value: open(p) } : { ok: false, error: "noent" }) } }) } as never } }),
    });
    const off = new Set<string>(), asked: string[] = [];
    expect((await kernel.install({
      manifest: { title: "Personalities", version: "0.2.0", kind: "js", entry: "", isolation: "kernel", exports: ["ossys:system/personalities@0.4.0"], imports: [] },
      init: () => ({ exports: { "ossys:system/personalities@0.4.0": {
        list: () => [],
        recognise: (name: string, head: Uint8Array) => (name.endsWith(",ab1") && head.length === 8 ? ok(["/bin/emu", "-run"]) : err("not-found")),
        refused: (name: string) => { asked.push(name); return off.has(name) ? `${name} programs are turned off` : undefined; },
      } as never } }),
    })).ok).toBe(true);
    const fs = await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const three = async () => { const out: FsDescriptor[] = []; for (let i = 0; i < 3; i++) { const r = await fs.rootAsync(); if (r.ok) out.push(r.value); } return out; };
    // Started as a "#!" script is: the table's words, then the file and its arguments. A POSIX program asks nothing more.
    expect((await procs.startAsync("/home/doc,ab1", ["doc,ab1", "a"], [], "/home", await three(), [], 0)).ok).toBe(true);
    expect(host.started[0]!.init).toMatchObject({ personality: "posix", args: ["/bin/emu", "-run", "/home/doc,ab1", "a"] });
    expect(host.started[0]!.init.refused).toBeUndefined();
    expect(await procs.startAsync("/home/notes", ["notes"], [], "/", await three(), [], 0)).toEqual({ ok: false, error: "invalid" });
    const running = await procs.startAsync("/bin/node", ["node"], [], "/", await three(), [], 0);
    expect(running.ok && host.started[1]!.init.refused).toBeUndefined();
    // Turned off: what starts only says so (its worker writes it and ends, 126); what runs carries on.
    off.add("node");
    expect((await procs.startAsync("/bin/node", ["node"], [], "/", await three(), [], 0)).ok).toBe(true);
    expect(host.started[2]!.init).toMatchObject({ personality: "node", refused: "node programs are turned off" });
    expect(host.started[1]!.terminated).toBe(false);
    expect(asked).toEqual(["node", "node"]);
  });

  it("holds a program marked as a confined personality's, and what it starts, to its reach and its own tree; others as before", async () => {
    const { host, kernel, client, procs, handles } = await spawnOne();
    const PROCESS = "ossys:kernel/process@0.7.0";
    // WASI_BINARY with the custom section "ossys.confine" naming "tst" (as a confined personality's recipe marks its program).
    const name = new TextEncoder().encode("ossys.confine"), tst = new TextEncoder().encode("tst");
    const marked = Uint8Array.from([...WASI_BINARY, 0, 1 + name.length + tst.length, name.length, ...name, ...tst]);
    const files: Record<string, Uint8Array> = { "bin/allowed": WASI_BINARY, "bin/other": WASI_BINARY };
    const ino = (path: string) => BigInt(Object.keys(files).indexOf(path) + 1);
    await kernel.install({
      manifest: { title: "FileSwitch", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: ["ossys:fs/fileswitch@0.11.0"], imports: [] },
      init: () => ({ exports: { "ossys:fs/fileswitch@0.11.0": { root: () => ok({ openAt: (p: string) => {
        let left: Uint8Array | undefined = files[p];
        return left ? ok({ stat: () => ok({ kind: "regular", size: 0n, mtimeNs: 0n, mode: 0o755, ino: ino(p), dev: 2n, nlink: 1 }), statFs: () => ok({ fsType: "t", label: "t", dev: 2n, blockSize: 1, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: false }), read: () => { const now = left ?? new Uint8Array(); left = undefined; return ok(now); } }) : err("noent");
      } }) } as never } }),
    });
    await kernel.install({
      manifest: { title: "Personalities", version: "0.2.0", kind: "js", entry: "", isolation: "kernel", exports: ["ossys:system/personalities@0.4.0"], imports: [] },
      init: () => ({ exports: { "ossys:system/personalities@0.4.0": {
        refused: () => undefined,
        confinement: (n: string) => (n === "tst" ? ok({ interfaces: [["ossys:kernel/process", ["list", "kill", "start", "get-group"]]], files: [["/home", true]], starts: [[2n, ino("bin/allowed")]], commands: [] }) : err("not-found")),
      } as never } }),
    });
    const spawned = async (image: Uint8Array, stdio: FsDescriptor[]) => {
      const r = await procs.spawnAsync(image, ["p"], [], stdio, []);
      if (!r.ok) throw new Error(r.error);
      const { init } = host.started.at(-1)!, conn = new RingConn(init.sab);
      return { pid: init.pid, proc: new Client(conn, interfaces), conn };
    };
    const free = await spawned(WASI_BINARY, handles.slice(0, 3));
    const more: FsDescriptor[] = [];
    for (let i = 0; i < 3; i++) { const r = await (await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3")).rootAsync(); if (r.ok) more.push(r.value); }
    const held = await spawned(marked, more);
    // Only what its reach names is there to look up, and of that only the methods named: bound or not.
    expect(await held.proc.core<KernelCore>().lookupAsync("ossys:fs/filesystem@0.3")).toEqual({ ok: false, error: "denied" });
    expect(await held.proc.core<KernelCore>().bindAsync(PROCESS, "spawn")).toEqual({ ok: false, error: "denied" });
    expect(await held.proc.core<KernelCore>().bindAsync(PROCESS, "kill")).toMatchObject({ ok: true });
    const mine = await held.proc.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    const spawnId = await client.core<KernelCore>().bindAsync(PROCESS, "spawn");
    if (!spawnId.ok) throw new Error("no spawn");
    expect((await held.conn.callAsync(spawnId.value, (mine as unknown as Stub).handle, new Uint8Array())).status).toBe("no-such-method");
    // It sees and signals only its own confinement's processes; the program its reach names starts, held likewise; no other does.
    expect((await mine.listAsync()).map((p) => p.pid)).toEqual([held.pid]);
    expect(await mine.killAsync(free.pid, 0)).toEqual({ ok: false, error: "not-found" });
    expect(await mine.getGroupAsync(free.pid)).toEqual({ ok: false, error: "not-found" });
    expect(await mine.killAsync(held.pid, 0)).toEqual({ ok: true, value: undefined });
    const own = (n: number) => held.proc.wrap("ossys:fs/types@0.11.0#descriptor", n) as unknown as FsDescriptor;
    expect(await mine.startAsync("/bin/other", ["other"], [], "/home", [], [], 0)).toEqual({ ok: false, error: "denied" });
    expect(await mine.startAsync("/bin/allowed", ["allowed"], [], "/home", [own(1), own(2), own(3)], [], 0)).toMatchObject({ ok: true });
    const child = new Client(new RingConn(host.started.at(-1)!.init.sab), interfaces);
    expect(host.started.at(-1)!.init.args).toEqual(["allowed"]);
    expect(await child.core<KernelCore>().lookupAsync("ossys:fs/filesystem@0.3")).toEqual({ ok: false, error: "denied" });
    // An unconfined process is as it was: everything to look up and bind, every process to see.
    expect(await free.proc.core<KernelCore>().lookupAsync("ossys:fs/filesystem@0.3")).toMatchObject({ ok: true });
    expect(await free.proc.core<KernelCore>().bindAsync(PROCESS, "spawn")).toMatchObject({ ok: true });
    const theirs = await free.proc.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    expect((await theirs.listAsync()).map((p) => p.pid)).toEqual([free.pid, held.pid, held.pid + 1]);
    expect((await mine.listAsync()).map((p) => p.pid)).toEqual([held.pid, held.pid + 1]);
    expect(await theirs.killAsync(held.pid, 0)).toEqual({ ok: true, value: undefined });
    // A second entry into the same personality is a tree of its own: the two neither see nor signal each other.
    const fresh: FsDescriptor[] = [];
    for (let i = 0; i < 3; i++) { const r = await (await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3")).rootAsync(); if (r.ok) fresh.push(r.value); }
    const second = await spawned(marked, fresh);
    expect((await mine.listAsync()).map((p) => p.pid)).toEqual([held.pid, held.pid + 1]);
    expect(await mine.killAsync(second.pid, 0)).toEqual({ ok: false, error: "not-found" });
    // A personality with no description is not started at all.
    files["bin/nameless"] = Uint8Array.from([...WASI_BINARY, 0, 1 + name.length + 3, name.length, ...name, ...new TextEncoder().encode("zzz")]);
    expect(await procs.spawnAsync(files["bin/nameless"]!, ["p"], [], [], [])).toMatchObject({ ok: false });
  });

  it("names an unconfined personality's process, and what it starts, by the personality, for showing only (ADR 0138); a native one by none", async () => {
    const { host, client, kernel, procs } = await spawnOne();
    const name = new TextEncoder().encode("ossys.confine"), tst = new TextEncoder().encode("tst");
    const marked = Uint8Array.from([...WASI_BINARY, 0, 1 + name.length + tst.length, name.length, ...name, ...tst]);
    // (The user has not chosen to confine it. `refused` answers with the caller's personality, so a process can be asked.)
    await kernel.install({
      manifest: { title: "Personalities", version: "0.3.0", kind: "js", entry: "", isolation: "kernel", exports: ["ossys:system/personalities@0.4.0"], imports: [] },
      init: () => ({ exports: { "ossys:system/personalities@0.4.0": {
        refused: (_n: string, caller: Caller) => caller.personality, confinement: (n: string) => err(n === "tst" ? "unconfined" : "not-found"),
      } as never } }),
    });
    const whose = async (image: Uint8Array) => {
      const stdio: FsDescriptor[] = [];
      for (let i = 0; i < 3; i++) { const r = await (await client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3")).rootAsync(); if (r.ok) stdio.push(r.value); }
      const r = await procs.spawnAsync(image, ["p"], [], stdio, []);
      if (!r.ok) throw new Error(r.error);
      const proc = new Client(new RingConn(host.started.at(-1)!.init.sab), interfaces);
      const p = await proc.lookupAsync<SystemPersonalities>("ossys:system/personalities@0.3");
      // (Unconfined: everything to look up, as any program.)
      return [await p.refusedAsync("x"), (await proc.core<KernelCore>().lookupAsync("ossys:fs/filesystem@0.3")).ok];
    };
    expect(await whose(marked)).toEqual(["tst", true]);
    expect(await whose(WASI_BINARY)).toEqual([undefined, true]);
  });
});

describe("probeCaps", () => {
  it("reports nothing for an empty scope", () => {
    expect(probeCaps({})).toEqual({ crossOriginIsolated: false, sharedArrayBuffer: false, nestedWorkers: false });
  });

  it("detects a usable SharedArrayBuffer and Worker", () => {
    expect(probeCaps({ crossOriginIsolated: true, SharedArrayBuffer, Worker: class {} }))
      .toEqual({ crossOriginIsolated: true, sharedArrayBuffer: true, nestedWorkers: true });
  });
});

describe("taskName", () => {
  it("names a task by its program, its script, or its application", async () => {
    const { taskName } = await import("../src/kernel.ts");
    expect(taskName(["/bin/bash"])).toBe("bash");
    expect(taskName(["sleep", "100"])).toBe("sleep");
    expect(taskName(["/bin/python", "/bin/ps", "-A"])).toBe("ps");
    expect(taskName(["/bin/python-sci", "/home/plot.py"])).toBe("plot.py");
    expect(taskName(["/bin/python", "/apps/!Edit/!Run.py", "/home/a.txt"])).toBe("Edit");
    expect(taskName(["/apps/!Draw/!Run"])).toBe("Draw");
    expect(taskName(["/apps/!Edit/!RunImage", "/home/a.txt"])).toBe("Edit");
    expect(taskName(["/bin/sh", "/apps/!Edit/!Run"])).toBe("Edit");
    expect(taskName(["/bin/python", "/apps/!Paint/!RunImage.py"])).toBe("Paint");
    expect(taskName(["/apps/!Edit/!RunImages"])).toBe("!RunImages");
    expect(taskName(["/bin/qjs", "/apps/Utilities/!Tasks/!Run.js"])).toBe("Tasks");
    expect(taskName(["/bin/python", "-c", "pass"])).toBe("python");
    expect(taskName(["/bin/bash", "script.sh"])).toBe("script.sh");
    expect(taskName([])).toBe("?");
  });
});

describe("lookup grants", () => {
  const WINDOWS = "ossys:desktop/windows@0.2.0";
  const ADMIN = "ossys:system/service-admin@0.1";
  /** A module exporting a privileged interface (only its workspace call is answered), and one ordinary interface. */
  const privileged: ModuleDefinition = {
    manifest: { title: "Priv", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [WINDOWS, CON], grantOnly: [WINDOWS], imports: [] },
    init: () => ({ exports: { [WINDOWS]: { workspace: () => 7 } as never, [CON]: {} as never } }),
  };
  const SCRIPT = new TextEncoder().encode("#!/bin/python\nprint(1)\n");

  /**
   * The kernel with Priv and a stand-in FileSwitch whose files are each an inode of their own (a link opened, and
   * stat'd, as its target), and `start`, which starts a program by its path and gives a client calling as that process.
   */
  async function withTree(extra: ModuleInstance = {}, more: Record<string, Uint8Array> = {}) {
    const s = await setup();
    expect((await s.kernel.install(privileged)).ok).toBe(true);
    const files: Record<string, Uint8Array> = {
      "bin/python": WASI_BINARY, "bin/sh": WASI_BINARY, "home/evil": WASI_BINARY, "apps/!Tool/!RunImage": WASI_BINARY,
      "apps/Utilities/!TaskList/!RunImage.py": SCRIPT, "home/x.py": SCRIPT, "home/evil.py": SCRIPT, ...more,
    };
    const links: Record<string, string> = { "home/link": "/apps/!Tool/!RunImage", "apps/Utilities/!TaskList/evil.py": "/home/evil.py" };
    const real = (path: string) => (links[path] ?? `/${path}`).slice(1);
    const stat = (p: string) => ok({ kind: "regular", size: BigInt(files[p]!.length), mtimeNs: 1n, mode: 0o755, ino: BigInt(Object.keys(files).indexOf(p) + 1), dev: 2n, nlink: 1 });
    const tree = {
      openAt: (path: string) => {
        const p = real(path);
        let left: Uint8Array | undefined = files[p];
        return left ? ok({ stat: () => stat(p), statFs: () => ok({ fsType: "t", label: "t", dev: 2n, blockSize: 1, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: true }),
          read: () => { const now = left ?? new Uint8Array(); left = undefined; return ok(now); } }) : err("noent");
      },
      statAt: (path: string) => (files[real(path)] ? stat(real(path)) : err("noent")),
      realPathAt: (path: string) => (files[real(path)] ? ok(`/${real(path)}`) : err("noent")),
    };
    expect((await s.kernel.install({
      manifest: { title: "FileSwitch", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: ["ossys:fs/fileswitch@0.11.0"], imports: [] },
      init: () => ({ exports: { "ossys:fs/fileswitch@0.11.0": { root: () => ok(tree) } as never }, ...extra }),
    })).ok).toBe(true);
    const fs = await s.client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const procs = await s.client.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    const three = async () => { const out: FsDescriptor[] = []; for (let i = 0; i < 3; i++) { const r = await fs.rootAsync(); if (r.ok) out.push(r.value); } return out; };
    const start = async (path: string, args: string[], env: [string, string][] = [], preopens: { name: string; dir: FsDescriptor }[] = []) => {
      const r = await procs.startAsync(path, args, env, "/", await three(), preopens, 0);
      if (!r.ok) throw new Error(`${path}: ${r.error}`);
      const { init } = s.host.started.at(-1)!;
      return { init, proc: new Client(new RingConn(init.sab), interfaces) };
    };
    return { ...s, fs, start };
  }
  const lookup = (proc: Client, name: string) => proc.core<KernelCore>().lookupAsync(name);

  it("grants by the program the kernel started, never by the name it was given or a look-alike path", async () => {
    const s = await withTree();
    // A directory covers the programs in it; the interface is named by any compatible version.
    expect(s.kernel.grant("/apps/Utilities/!TaskList", "ossys:desktop/windows@0.1")).toBe(true);
    expect(s.kernel.grant("/apps/!Tool", WINDOWS)).toBe(true);
    for (const [path, args] of [["/apps/Utilities/!TaskList/!RunImage.py", ["!RunImage.py"]], ["/bin/python", ["/bin/python", "/apps/Utilities/!TaskList/!RunImage.py"]], ["/apps/!Tool/!RunImage", ["/apps/!Tool/!RunImage"]]] as const) {
      const { proc } = await s.start(path, [...args]);
      expect(await lookup(proc, WINDOWS), args.join(" ")).toMatchObject({ ok: true });
    }
    // Another program under a granted program's name, or under Python's; a shell's script; a link to a granted program
    // or one in a granted directory leading out of it; look-alike paths.
    for (const [path, args] of [
      ["/home/evil", ["/apps/!Tool/!RunImage"]], ["/home/evil", ["/bin/python", "/apps/Utilities/!TaskList/!RunImage.py"]], ["/bin/sh", ["/bin/sh", "/apps/Utilities/!TaskList/!RunImage.py"]],
      ["/bin/python", ["/home/evil/bin/python", "/apps/Utilities/!TaskList/!RunImage.py"]], ["/home/link", ["/home/link"]], ["/bin/python", ["/bin/python", "/apps/Utilities/!TaskList/evil.py"]], ["/bin/python", ["/bin/python", "/home/x.py"]],
      ["/bin/python", ["/bin/python", "-c", "/apps/Utilities/!TaskList/!RunImage.py"]], ["/bin/python", ["/bin/python", "/apps/Utilities/!TaskList/../../../home/x.py"]], ["/bin/python", ["/bin/python"]],
    ] as const) {
      const { proc } = await s.start(path, [...args]);
      expect(await lookup(proc, WINDOWS), `${path}: ${args.join(" ")}`).toEqual({ ok: false, error: "denied" });
    }
    // Taken away, a grant is gone for a program running; ordinary interfaces are unaffected.
    const { proc } = await s.start("/apps/!Tool/!RunImage", ["/apps/!Tool/!RunImage"]);
    expect(s.kernel.ungrant("/apps/!Tool", WINDOWS)).toBe(true);
    expect(await lookup(proc, WINDOWS)).toEqual({ ok: false, error: "denied" });
    expect(await lookup(proc, "ossys:io/console@0.1")).toMatchObject({ ok: true });
    // Nothing but a whole, plain path can be granted.
    expect(s.kernel.grant("tool.py", WINDOWS)).toBe(false);
    expect(s.kernel.grant("/home/../apps", WINDOWS)).toBe(false);
    expect(s.kernel.grant("/home", "rubbish")).toBe(false);
  });

  it("lets a POSIX program granted ossys:kernel/attach ask to trace a plain POSIX program, which is given its handle; nobody else, and nothing else (ptrace's attach, ADR 0150)", async () => {
    // (module (import "ossys" "x" (func))), and the same marked as a confined personality's.
    const POSIX = Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, 11, 1, 5, ...new TextEncoder().encode("ossys"), 1, 0x78, 0, 0]);
    const name = new TextEncoder().encode("ossys.confine"), tst = new TextEncoder().encode("tst");
    const s = await withTree({}, { "bin/dbg": POSIX, "bin/prog": POSIX, "bin/svc": POSIX, "bin/held": Uint8Array.from([...POSIX, 0, 1 + name.length + tst.length, name.length, ...name, ...tst]) });
    expect((await s.kernel.install({
      manifest: { title: "Personalities", version: "0.2.0", kind: "js", entry: "", isolation: "kernel", exports: ["ossys:system/personalities@0.4.0"], imports: [] },
      init: () => ({ exports: { "ossys:system/personalities@0.4.0": { refused: () => undefined, confinement: () => ok({ interfaces: [["ossys:kernel/process", ["queue-signal", "take-high-signal"]]], files: [], starts: [], commands: [] }) } as never } }),
    })).ok).toBe(true);
    const started = async (path: string) => { const { init, proc } = await s.start(path, [path]); return { pid: init.pid, stdin: init.stdio[0]!, attach: init.attach, procs: await proc.lookupAsync<KernelProcess>("ossys:kernel/process@0.2") }; };
    // (A program started while nothing holds the grant: its worker is told so, loads no part of ptrace, and it is never attached to.)
    s.kernel.grant("/bin/svc", "ossys:system/services");
    const early = await started("/bin/prog");
    s.kernel.grant("/bin/dbg", "ossys:kernel/attach");
    const dbg = await started("/bin/dbg"), prog = await started("/bin/prog"), other = await started("/bin/prog"), wasi = await started("/bin/sh"), svc = await started("/bin/svc"), held = await started("/bin/held");
    const denied = { ok: false, error: "denied" };
    // Without the grant; of itself; of a program of another personality, one that holds a grant (a service), a confined one; by a confined one; with no handle of its own; of nobody.
    expect(await prog.procs.queueSignalAsync(other.pid, 32, prog.stdin)).toEqual(denied);
    expect([early.attach, prog.attach]).toEqual([false, true]);
    for (const target of [dbg, wasi, svc, held, early]) expect(await dbg.procs.queueSignalAsync(target.pid, 32, dbg.stdin), String(target.pid)).toEqual(denied);
    expect(await held.procs.queueSignalAsync(prog.pid, 32, held.stdin)).toEqual(denied);
    expect(await dbg.procs.queueSignalAsync(prog.pid, 32, 9999)).toEqual(denied);
    expect(await dbg.procs.queueSignalAsync(9999, 32, dbg.stdin)).toEqual({ ok: false, error: "not-found" });
    expect(await prog.procs.takeHighSignalAsync(0xffffffff)).toBeUndefined();
    // Granted, of a plain program: it is told once, who asks and the handle it now holds, however often it is asked meanwhile; a second asker is refused.
    const second = await started("/bin/dbg");
    for (let i = 0; i < 2; i++) expect(await dbg.procs.queueSignalAsync(prog.pid, 32, dbg.stdin)).toEqual({ ok: true, value: undefined });
    expect(await second.procs.queueSignalAsync(prog.pid, 32, second.stdin)).toEqual(denied);
    const asked = await prog.procs.takeHighSignalAsync(0);
    expect(asked).toMatchObject({ signal: 32, pid: dbg.pid, queued: true });
    expect(asked!.value).toBeGreaterThan(0);
    expect(await prog.procs.takeHighSignalAsync(0)).toBeUndefined();
    // Signal 32 is still no signal to send.
    expect(await dbg.procs.killAsync(prog.pid, 32)).toEqual({ ok: false, error: "invalid" });
  });

  it("starts a program a grant covers with a safe environment, its own APP and the real root; exec decides again from the file", async () => {
    const s = await withTree();
    s.kernel.grant("/apps/Utilities/!TaskList", WINDOWS);
    s.kernel.grant("/apps/!Tool", WINDOWS);
    const given: [string, string][] = [["HOME", "/home"], ["PYTHONPATH", "/home"], ["LD_LIBRARY_PATH", "/home"], ["BASH_ENV", "/home/x"], ["APP", "/home"]];
    const other = await s.fs.rootAsync();
    if (!other.ok) throw new Error("no root");
    // (Python found by PATH, as a shell finds it: given as /bin's, the file the kernel loaded, so that Python does not look
    // along the caller's PATH for its library.)
    const { init, proc } = await s.start("/bin/python", ["python", "/apps/Utilities/!TaskList/!RunImage.py"], given, [{ name: "/", dir: other.value }]);
    expect(init.args[0]).toBe("/bin/python");
    expect(init.env).toEqual([["HOME", "/home"], ["PWD", "/"], ["PYTHONNOUSERSITE", "1"], ["APP", "/apps/Utilities/!TaskList"]]);
    // Its "/" is FileSwitch's root, not the directory it was given.
    expect(init.preopens.map((p) => p.name)).toEqual(["/"]);
    const slash = proc.wrap("ossys:fs/types@0.11.0#descriptor", init.preopens[0]!.handle) as unknown as FsDescriptor;
    expect(await slash.realPathAtAsync("home/x.py")).toEqual({ ok: true, value: "/home/x.py" });
    // A program no grant covers starts with what it was given.
    expect((await s.start("/home/evil", ["/home/evil"], given)).init.env).toEqual([...given, ["PWD", "/"]]);
    // exec: the same process running a program under the granted name has no grant; running the granted program, it has.
    for (const [file, granted] of [["home/evil", false], ["apps/!Tool/!RunImage", true]] as const) {
      const { init: plain, proc: caller } = await s.start("/home/evil", ["/home/evil"]);
      const root = await (await caller.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
      const exe = root.ok ? await root.value.openAtAsync(file, 0, 0) : root;
      if (!exe.ok) throw new Error("no exe");
      const before = s.host.started.length;
      void (await caller.lookupAsync<KernelProcess>("ossys:kernel/process@0.2")).execAsync(exe.value, ["/apps/!Tool/!RunImage"], [], plain.stdio, [["/", plain.preopens[0]!.handle]], new Uint8Array());
      await vi.waitFor(() => expect(s.host.started.length).toBe(before + 1));
      const now = new Client(new RingConn(s.host.started.at(-1)!.init.sab), interfaces);
      expect(await lookup(now, WINDOWS), file).toMatchObject({ ok: granted });
    }
  });

  it("leaves modules to their imports", async () => {
    const s = await setup();
    expect((await s.kernel.install(privileged)).ok).toBe(true);
    const importer: { client?: Client } = {};
    expect((await s.kernel.install(userModule("Importer", [WINDOWS], importer))).ok).toBe(true);
    expect(await importer.client!.core<KernelCore>().lookupAsync("ossys:desktop/windows@0.1")).toMatchObject({ ok: true });
    // A module that does not import it is refused, grant or none.
    s.kernel.grant("/apps", WINDOWS);
    expect(await s.client.core<KernelCore>().lookupAsync("ossys:desktop/windows@0.1")).toEqual({ ok: false, error: "denied" });
    // A module cannot mark as privileged what it does not export.
    expect(await s.kernel.install({ ...privileged, manifest: { ...privileged.manifest, title: "Bad", exports: [CON], grantOnly: [WINDOWS] } })).toEqual({ ok: false, error: "invalid" });
  });

  it("runs a trusted command only for a module or a process granted the services administration interface", async () => {
    const ran: string[] = [];
    const s = await withTree();
    const commands = { commands: [{ name: "power", syntax: "*power", help: "", trusted: true }, { name: "look", syntax: "*look", help: "" }] };
    expect((await s.kernel.install(userModule("Cmds", [], {}, commands, { command: (name) => { ran.push(name); return 0; } }))).ok).toBe(true);
    const as = async (path: string) => {
      const { init, proc } = await s.start(path, [path]);
      return { modules: await proc.lookupAsync<KernelModules>("ossys:kernel/modules@0.2"), out: proc.wrap("ossys:fs/types@0.11.0#descriptor", init.stdio[1]!) as unknown as FsDescriptor };
    };
    const { modules, out } = await as("/home/evil");
    // A plain program: the trusted command, and the module manager's own powers, are refused; the rest runs.
    expect(await modules.runCommandAsync("power", out)).toEqual({ ok: false, error: "denied" });
    expect(await modules.runCommandAsync("rmkill TestFS", out)).toEqual({ ok: false, error: "denied" });
    expect(await modules.killAsync("TestFS")).toEqual({ ok: false, error: "denied" });
    expect(await modules.loadAsync("anything")).toEqual({ ok: false, error: "denied" });
    expect(await modules.runCommandAsync("look", out)).toEqual({ ok: true, value: 0 });
    // A module (the Supervisor's prompt is one) may.
    const mine = await s.client.lookupAsync<KernelModules>("ossys:kernel/modules@0.2");
    const own = await s.fs.rootAsync();
    if (!own.ok) throw new Error("no root");
    expect(await mine.runCommandAsync("power", own.value)).toEqual({ ok: true, value: 0 });
    // So may a program granted the administration interface, started once it is granted, until the grant is taken away.
    expect(s.kernel.grant("/home/evil", ADMIN)).toBe(true);
    const granted = await as("/home/evil");
    expect(await granted.modules.runCommandAsync("power", granted.out)).toEqual({ ok: true, value: 0 });
    expect(s.kernel.ungrant("/home/evil", ADMIN)).toBe(true);
    expect(s.kernel.ungrant("/home/evil", ADMIN)).toBe(false);
    expect(await granted.modules.runCommandAsync("power", granted.out)).toEqual({ ok: false, error: "denied" });
    expect(ran).toEqual(["look", "power", "power"]);
  });
});

describe("waiting on several things: core.first and core.all", () => {
  /** A filing system whose root waits in `poll` until `ready` is set, keeping its waiters where the test can count them. */
  function waiterModule() {
    const waiters = new Set<() => void>();
    const state = { ready: false, waiters, wake() { state.ready = true; for (const w of [...waiters]) w(); } };
    const root = {
      poll: (_want: number, timeoutMs: number, caller: Caller) => {
        const answer = () => ok({ ready: state.ready ? 1 : 0, bytes: 0 });
        if (state.ready || timeoutMs === 0) return answer();
        return new Promise((resolve) => {
          const done = (r: unknown) => { waiters.delete(woken); forget(); resolve(r); };
          const woken = () => done(answer());
          const forget = caller.onInterrupt(() => done(err("intr")));
          waiters.add(woken);
        });
      },
    };
    const def: ModuleDefinition = {
      manifest: { title: "Waiter", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [FS], imports: [] },
      init: () => ({ exports: { [FS]: { root: () => ok(root as unknown as FsDescriptorImpl) } } }),
    };
    return { def, state };
  }

  /** A process (driven from here through its call buffer) holding a pipe from the kernel and a root from the Waiter module. */
  async function waiting() {
    const s = await setup();
    const w = waiterModule();
    expect((await s.kernel.install(w.def)).ok).toBe(true);
    const fs = await s.client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const procs = await s.client.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    const stdio: FsDescriptor[] = [];
    for (let i = 0; i < 3; i++) { const r = await fs.rootAsync(); if (!r.ok) throw new Error("no root"); stdio.push(r.value); }
    const child = await procs.spawnAsync(WASI_BINARY, ["p"], [], stdio, []);
    if (!child.ok) throw new Error("spawn failed");
    const proc = new Client(new RingConn(s.host.started[0]!.init.sab), interfaces);
    const pprocs = await proc.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    const [readA, writeA] = await pprocs.pipeAsync();
    const [readB, writeB] = await pprocs.pipeAsync();
    const root = await (await proc.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3")).rootAsync();
    if (!root.ok) throw new Error("no root");
    // (prepare binds the method with a blocking call the first time: bound here first, as this thread is the kernel's.)
    await proc.bindAsync("ossys:fs/types@0.11.0|descriptor.poll");
    const poll = (d: FsDescriptor, timeoutMs = -1) => proc.prepare(d as unknown as Stub, "poll", [FsReadiness.readable, timeoutMs]);
    const core = proc.core<KernelCore>();
    const first = (ds: FsDescriptor[], timeoutMs: number) => core.firstAsync(ds.map((d) => poll(d).call), timeoutMs);
    return { ...s, w, child: child.value, pprocs, readA, writeA, readB, writeB, other: root.value, poll, core, first };
  }

  it("answers with the first to answer, across modules, and abandons the rest", async () => {
    const t = await waiting();
    const p = t.first([t.readA, t.other, t.readB], -1);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.w.state.waiters.size).toBe(1);
    await t.writeB.writeAsync(new Uint8Array([7]));
    const r = await p;
    expect(r).toMatchObject({ ok: true, value: { index: 2, status: 0 } });
    expect(t.poll(t.readB).answer(r.ok ? r.value!.status : 0, r.ok ? r.value!.payload : new Uint8Array())).toEqual({ ok: true, value: { ready: FsReadiness.readable, bytes: 1 } });
    // The Waiter module's wait has gone, and so has the pipe's: a write to A wakes nobody, and A answers at once now.
    expect(t.w.state.waiters.size).toBe(0);
    await t.writeA.writeAsync(new Uint8Array([1]));
    expect(await t.first([t.other, t.readA, t.readB], -1)).toMatchObject({ ok: true, value: { index: 1 } });
    // The other module's object answers when it is ready.
    const q = t.first([t.other], -1);
    t.w.state.wake();
    expect(await q).toMatchObject({ ok: true, value: { index: 0, status: 0 } });
  });

  it("asks several at once with all, in order", async () => {
    const t = await waiting();
    await t.writeA.writeAsync(new Uint8Array([1, 2]));
    const answers = await t.core.allAsync([t.poll(t.readA, 0).call, t.poll(t.readB, 0).call, t.poll(t.other, 0).call]);
    expect(answers.map((a) => a.index)).toEqual([0, 1, 2]);
    expect(answers.map((a, i) => t.poll([t.readA, t.readB, t.other][i]!).answer(a.status, a.payload))).toEqual([
      { ok: true, value: { ready: FsReadiness.readable, bytes: 2 } }, { ok: true, value: { ready: 0, bytes: 0 } }, { ok: true, value: { ready: 0, bytes: 0 } }]);
  });

  it("times out with nothing, and leaves no waiters", async () => {
    const t = await waiting();
    const started = performance.now();
    expect(await t.first([t.readA, t.other], 30)).toEqual({ ok: true, value: undefined });
    expect(performance.now() - started).toBeGreaterThanOrEqual(29);
    expect(t.w.state.waiters.size).toBe(0);
  });

  it("is interrupted by a signal the process handles, and ends when the process is killed", async () => {
    const t = await waiting();
    const SIGUSR1 = 10, bit = 1 << (SIGUSR1 - 1);
    await t.pprocs.setSignalsAsync(bit, 0, 0);
    const p = t.first([t.readA, t.other], -1);
    await new Promise((r) => setTimeout(r, 5));
    await t.child.killAsync(SIGUSR1);
    expect(await p).toEqual({ ok: false, error: "interrupted" });
    expect(t.w.state.waiters.size).toBe(0);
    // With the signal still waiting to be handled, a new wait ends before it begins.
    expect(await t.first([t.readA, t.other], -1)).toEqual({ ok: false, error: "interrupted" });
    Atomics.store(new Int32Array(t.host.started[0]!.init.sab, 0, 8), 4, 0);
    void t.first([t.readA, t.other], -1);
    await new Promise((r) => setTimeout(r, 5));
    expect(t.w.state.waiters.size).toBe(1);
    await t.child.killAsync(9);
    expect(await t.child.waitAsync()).toEqual({ code: 137, signal: 9 });
    expect(t.w.state.waiters.size).toBe(0);
  });
});

describe("the kernel's log", () => {
  it("keeps what modules log, with source, level and a rising time, and lets the oldest go when full", async () => {
    const host = createTestHost({ testfs: fsModule("TestFS", {}) });
    const kernel = new Kernel(host);
    let said!: (message: string, level?: number) => void;
    await kernel.install({ manifest: { title: "Talker", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: [] }, init: (ctx) => { said = ctx.log; return {}; } });
    said("hello");
    said("trouble", 3);
    const user: { client?: Client } = {};
    await kernel.install(userModule("User", ["ossys:kernel/modules@0.6"], user));
    const modules = await user.client!.lookupAsync<KernelModules>("ossys:kernel/modules@0.6");
    const all = await modules.messagesAsync(0n);
    // (Boot's milestones too: the kernel's first line, each module loaded.)
    expect(all[0]).toMatchObject({ source: "Kernel", level: 5, text: expect.stringContaining(`kernel ${KERNEL_VERSION}`) });
    expect(all).toEqual(expect.arrayContaining([expect.objectContaining({ source: "Kernel", text: "loaded Talker 0.1.0" })]));
    const mine = all.filter((e) => e.source === "Talker");
    expect(mine.map((e) => [e.level, e.text])).toEqual([[6, "hello"], [3, "trouble"]]);
    expect(mine[1]!.timeUs).toBeGreaterThan(mine[0]!.timeUs);
    // What the host is told is as before: "Talker: hello". Milestones go only into the ring.
    expect(host.logs).toEqual(["Talker: hello", "Talker: trouble"]);
    expect((await modules.messagesAsync(mine[0]!.seq))[0]).toEqual(mine[1]);

    const ring = new KernelLog(1000);
    for (let i = 0; i < 50; i++) ring.add("M", 6, `line ${i}`);
    const kept = ring.since(0n);
    expect(kept.length).toBeLessThan(50);
    expect(kept.at(-1)).toMatchObject({ seq: 50n, text: "line 49" });
    expect(kept[0]!.seq).toBe(BigInt(51 - kept.length));
    expect(kept.every((e, i) => i === 0 || e.timeUs > kept[i - 1]!.timeUs)).toBe(true);
  });
});

describe("the hooks for suspended sessions", () => {
  /** A module asking for the hooks, kept in `got`; `isolation` decides whether it is given them. */
  const asker = (got: { hooks?: CheckpointHooks; client?: Client }, isolation: "kernel" | "worker" = "kernel"): ModuleDefinition => ({
    manifest: { title: `Asker${isolation}`, version: "0.1.0", kind: "js", entry: "", isolation, checkpoint: true, exports: [], imports: [] },
    init: (ctx) => { got.hooks = ctx.checkpoint; got.client = ctx.client; return {}; },
  });

  /** A WASI program started, and a module given the hooks. */
  async function running() {
    const s = await setup();
    const fs = await s.client.lookupAsync<FsFilesystem>("ossys:fs/filesystem@0.3");
    const procs = await s.client.lookupAsync<KernelProcess>("ossys:kernel/process@0.2");
    const handles: FsDescriptor[] = [];
    for (let i = 0; i < 3; i++) { const r = await fs.rootAsync(); if (r.ok) handles.push(r.value); }
    expect((await procs.spawnAsync(WASI_BINARY, ["/bin/prog"], [], handles, [])).ok).toBe(true);
    const got: { hooks?: CheckpointHooks } = {};
    expect((await s.kernel.install(asker(got))).ok).toBe(true);
    return { ...s, hooks: got.hooks!, pid: s.host.started.at(-1)!.init.pid };
  }

  it("are given only to a module that asks for them in its manifest and runs in the kernel's worker", async () => {
    const { kernel } = await setup();
    const got: { hooks?: CheckpointHooks } = {};
    expect((await kernel.install(asker(got))).ok).toBe(true);
    expect(got.hooks).toBeDefined();
    let ctx: unknown;
    expect((await kernel.install({ manifest: { title: "Plain", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: [] }, init: (c) => { ctx = c; return {}; } })).ok).toBe(true);
    expect((ctx as { checkpoint?: unknown }).checkpoint).toBeUndefined();
  });

  it("refuse to freeze a program that cannot be unwound, or a process that is not there, saying why", async () => {
    const { hooks, pid } = await running();
    expect(await hooks.freeze(pid, 100)).toEqual({ ok: false, error: expect.stringMatching(/cannot be frozen/) });
    expect(await hooks.freeze(999, 100)).toEqual({ ok: false, error: "it has ended" });
  });

  it("refuse to thaw under a pid in use, or a program that is not the one frozen", async () => {
    const { hooks, pid, kernel } = await running();
    const image = { memory: new ArrayBuffer(65536), globals: {}, asyncify: 0, state: null };
    const state = { pid, hash: "00" } as never;
    expect(await hooks.thaw({ state, image, program: WASI_BINARY, handles: [] })).toEqual({ ok: false, error: `pid ${pid} is in use` });
    expect(await hooks.thaw({ state: { pid: 50, hash: "00" } as never, image, program: WASI_BINARY, handles: [] })).toEqual({ ok: false, error: "its program has changed" });
    expect(kernel.processes().some((p) => p.pid === 50)).toBe(false);
  });

  it("set monotonic time forward, never back", async () => {
    const { kernel } = await setup();
    const got: { hooks?: CheckpointHooks } = {};
    expect((await kernel.install(asker(got))).ok).toBe(true);
    const h = got.hooks!;
    h.rebase(h.uptime() + 60_000);
    expect(h.uptime()).toBeGreaterThanOrEqual(60_000);
    h.rebase(10);
    expect(h.uptime()).toBeGreaterThanOrEqual(60_000);
  });

  it("show a pipe's unread bytes without taking them", async () => {
    const [r, w] = createPipe();
    const me = undefined as never;
    await w.write!(new TextEncoder().encode("abc"), me);
    await w.write!(new TextEncoder().encode("de"), me);
    await r.read!(1, me);
    const seen = pipeContents(r)!;
    expect(seen).toMatchObject({ reads: true, readerOpen: true, writerOpen: true, bytes: new TextEncoder().encode("bcde") });
    expect(pipeContents(w)).toMatchObject({ pipe: seen.pipe, reads: false });
    expect(pipeContents({})).toBeNull();
    expect(await r.read!(10, me)).toEqual({ ok: true, value: new TextEncoder().encode("bcde") });
  });
});
