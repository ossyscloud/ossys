import { describe, expect, it } from "vitest";
import { Client, FsOpenFlags, interfaces, RingConn, type DesktopEvent, type DesktopWimp, type FsFileswitch, type KernelCore, type KernelExitStatus, type SystemServices } from "@ossys/abi";
import { Kernel } from "@ossys/kernel";
import { createTestHost } from "@ossys/kernel/testing";
import envModule from "../src/env.ts";
import fileswitch from "../src/fileswitch.ts";
import memfs from "../src/memfs.ts";
import net from "../src/net.ts";
import services, { createTable, parseManifest, type Held, type Manifest, type Running } from "../src/services.ts";
import wimp from "../src/wimp.ts";
import { moduleWorkers } from "../src/node/workers.ts";
import { here } from "./fixtures/here.ts";

/** (Env has a worker of its own: installed here, in the kernel's.) */
const env = here(envModule);

// The Services module: manifests, the table's states and restarts on a fake
// clock, grants that come and go with a service, and the commands. Services started on demand,
// with a real daemon, are in packages/personalities/test/services.test.ts.

const manifest = (more: Record<string, unknown> = {}) => JSON.stringify({ name: "echo", version: "1.2.0", program: "/bin/echod --quiet", ...more });

describe("manifests", () => {
  it("are read with their defaults, and refused with a reason", () => {
    expect(parseManifest(manifest())).toEqual({ name: "echo", version: "1.2.0", program: "/bin/echod --quiet", provides: [], needs: [], users: [], start: "manual", restart: "never" });
    // (An applet: the program draws its own area on the icon bar, and whoever keeps the bar's layout starts it.)
    expect(parseManifest(manifest({ provides: ["applet:Task list"] }))).toMatchObject({ start: "manual", provides: ["applet:Task list"] });
    expect(parseManifest(manifest({ start: "demand", provides: ["unix:@echo", "unix:/tmp/echo.sock"], needs: ["ossys:desktop/windows@0.1"], restart: "on-failure" }))).toMatchObject({ start: "demand", restart: "on-failure" });
    for (const [bad, why] of [
      ["{", /JSON/], [manifest({ name: "a b" }), /name/], [manifest({ version: "1" }), /version/], [manifest({ program: "echod" }), /whole path/],
      [manifest({ start: "sometimes" }), /start/], [manifest({ restart: "maybe" }), /restart/], [manifest({ needs: ["windows"] }), /needs/],
      [manifest({ users: ["tool.py"] }), /users/], [manifest({ provides: ["tcp:80"] }), /provides/], [manifest({ start: "demand" }), /socket/],
      [manifest({ provides: ["icon:far-right:switcher:OSSys"] }), /demand or boot/],
    ] as const) expect(parseManifest(bad)).toMatch(why);
  });
});

/** A table on a fake clock, with programs that end when the test says (and, if given, something to stand for their icons). */
function fakeTable(icon?: Parameters<typeof createTable>[0]["icon"]) {
  let now = 0;
  const timers: { at: number; f: () => void }[] = [];
  const runs: { pid: number; signals: number[]; end(status: Partial<KernelExitStatus>): void; held: number; args: string[] }[] = [];
  const grants = new Set<string>();
  const listeners: { closed: boolean; wake(there?: boolean): void }[] = [];
  let nextPid = 100;
  let failSpawn = false, failListen = false;
  const table = createTable({
    now: () => now,
    after: (ms, f) => { const t = { at: now + ms, f }; timers.push(t); return () => { timers.splice(timers.indexOf(t) >>> 0, 1); }; },
    async spawn(_m: Manifest, held: Held[], args: string[] = []): Promise<Running | string> {
      if (failSpawn) return "'/bin/echod' not found";
      let end!: (s: KernelExitStatus) => void;
      const ended = new Promise<KernelExitStatus>((resolve) => { end = resolve; });
      const run = { pid: nextPid++, signals: [] as number[], end: (s: Partial<KernelExitStatus>) => end({ code: 0, signal: 0, ...s }), held: held.length, args };
      runs.push(run);
      return { pid: run.pid, ended, kill: async (signal) => { run.signals.push(signal); } };
    },
    async adopt(_m: Manifest, pid: number): Promise<Running | string> {
      if (pid === 666) return "it is not running";
      let end!: (s: KernelExitStatus) => void;
      const ended = new Promise<KernelExitStatus>((resolve) => { end = resolve; });
      const run = { pid, signals: [] as number[], end: (s: Partial<KernelExitStatus>) => end({ code: 0, signal: 0, ...s }), held: 0, args: [] };
      runs.push(run);
      return { pid, ended, kill: async (signal) => { run.signals.push(signal); } };
    },
    async listen() {
      if (failListen) return "sockets are not available";
      let wake!: (there?: boolean) => void;
      const l = { closed: false, wake: (there?: boolean) => wake(there) };
      listeners.push(l);
      return [{ close: async () => { l.closed = true; }, woken: new Promise<boolean | void>((resolve) => { wake = resolve; }) }];
    },
    grant: (program, iface) => { grants.add(`${program} ${iface}`); return true; },
    ungrant: (program, iface) => grants.delete(`${program} ${iface}`),
    changed: () => {},
    log: () => {},
    numbers: async () => { nextPid = Math.max(nextPid, 10_000); },
    ...(icon ? { icon } : {}),
  });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  /** Moves the clock on, running the timers that fall due. */
  const advance = async (ms: number) => {
    await settle();
    const until = now + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > until) break;
      timers.shift();
      now = t.at;
      t.f();
      await settle();
    }
    now = until;
    await settle();
  };
  const state = (name = "echo") => table.find(name)?.state;
  return { table, runs, grants, listeners, advance, settle, state, failSpawns: (on: boolean) => { failSpawn = on; }, failListens: (on: boolean) => { failListen = on; } };
}

const declare = (t: ReturnType<typeof fakeTable>, more: Record<string, unknown> = {}) => {
  const m = parseManifest(manifest(more));
  if (typeof m === "string") throw new Error(m);
  return t.table.declare(m, "test");
};

describe("the table of services", () => {
  it("starts boot services only once boot is over; manual ones only when told", async () => {
    const t = fakeTable();
    declare(t, { start: "boot" });
    declare(t, { name: "later" });
    await t.settle();
    expect([t.state(), t.state("later"), t.runs.length]).toEqual(["declared", "declared", 0]);
    await Promise.all(t.table.boot());
    expect([t.state(), t.state("later"), t.table.find("echo")?.pid]).toEqual(["running", "declared", 100]);
    expect(await t.table.start("later")).toEqual({ ok: true, value: undefined });
    expect(t.table.pids()).toEqual([100, 101]);
    // Declared after boot, a boot service starts at once.
    declare(t, { name: "late", start: "boot" });
    await t.settle();
    expect(t.state("late")).toBe("running");
    expect(declare(t)).toEqual({ ok: false, error: "exists" });
  });

  it("restarts with a delay of one second doubling to thirty, and gives up after five failures in a minute", async () => {
    const t = fakeTable();
    declare(t, { restart: "on-failure" });
    await t.table.start("echo");
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      t.runs.at(-1)!.end({ code: 1 });
      await t.settle();
      expect(t.state()).toBe("starting");
      let waited = 0;
      while (t.state() !== "running") { await t.advance(250); waited += 250; }
      waits.push(waited);
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000]);
    expect(t.table.find("echo")).toMatchObject({ restarts: 4, ended: "code 1" });
    // The fifth failure within the minute: failed, and left alone.
    t.runs.at(-1)!.end({ signal: 11 });
    await t.advance(60_000);
    expect(t.table.find("echo")).toMatchObject({ state: "failed", ended: "signal 11", pid: 0 });
    expect(t.runs.length).toBe(5);
    // Started by hand, it counts afresh. A clean end is not a failure for on-failure.
    await t.table.start("echo");
    t.runs.at(-1)!.end({});
    await t.settle();
    expect(t.state()).toBe("stopped");
  });

  it("keeps a service that ends cleanly going with restart always, never faster than the delay allows", async () => {
    const t = fakeTable();
    declare(t, { restart: "always" });
    await t.table.start("echo");
    for (let i = 0; i < 8; i++) { t.runs.at(-1)!.end({}); await t.advance(30_000); }
    expect(t.runs.length).toBe(9);
    expect(t.state()).toBe("running");
    // The delay doubled to its limit: an end now waits thirty seconds.
    t.runs.at(-1)!.end({});
    await t.advance(29_000);
    expect(t.runs.length).toBe(9);
    await t.advance(1000);
    expect(t.runs.length).toBe(10);
  });

  it("stops with SIGTERM, then SIGKILL three seconds later, and does not restart what it stopped", async () => {
    const t = fakeTable();
    declare(t, { restart: "always" });
    await t.table.start("echo");
    const run = t.runs[0]!;
    const stopping = t.table.stop("echo");
    await t.advance(2999);
    expect(run.signals).toEqual([15]);
    await t.advance(1);
    expect(run.signals).toEqual([15, 9]);
    run.end({ signal: 9 });
    await stopping;
    await t.advance(60_000);
    expect([t.state(), t.runs.length]).toEqual(["stopped", 1]);
    // Restart: stop (nothing running), then start.
    expect(await t.table.restart("echo")).toEqual({ ok: true, value: undefined });
    expect([t.state(), t.runs.length]).toEqual(["running", 2]);
    // One that ends at SIGTERM gets no SIGKILL.
    const second = t.table.stop("echo");
    t.runs[1]!.end({ signal: 15 });
    await second;
    await t.advance(5000);
    expect(t.runs[1]!.signals).toEqual([15]);
  });

  it("starts a demand service at its first connection, handing it the socket, and listens again when it ends cleanly", async () => {
    const t = fakeTable();
    declare(t, { start: "demand", provides: ["unix:@echo"] });
    await t.settle();
    expect([t.state(), t.listeners.length, t.runs.length]).toEqual(["declared", 1, 0]);
    t.listeners[0]!.wake();
    await t.settle();
    expect([t.state(), t.runs[0]!.held]).toEqual(["running", 1]);
    t.runs[0]!.end({});
    await t.settle();
    expect([t.state(), t.listeners.length]).toEqual(["declared", 2]);
    // Its socket goes with the module that kept it (Net died). Nobody connected, so no program is
    // started; it is listened on again a second later, and later still if the module is not back by then.
    t.listeners[1]!.wake(false);
    await t.settle();
    t.failListens(true);
    await t.advance(1000);
    expect([t.state(), t.runs.length, t.listeners.length]).toEqual(["declared", 1, 2]);
    t.failListens(false);
    await t.advance(2000);
    expect([t.state(), t.runs.length, t.listeners.length]).toEqual(["declared", 1, 3]);
    // Removing it closes what it listens on.
    expect(await t.table.remove("echo")).toEqual({ ok: true, value: undefined });
    expect(t.listeners[2]!.closed).toBe(true);
    expect(t.table.list()).toEqual([]);
  });

  it("adopts a process made again from a suspended session as a demand service's program, its sockets let go first; pid 0 waits again", async () => {
    const t = fakeTable();
    declare(t, { start: "demand", provides: ["unix:@echo"] });
    await t.settle();
    // (The Wimp stops it first, so that its sockets are free for the thawed process's own listener.)
    await t.table.stop("echo");
    expect(t.listeners[0]!.closed).toBe(true);
    expect(await t.table.adopt("echo", 666)).toEqual({ ok: false, error: "failed" });
    expect(await t.table.adopt("echo", 500)).toEqual({ ok: true, value: undefined });
    expect([t.state(), t.table.find("echo")?.pid, t.runs.length]).toEqual(["running", 500, 1]);
    expect(await t.table.adopt("echo", 501)).toEqual({ ok: false, error: "failed" });
    // It ends as a program it started would: listened for again.
    t.runs[0]!.end({});
    await t.settle();
    expect([t.state(), t.listeners.length]).toEqual(["declared", 2]);
    await t.table.stop("echo");
    expect(await t.table.adopt("echo", 0)).toEqual({ ok: true, value: undefined });
    await t.settle();
    expect([t.state(), t.listeners.length, t.runs.length]).toEqual(["declared", 3, 1]);
  });

  it("starts a service with more arguments for one run, and not if it is running", async () => {
    const t = fakeTable();
    declare(t, { start: "manual" });
    expect(await t.table.startWith("echo", ["/home/docs"])).toEqual({ ok: true, value: undefined });
    expect(t.runs[0]!.args).toEqual(["/home/docs"]);
    // (For the user: the run's own numbers are set before it, those before being boot's.)
    expect(t.runs[0]!.pid).toBe(10_000);
    expect(await t.table.startWith("echo", ["/tmp"])).toEqual({ ok: false, error: "failed" });
    expect(await t.table.startWith("nobody", [])).toEqual({ ok: false, error: "not-found" });
    expect(t.runs).toHaveLength(1);
    t.runs[0]!.end({});
    await t.settle();
    await t.table.start("echo");
    expect(t.runs[1]!.args).toEqual([]);
  });

  it("fails a service whose program cannot be started, counting it as a failure", async () => {
    const t = fakeTable();
    t.failSpawns(true);
    declare(t);
    expect(await t.table.start("echo")).toEqual({ ok: false, error: "failed" });
    expect(t.table.find("echo")).toMatchObject({ state: "failed", ended: "'/bin/echod' not found" });
  });

  it("grants what a manifest needs to its program, and what it provides to its users, until it is removed", async () => {
    const t = fakeTable();
    declare(t, { program: "/bin/python /apps/!Svc/svc.py -v", needs: ["ossys:desktop/windows@0.1"], provides: ["ossys:x/thing@1.0.0"], users: ["/apps/!User"] });
    // (The program is the script an interpreter runs, as the kernel's check knows it.)
    expect([...t.grants].sort()).toEqual(["/apps/!Svc/svc.py ossys:desktop/windows@0.1", "/apps/!User ossys:x/thing@1.0.0"]);
    // A grant the user made as well stays when the service goes.
    t.table.grant("/apps/!Svc/svc.py", "ossys:desktop/windows@0.1");
    await t.table.remove("echo");
    expect([...t.grants]).toEqual(["/apps/!Svc/svc.py ossys:desktop/windows@0.1"]);
  });

  it("grants an application's !Run and the !RunImage it runs alike", async () => {
    const t = fakeTable();
    declare(t, { program: "/apps/!Svc/!Run", needs: ["ossys:desktop/windows@0.1"] });
    // (!RunImage.py and !RunImage.js too: a plain !Run may run one with its interpreter, and the process is known by its script.)
    expect([...t.grants].sort()).toEqual(["", ".js", ".py"].map((ext) => `/apps/!Svc/!RunImage${ext} ossys:desktop/windows@0.1`).concat("/apps/!Svc/!Run ossys:desktop/windows@0.1").sort());
    await t.table.remove("echo");
    expect([...t.grants]).toEqual([]);
    // Only an application's !Run: another program named so is only itself.
    declare(t, { program: "/bin/!Run", needs: ["ossys:desktop/windows@0.1"] });
    expect([...t.grants]).toEqual(["/bin/!Run ossys:desktop/windows@0.1"]);
  });
});

/** A host on which the Services module runs as it does in the system: in a worker of its own. `crash` is its worker dying. */
function hostWithWorkers() {
  const host = createTestHost({ services, net });
  const workers = moduleWorkers(host.logs);
  const died: { crash(why: string): void } = { crash: () => {} };
  host.startModule = (start, onCrash) => { if (start.name === "services") died.crash = onCrash; return workers(start, onCrash); };
  return { host, died };
}

describe("a service's icons, in the table", () => {
  it("passes on to a running service what was done to its icon as the icon was on its way to it", async () => {
    // (The user clicks as the program starts: the click reaches this module after the program is running, and
    // used to be dropped. Seen in the browser as a first click on Files or Apps that opened nothing.)
    const done: [string, number, string][] = [];
    const t = fakeTable(async () => ({
      promise: async () => { done.push(["promise", 0, ""]); },
      give: async (pid, wake) => { done.push(["give", pid, wake?.kind ?? "nothing"]); },
      pass: async (pid, event) => { done.push(["pass", pid, event.kind]); },
      back: async () => {},
      hide: async () => {},
    }));
    declare(t, { start: "boot", provides: ["icon:left:harddisc:Files", "icon:left:apps:Apps"] });
    await Promise.all(t.table.boot());
    // (Promised before the program is started, so that the program's asking for its icons waits for them.)
    expect(done).toEqual([["promise", 0, ""], ["give", 100, "nothing"]]);
    t.table.wake("echo", { kind: "icon-click", target: 2, button: 1, index: -1, text: "", shift: false, x: 0, y: 0 });
    await t.settle();
    expect(done.slice(2)).toEqual([["pass", 100, "icon-click"]]);
    expect([t.state(), t.runs.length]).toEqual(["running", 1]);
  });
});

describe("the Services module", () => {
  it("has the grant and service commands, refuses the trusted ones to a plain program, and lists through its interface", async () => {
    const { host } = hostWithWorkers();
    const kernel = new Kernel(host);
    await kernel.install(fileswitch, null, "/=memfs");
    await kernel.install(memfs);
    await kernel.install(env);
    await kernel.load("net");
    expect(await kernel.load("services")).toMatchObject({ ok: true, value: { isolation: "worker" } });
    let c!: Client;
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:system/services@0.1"] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    const root = await (await c.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!root.ok) throw new Error("no root");
    await root.value.createDirAtAsync("tmp", 0o755);
    const f = await root.value.openAtAsync("tmp/svc.json", FsOpenFlags.write | FsOpenFlags.create, 0o644);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(manifest({ program: "/bin/svc", needs: ["ossys:desktop/windows@0.1"] })));
    await f.value.dropAsync();
    const run = async (line: string, caller?: { id: number; kind: "process" }) => {
      const out: string[] = [];
      const code = await kernel.runCommand(line, { write: async (t) => { out.push(t); } }, caller as never);
      return [code.ok ? code.value : code.error, out.join("")];
    };
    // *grant and *grants, as the Grants module had them. (The Net module's own come first: its tunnel, Configure's and tunnel's, Angus's model and OSSys Helper's two.)
    const net = "/apps/!Configure  ossys:tunnel/tunnel\n/apps/!Configure  ossys:tunnel/tunnels\n/apps/!Configure  ossys:model/keeper\n/apps/!Configure  ossys:helper/pairing\n/apps/!Configure  ossys:helper/about\n/bin/tunnel  ossys:tunnel/tunnel\n/bin/tunnel  ossys:tunnel/tunnels\n/apps/Internet/!PIA  ossys:tunnel/tunnel\n/apps/Utilities/!Angus  ossys:model/asker\n/apps/Utilities/!Usage  ossys:helper/usage\n/apps/Utilities/!Tasks  ossys:helper/about\n/bin/ask  ossys:model/local\n";
    expect(await run("grants")).toEqual([0, net]);
    expect(await run("grant /apps/Utilities/!TaskList ossys:desktop/windows@0.1")).toEqual([0, ""]);
    expect((await run("grant !TaskList ossys:desktop/windows@0.1"))[0]).toBe(1);
    expect((await run("grant /apps"))[0]).toBe(1);
    expect(await run("grants")).toEqual([0, `${net}/apps/Utilities/!TaskList  ossys:desktop/windows\n`]);
    // *ungrant is its reverse, whatever version is written, and says so when there is nothing to take.
    expect(await run("grant /bin/trace ossys:kernel/attach")).toEqual([0, ""]);
    expect(await run("ungrant /bin/trace ossys:kernel/attach@0.1")).toEqual([0, ""]);
    expect(await run("ungrant /bin/trace ossys:kernel/attach")).toEqual([1, "/bin/trace has no grant of ossys:kernel/attach (*grants lists them)\n"]);
    expect((await run("ungrant /bin/trace"))[0]).toBe(1);
    expect(await run("grants")).toEqual([0, `${net}/apps/Utilities/!TaskList  ossys:desktop/windows\n`]);
    // A process (here one the kernel does not know, so with no program) may list but not change anything.
    const plain = { id: 99, kind: "process" as const };
    for (const line of ["grant /home/x ossys:desktop/windows@0.1", "ungrant /apps/Utilities/!TaskList ossys:desktop/windows@0.1", "svload /tmp/svc.json", "svkill echo", "svstart echo", "svstop echo", "svreinit echo", "svensure echo", "rmload net", "rmkill Net", "rmreinit Net"]) {
      expect(await run(line, plain), line).toEqual(["denied", ""]);
    }
    expect((await run("grants", plain))[0]).toBe(0);
    // A manifest declared from a file brings its grants, and takes them away when it goes.
    expect(await run("svload /tmp/svc.json")).toEqual([0, ""]);
    expect((await run("svload /tmp/svc.json"))[1]).toBe("a service called 'echo' is declared already\n");
    expect((await run("services"))[1]).toMatch(/^Name +Version +State +Pid +Restarts +Provides\necho +1\.2\.0 +declared +- +0 +-\n$/);
    expect((await run("grants"))[1]).toBe(`${net}/apps/Utilities/!TaskList  ossys:desktop/windows\n/bin/svc  ossys:desktop/windows\n`);
    // A service's own grant stays while the service does, given by hand as well or not.
    expect(await run("grant /bin/svc ossys:desktop/windows@0.1")).toEqual([0, ""]);
    expect(await run("ungrant /bin/svc ossys:desktop/windows@0.1")).toEqual([1, "/bin/svc keeps ossys:desktop/windows@0.1: service echo needs it (*svkill takes a service's grants away with it)\n"]);
    expect(await run("svensure echo 1.3")).toEqual([1, "'1.3' is not a version\n"]);
    expect(await run("svensure echo 1.3.0")).toEqual([1, "Service 'echo' is older than 1.3.0\n"]);
    const listed = await (await c.lookupAsync<SystemServices>("ossys:system/services@0.1")).listAsync();
    expect(listed).toMatchObject([{ name: "echo", state: "declared", origin: "/tmp/svc.json", needs: ["ossys:desktop/windows@0.1"] }]);
    expect(await run("svkill echo")).toEqual([0, ""]);
    expect((await run("grants"))[1]).toBe(`${net}/apps/Utilities/!TaskList  ossys:desktop/windows\n`);
    expect(await run("services")).toEqual([0, "No services\n"]);
    await kernel.kill("Services");
    await kernel.kill("Net");
  });
});

describe("a service with an icon, and no Net", () => {
  it("shows its icon at once, starts at the first click, hands the icon over with the click, and has it back when it ends", async () => {
    const { host, died } = hostWithWorkers();
    const kernel = new Kernel(host);
    await kernel.install(fileswitch, null, "/=memfs");
    await kernel.install(memfs);
    await kernel.install(env);
    await kernel.install(wimp);
    // Without Net, Services still loads (a module that will not load costs itself only).
    expect((await kernel.load("services")).ok).toBe(true);
    let c!: Client;
    await kernel.install({
      manifest: { title: "User", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:fs/fileswitch@0.3", "ossys:system/services@0.1"] },
      init: (ctx) => { c = ctx.client; return {}; },
    });
    const root = await (await c.lookupAsync<FsFileswitch>("ossys:fs/fileswitch@0.3")).rootAsync();
    if (!root.ok) throw new Error("no root");
    // (The smallest program there is; this host's processes run until they exit or are killed.)
    const program = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 7, 10, 1, 6, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0, 0, 10, 4, 1, 2, 0, 0x0b]);
    for (const d of ["bin", "dev", "tmp", "sys", "sys/services"]) await root.value.createDirAtAsync(d, 0o755);
    const put = async (path: string, data: Uint8Array | string) => {
      const f = await root.value.openAtAsync(path, FsOpenFlags.write | FsOpenFlags.create, 0o755);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(typeof data === "string" ? new TextEncoder().encode(data) : data);
      await f.value.dropAsync();
    };
    await put("bin/svc", program);
    await put("dev/null", "");
    await put("tmp/icon.json", manifest({ name: "Tasks", program: "/bin/svc", start: "demand", provides: ["icon:far-right:switcher:OSSys"], needs: ["ossys:desktop/session@0.1"] }));
    await put("tmp/sock.json", manifest({ name: "echo", start: "demand", provides: ["unix:@echo"] }));
    const run = (line: string) => kernel.runCommand(line, { write: async () => {} });
    await put("tmp/left.json", manifest({ name: "Shell", program: "/bin/svc", start: "demand", provides: ["icon:left:terminal:Shell"] }));
    await run("svload /tmp/icon.json");
    await run("svload /tmp/sock.json");
    await run("svload /tmp/left.json");
    const list = await c.lookupAsync<SystemServices>("ossys:system/services@0.1");
    const state = async (name: string) => (await list.listAsync()).find((s) => s.name === name);
    // A service started from a socket is not available, and says why.
    await expect.poll(async () => (await state("echo"))?.state).toBe("failed");
    expect((await state("echo"))?.ended).toBe("sockets are not available: the Net module is not loaded");
    // The icons are up, with no program behind them: the system's at the far right, the other for its entry
    // in the icon bar's layout, which says where it stands and whether it is seen.
    const iconsAdded = () => host.displayed.filter((d) => d.type === "icon-add") as { id: number; name: string; side: string; entry?: string }[];
    await expect.poll(iconsAdded).toHaveLength(2);
    const added = iconsAdded().find((d) => d.name === "OSSys")!;
    expect(added).toMatchObject({ name: "OSSys", side: "far-right" });
    expect(added.entry).toBeUndefined();
    expect(iconsAdded().find((d) => d.name === "Shell")).toMatchObject({ entry: "/bin/svc" });
    expect(host.started).toHaveLength(0);
    // (Boot is over when the kernel says the first screen has been shown.)
    await kernel.publish("ossys:system/startup", new Uint8Array());
    await kernel.publish("ossys:system/shown", new Uint8Array());
    // The menu button on it starts the program, which takes the icon and finds the press waiting.
    host.user({ type: "icon-click", id: added.id, button: 2 });
    await expect.poll(async () => (await state("Tasks"))?.state).toBe("running");
    const proc = new Client(new RingConn(host.started[0]!.init.sab), interfaces);
    const own = await proc.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10");
    await expect.poll(async () => (await own.takeIconsAsync()).length, { timeout: 2000 }).toBe(1);
    expect(await own.takeIconsAsync()).toEqual([]);
    expect(await own.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "icon-click", target: added.id, button: 2 } });
    host.user({ type: "icon-click", id: added.id, button: 1 });
    expect(await own.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "icon-click", button: 1 } });
    // An applet's program is told why it was started (OSSYS_STARTED_AS=applet); another service's is not.
    await put("tmp/applet.json", manifest({ name: "Clock", program: "/bin/svc", provides: ["applet:Clock"] }));
    await run("svload /tmp/applet.json");
    await run("svstart Clock");
    await expect.poll(() => host.started.length).toBe(2);
    expect([host.started[0]!.init.env, host.started[1]!.init.env].map((e) => e.find(([n]) => n === "OSSYS_STARTED_AS")?.[1])).toEqual([undefined, "applet"]);
    await run("svkill Clock");
    // An icon handed again to the process that has it stays as it is, and the event is one more for the process:
    // how something done to an icon as it was on its way over follows it (the Wimp's rule; Services uses it).
    let giver!: Client;
    await kernel.install({
      manifest: { title: "Giver", version: "0.1.0", kind: "js", entry: "", isolation: "kernel", exports: [], imports: ["ossys:desktop/wimp@0.10"] },
      init: (ctx) => { giver = ctx.client; return {}; },
    });
    const made = await (await giver.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10")).createIconAsync("Extra", "x", "right");
    if (!made.ok) throw new Error(made.error);
    const extra = await made.value.idAsync();
    const event = (kind: DesktopEvent["kind"], button: number): DesktopEvent => ({ kind, target: extra, button, index: -1, text: "", shift: false, x: 0, y: 0 });
    const pid = (await state("Tasks"))!.pid;
    // Promised first, as to a program being started: the program's asking waits until the icon has been handed over.
    await made.value.promiseAsync(7);
    const asked = own.takeIconsAsync();
    expect(await Promise.race([asked, new Promise((r) => setTimeout(() => r("waiting"), 50))])).toBe("waiting");
    expect(await made.value.handToAsync(pid, event("none", 0))).toBe(true);
    expect((await asked).length).toBe(1);
    // (Another batch still promised, to some other program, does not keep this one waiting for an icon it has whole.)
    const second = await (await giver.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10")).createIconAsync("Other", "x", "right");
    if (!second.ok) throw new Error(second.error);
    await second.value.promiseAsync(8);
    await made.value.takeBackAsync();
    await made.value.promiseAsync(9);
    const anew = own.takeIconsAsync();
    expect(await made.value.handToAsync(pid, event("none", 0))).toBe(true);
    expect((await anew).length).toBe(1);
    await second.value.takeBackAsync();
    expect(await own.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "none", target: extra } });
    expect(await made.value.handToAsync(pid, event("icon-click", 2))).toBe(true);
    expect(await own.takeIconsAsync()).toEqual([]);
    expect(await own.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "none", target: extra } });
    expect(await own.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "icon-click", target: extra, button: 2 } });
    host.user({ type: "icon-click", id: extra, button: 1 });
    expect(await own.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "icon-click", target: extra, button: 1 } });
    // Its manifest granted it the session; a program may not put an icon of its own at the far right.
    expect(await proc.core<KernelCore>().lookupAsync("ossys:desktop/session@0.1")).toMatchObject({ ok: true });
    expect(await own.createIconAsync("Mine", "switcher", "far-right")).toEqual({ ok: false, error: "invalid" });
    // It ends: the icon is the system's again (still on the bar), and the next click starts it afresh.
    void proc.core<KernelCore>().exitAsync(0);
    await expect.poll(async () => (await state("Tasks"))?.state).toBe("declared");
    expect(host.displayed.filter((d) => d.type === "icon-remove")).toHaveLength(0);
    host.user({ type: "icon-click", id: added.id, button: 1 });
    await expect.poll(() => host.started.length).toBe(3);
    const again = new Client(new RingConn(host.started[2]!.init.sab), interfaces);
    const theirs = await again.lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10");
    await expect.poll(async () => (await theirs.takeIconsAsync()).length, { timeout: 2000 }).toBe(1);
    expect(await theirs.pollAsync(0)).toMatchObject({ ok: true, value: { kind: "icon-click", target: added.id, button: 1 } });
    await run("svkill Tasks");
    expect(host.displayed.at(-1)).toEqual({ type: "icon-remove", id: added.id });
    // A service started at boot may have icons too, and several (the Filer's): they are shown
    // in the manifest's order, the program is started without a click, and it is handed them all.
    await put("sys/services/two.json", manifest({ name: "Filer", program: "/bin/svc", start: "boot", provides: ["icon:left:harddisc:Files", "icon:left:apps:Apps"], needs: ["ossys:desktop/session@0.1"] }));
    await run("svload /sys/services/two.json");
    await expect.poll(() => host.started.length).toBe(4);
    expect(host.displayed.filter((d) => d.type === "icon-add").slice(-2)).toMatchObject([{ name: "Files", entry: "/bin/svc:Files" }, { name: "Apps", entry: "/bin/svc:Apps" }]);
    const filer = await new Client(new RingConn(host.started[3]!.init.sab), interfaces).lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10");
    await expect.poll(async () => (await filer.takeIconsAsync()).length, { timeout: 2000 }).toBe(2);

    // The module's worker dies: its icons leave the bar with it, and the kernel loads it again. The new
    // instance ends what the old one had started, then declares the image's services afresh: the icons are back, the
    // program is started and handed them, and its grant stands. Nothing is left running that it does not know.
    const shown = iconsAdded().length;
    kernel.moduleLimits.settledMs = 0;
    died.crash("died on purpose");
    await expect.poll(() => host.started[3]!.terminated).toBe(true);
    await expect.poll(() => host.started.length, { timeout: 5000 }).toBe(5);
    expect(host.logs.some((l) => /an earlier instance died: ending what it had started \(svc \d+\)/.test(l)), host.logs.join("\n")).toBe(true);
    expect(iconsAdded().slice(shown)).toMatchObject([{ name: "Files" }, { name: "Apps" }]);
    const back = await new Client(new RingConn(host.started[4]!.init.sab), interfaces).lookupAsync<DesktopWimp>("ossys:desktop/wimp@0.10");
    await expect.poll(async () => (await back.takeIconsAsync()).length, { timeout: 2000 }).toBe(2);
    expect(await list.listAsync().catch((e: Error) => e.message)).toMatch(/revoked/);
    expect(await (await c.lookupAsync<SystemServices>("ossys:system/services@0.1")).listAsync()).toMatchObject([{ name: "Filer", state: "running", origin: "/sys/services/two.json" }]);
    let granted = "";
    await kernel.runCommand("grants", { write: async (t) => { granted += t; } });
    // (The Wimp's own comes first: the page's question, Angus's alone.)
    expect(granted).toBe("/apps/Utilities/!Angus  ossys:desktop/consent\n/bin/svc  ossys:desktop/session\n");
    await kernel.kill("Services");
  });
});
