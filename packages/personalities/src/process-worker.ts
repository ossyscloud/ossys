/// <reference lib="webworker" />
// The body of every process worker. The kernel posts one init message; after that the
// process talks to the kernel only through its call buffer.
import { CallError, Client, HEADER_WORDS, interfaces, LookupError, RingConn, startCpuTime, type Conn, type DesktopWimp, type FsDescriptor, type FsFileswitch, type FsLockOwner, type FsLocks, type KernelCore, type KernelModules, type AudioOutput, type AudioStream, type KernelProcess, type NetLocal, type NetNetwork, type NetSocket, type NetWebsocket, type SyncRegion, type SyncRegions, type SyncSemaphore, type SyncSemaphores, type SyncEvents, type SyncIpc, type SyncSemaphoreUser, type SystemPersonalities } from "@ossys/abi/process";
import type { ProcessInit } from "@ossys/kernel";
import type { Linker } from "./dylink.ts";
import type { Gl } from "./gl.ts";
import { Posix } from "./posix.ts";
import type { Surfaces } from "./surfaces.ts";
import type { ThreadImage } from "./threads.ts";
import type { LoadedCode } from "./code.ts";
import type { Wasi } from "./wasi.ts";
import type { Traced } from "./stops.ts";
import type { Ptrace } from "./ptrace.ts";
import type { Vdec } from "./vdec.ts";
import { instantiate } from "./instance.ts";
import { sharedMemory } from "./shared-memory.ts";
import type { webgpuImport } from "./webgpu.ts";

declare const self: DedicatedWorkerGlobalScope;

const DESCRIPTOR = "ossys:fs/types@0.11.0#descriptor";
const SOCKET = "ossys:net/network@0.5.0#socket";
const WEBSOCKET = "ossys:net/network@0.5.0#websocket";
const LOCK_OWNER = "ossys:fs/locks@0.11.0#lock-owner";
const STREAM = "ossys:audio/output@0.1.0#stream";
const SEMAPHORE = "ossys:sync/semaphores@0.8.0#semaphore";
const REGION = "ossys:sync/regions@0.8.0#region";
const SEMAPHORE_USER = "ossys:sync/ipc@0.8.0#semaphore-user";
/** 128 + SIGABRT: what a shell reports for a program that crashed. */
const CRASHED = 134;

/**
 * The parts of the POSIX personality few programs use, each a module of its own loaded only for a program that
 * imports what it answers: the program's imports are known before it runs, and a system call,
 * which must answer at once, could not wait for a module to load. A forked child and a new thread run the same
 * program, so they load what their parent had; an exec decides again for the new program.
 */
interface Parts { vdec?: { part: typeof Vdec; ctl: SharedArrayBuffer }; webgpu?: { part: typeof webgpuImport; ctl: SharedArrayBuffer } | number; memory?: WebAssembly.Memory; gl?: typeof Gl; linker?: typeof Linker; surfaces?: typeof Surfaces; code?: typeof LoadedCode; jspi?: typeof import("./jspi.ts"); wasi?: typeof Wasi; trace?: typeof Ptrace; tracer?: boolean; stops?: typeof Traced }
const loadGl = () => import("./gl.ts").then((m) => m.Gl);
// (gl.ts has loaded jspi.ts already: the entry by which a program that draws can be suspended.)
const loadJspi = () => import("./jspi.ts");
const loadCode = () => import("./code.ts").then((m) => m.LoadedCode);
// (A WASI program's personality, wasi.ts: not loaded for the POSIX programs nearly every process runs.)
const loadWasi = () => import("./wasi.ts").then((m) => m.Wasi);
const loadLinker = () => import("./dylink.ts").then((m) => m.Linker);
const loadSurfaces = () => import("./surfaces.ts").then((m) => m.Surfaces);
// (ptrace, ptrace.ts: for a program that imports it, a tracer and the child it forks; for one started traced: the
// state an exec or a posix_spawn passes then begins with the mark below; and for one started while a tracer may
// attach, which the kernel says (`ProcessInit.attach`: some program has been granted that in this session), since a
// program that runs can load nothing. Its object is made only for the first two, and at an attach. Stop points,
// stops.ts and its reader of DWARF: only for a program started traced whose tracer asked for them, which the mark's
// last character says; for the threads of one that has them, whose image says; and for one started, while a tracer may attach, with
// OSSYS_DEBUGGABLE=1, so that it can be stopped at its lines when one does. ADR 0150.)
const loadTrace = () => import("./ptrace.ts").then((m) => m.Ptrace);
const loadStops = () => import("./stops.ts").then((m) => m.Traced);
// (The browser's video decoder, vdec.ts, ADR 0158: for a program that imports `vdec` and was started with
// OSSYS_WEBCODECS=1 (or auto, as Configure's tick has it), where there is a VideoDecoder and something to make the helper's worker. The helper is started
// here, before the program, while this worker still returns to its event loop: a worker made by one that never does
// is not started in every browser. So the program's memory is made here too, for the helper to be given. A thread is
// handed the helper's control block by the thread that made it.)
const loadVdec = () => import("./vdec.ts");
/**
 * What the host gives that the personality cannot make for itself: the helper's worker, whose script's address is the
 * host's to write (the page's build, under its policy for workers' addresses). None in Node.
 */
export const helpers: { videoDecoder?: () => Promise<() => Worker>; webgpu?: () => Promise<() => Worker> } = {};
async function vdecFor(init: ProcessInit, shared: () => WebAssembly.Memory): Promise<Parts["vdec"]> {
  const image = init.thread?.image as ThreadImage | undefined;
  if (image) return image.vdec ? { part: (await loadVdec()).Vdec, ctl: image.vdec } : undefined;
  if (!helpers.videoDecoder || !init.memory || init.fork || typeof VideoDecoder !== "function" || typeof Atomics.waitAsync !== "function") return undefined;
  if (!init.env.some(([k, v]) => k === "OSSYS_WEBCODECS" && (v === "1" || v === "auto"))) return undefined;
  try {
    const [part, make] = await Promise.all([loadVdec(), helpers.videoDecoder()]);
    const ctl = await part.startHelper(make, shared(), (ctl, port) => self.postMessage({ type: "video", buffer: ctl, port }, [port]));
    return ctl ? { part: part.Vdec, ctl } : undefined;
  } catch { return undefined; }
}
// (WebGPU, webgpu.ts, ADR 0167: for a program that imports `webgpu` (one linked with libwebgpu.a), by a helper started
// here for the same reasons. What it has instead of the helper's block is why there is none, as -errno, which the
// library puts into words: this browser has no WebGPU (nothing more is then asked or loaded), the user has not ticked
// it, or the program is confined, whose reach does not have the question; or it was started with OSSYS_WEBGPU=0, by one
// that knows it is better without (ask, where the card is the slower: then nothing of the card is taken, not even this).)
const loadWebgpu = () => import("./webgpu.ts");
/** The tick in Configure > System, "Let programs use the graphics card for computing". */
const COMPUTE_OPTION = "compute.graphics-card";
const EPERM = 1, EIO = 5, EACCES = 13, ENOTSUP = 95, ECANCELED = 125;
async function webgpuFor(init: ProcessInit, shared: () => WebAssembly.Memory): Promise<Parts["webgpu"]> {
  const image = init.thread?.image as ThreadImage | undefined;
  if (image) return typeof image.webgpu === "object" ? { part: (await loadWebgpu()).webgpuImport, ctl: image.webgpu } : image.webgpu;
  if (init.fork || !init.memory) return undefined;
  if (init.env.some(([k, v]) => k === "OSSYS_WEBGPU" && v === "0")) return -ECANCELED;
  if (!helpers.webgpu || !(navigator as Partial<WorkerNavigator>).gpu || typeof Atomics.waitAsync !== "function") return -ENOTSUP;
  try {
    const wimp = new Client(new RingConn(init.sab), interfaces).lookup<DesktopWimp>("ossys:desktop/wimp@0.1");
    const ticked = wimp.getOption(COMPUTE_OPTION) === "on";
    wimp.drop();
    if (!ticked) return -EPERM;
  } catch (e) { return e instanceof CallError || (e instanceof LookupError && e.reason === "denied") ? -EACCES : -EPERM; }
  try {
    const [part, make] = await Promise.all([loadWebgpu(), helpers.webgpu()]);
    const ctl = await part.startHelper(make, shared());
    return ctl ? { part: part.webgpuImport, ctl } : -EIO;
  } catch { return -EIO; }
}
const TRACED = '{"ptrace":{"stops":';
/** How a program is started as to ptrace, from the first bytes of the state it is given: 0 not traced, 1 traced, 2 traced and to be loaded with stop points. */
function tracedStart(state: Uint8Array | undefined): number {
  if (!state || state.length <= TRACED.length) return 0;
  for (let i = 0; i < TRACED.length; i++) if (state[i] !== TRACED.charCodeAt(i)) return 0;
  return state[TRACED.length] === 0x31 ? 2 : 1;
}
/** Whether a program is to have stop points though nothing traces it yet: it was started so, and a tracer may come. */
const debuggable = (init: ProcessInit): boolean => init.attach === true && !init.thread && !init.fork && init.env.some(([k, v]) => k === "OSSYS_DEBUGGABLE" && v === "1");
/** Loads begun before a program came: a spare worker (the kernel worker says so while it waits) loads them ahead. */
const early: { linker?: Promise<typeof Linker>; surfaces?: Promise<typeof Surfaces> } = {};

/** What of the parts `module` needs: OpenGL ES if it imports `ossys_gl`; the dynamic loader if it can
 * dlopen; pixel surfaces if it imports them, draws with OpenGL ES, or can dlopen (a library it loads may import them);
 * loaded code if it imports code_* or can dlopen (as for pixel surfaces); ptrace if it imports that; the browser's
 * video decoder if it imports that (and then only if it was started for it: vdecFor); WebGPU likewise (webgpuFor). */
function partsFor(module: WebAssembly.Module): { gl: boolean; linker: boolean; surfaces: boolean; code: boolean; trace: boolean; vdec: boolean; webgpu: boolean } {
  let gl = false, linker = false, surfaces = false, code = false, trace = false, vdec = false, webgpu = false;
  for (const i of WebAssembly.Module.imports(module)) {
    if (i.module === "ossys_gl") gl = true;
    else if (i.module === "ossys" && i.name.startsWith("dl_")) linker = true;
    else if (i.module === "ossys" && i.name.startsWith("surface_")) surfaces = true;
    else if (i.module === "ossys" && i.name.startsWith("code_")) code = true;
    else if (i.module === "ossys" && i.name === "ptrace") trace = true;
    else if (i.module === "ossys" && i.name === "vdec") vdec = true;
    else if (i.module === "ossys" && i.name === "webgpu") webgpu = true;
  }
  return { gl, linker, surfaces: surfaces || gl || linker, code: code || linker, trace, vdec, webgpu };
}

self.onmessage = (message: MessageEvent<ProcessInit | { warm: true }>) => {
  if ("warm" in message.data) {
    // A spare: the parts are loaded while it waits, off the path of any start (a failure is met again, and reported, when one is wanted).
    early.linker = loadLinker(); early.surfaces = loadSurfaces();
    early.linker.catch(() => {}); early.surfaces.catch(() => {});
    return;
  }
  const init = message.data;
  // (A personality turned off: the process only says so, in start.)
  if (init.personality === "node" && !init.refused) { startNode(init); return; }
  const failed = (e: unknown) => self.postMessage({ type: "crash", message: `a part of the POSIX personality could not be loaded: ${e instanceof Error ? e.message : String(e)}` });
  if (init.personality !== "posix" && !init.refused) { loadWasi().then((wasi) => start(init, { wasi }), failed); return; }
  const want = init.personality === "posix" && !init.refused ? partsFor(init.module) : null;
  // (A fork's child of a traced process is told of ptrace in its state, which is an object: it may be followed, whatever its program imports.)
  const trace = (init.thread?.image as ThreadImage | undefined)?.trace;
  const traced = want === null ? 0 : init.thread ? (trace ? (trace.stops ? 2 : 1) : 0) : init.fork ? ((init.fork.state as { ptrace?: unknown } | undefined)?.ptrace ? 1 : 0) : tracedStart(init.state) || (debuggable(init) ? 2 : 0);
  if (!want || (!want.gl && !want.linker && !want.surfaces && !want.code && !want.trace && !want.vdec && !want.webgpu && !traced && !init.attach)) { start(init, {}); return; }
  // (A helper is given the program's memory before the program runs: made here then, once.)
  let memory: WebAssembly.Memory | undefined;
  const shared = () => (memory ??= sharedMemory(init.memory!));
  Promise.all([want.gl ? loadGl() : undefined, want.linker ? (early.linker ?? loadLinker()) : undefined, want.surfaces ? (early.surfaces ?? loadSurfaces()) : undefined,
    want.code ? loadCode() : undefined, want.gl ? loadJspi() : undefined, want.trace || traced || init.attach ? loadTrace() : undefined, traced === 2 ? loadStops() : undefined,
    want.vdec ? vdecFor(init, shared) : undefined, want.webgpu ? webgpuFor(init, shared) : undefined]).then(
    ([gl, linker, surfaces, code, jspi, trace, stops, vdec, webgpu]) => start(init, { ...(memory ? { memory } : {}), ...(webgpu !== undefined ? { webgpu } : {}), ...(vdec ? { vdec } : {}), ...(gl ? { gl } : {}), ...(linker ? { linker } : {}), ...(surfaces ? { surfaces } : {}), ...(code ? { code } : {}), ...(jspi ? { jspi } : {}), ...(trace ? { trace, tracer: want.trace } : {}), ...(stops ? { stops } : {}) }),
    failed,
  );
};

/**
 * A Node program: the Node personality (packages/node) runs it in this worker, loaded only for such a
 * process. In the browser a Node process never comes here: the kernel worker starts it in the sandbox. This is for
 * Node (the tests, the `ossys` command).
 */
function startNode(init: ProcessInit): void {
  const post = self.postMessage.bind(self);
  // Never on the page's origin: only where the host is Node. (The runtime is named by a URL the page's build does not follow.)
  if (typeof (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node !== "string") {
    post({ type: "crash", message: "a Node program runs only in the sandbox" });
    return;
  }
  const runtime = new URL("../../node/src/worker.ts", import.meta.url).href;
  (import(/* @vite-ignore */ runtime) as Promise<typeof import("../../node/src/worker.ts")>).then(({ runNode }) => runNode(init)).catch((e: unknown) => post({ type: "crash", message: `the Node personality failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}` }));
}

function start(init: ProcessInit, { gl, linker, surfaces, code: loaded, jspi, wasi: WasiPart, trace, tracer, stops, vdec, webgpu, memory: made }: Parts): void {
  let code = CRASHED;
  // The process's count of its processor time (packages/abi/src/ring.ts) carries on across an exec.
  startCpuTime(new Int32Array(init.sab, 0, 8), init.cpu);
  try {
    const conn = new RingConn(init.sab);
    // A program with threads: every call to the kernel is made outside
    // the thread group's lock, so that no thread waiting in one holds up the others.
    let posixRef: Posix | null = null;
    const ring: Conn = init.memory
      ? { call: (m, h, a) => (posixRef ? posixRef.aroundCall(() => conn.call(m, h, a)) : conn.call(m, h, a)), callAsync: (m, h, a) => conn.callAsync(m, h, a) }
      : conn;
    const client = new Client(ring, interfaces);
    const core = client.core<KernelCore>();
    const descriptor = (handle: number) => client.wrap(DESCRIPTOR, handle) as unknown as FsDescriptor;
    const stdio = init.stdio.map(descriptor);
    /** The program failed with `e`: said on its standard error; false if the process has ended otherwise and nothing more is to be done. */
    const failed = (e: unknown): boolean => {
      // A C++ exception nothing caught: it ends the program as std::terminate would, by SIGABRT
      // (what the kernel makes of a crash). Then nothing more is done here.
      if (posixRef?.uncaught(e)) { self.postMessage({ type: "crash", message: "a C++ exception was thrown and not caught" }); return false; }
      // A trap (unreachable, out-of-bounds access, stack overflow) or a failed call.
      // With a debug build (OSSYS_CC_DEBUG) the stack names the functions involved.
      const frames = e instanceof Error && e.stack ? e.stack.split("\n").filter((l) => l.includes("wasm://")).slice(0, 8).map((l) => l.trim().split(" ")[1]).join(" < ") : "";
      const what = (e instanceof Error ? e.message : String(e)) + (frames && !frames.includes("wasm-function") ? ` (in ${frames})` : "");
      // (To the standard error the program has now. The one it was started with may be closed since, and its handle's
      // number another object's: a thread of a program that sent its output elsewhere, GIMP with OSSYS_LOG_TO, once
      // failed here with "wrong-type: handle 3 is ossys:kernel/process", and what had gone wrong was never said.)
      const line = new TextEncoder().encode(`${init.args[0] ?? "program"}: ${what}\n`);
      try { if (!posixRef?.complain(line)) stdio[2]?.write(line); } catch { /* nowhere to say it but the log */ }
      // (And to the host, for the system's log: a standard error nobody reads, a thawed program's whose console was left
      // out at the freeze, say, would otherwise lose it.)
      self.postMessage({ type: "trap", message: what });
      posixRef?.trapped(e);
      return true;
    };
    try {
      const preopens = init.preopens.map((p) => ({ name: p.name, dir: descriptor(p.handle) }));
      if (init.refused) {
        // Its personality is turned off: nothing of the program runs. 126, as a shell says of what it cannot run.
        stdio[2]?.write(new TextEncoder().encode(`${init.args[0] ?? "program"}: ${init.refused}\n`));
        code = 126;
      } else if (init.personality === "posix") {
        // The Net module, looked up when a program first wants a socket. Null if it is not loaded
        // (asked again each time, so a module loaded later is found). `again`: the handle kept is a
        // dead instance's (the module was loaded again), so look it up afresh. The
        // old handle is not dropped: another thread of the process may still hold its number.
        let network: NetNetwork | null = null;
        const net = (again = false) => {
          if (!network || again) {
            try { network = client.lookup<NetNetwork>("ossys:net/network@0.2"); } catch { network = null; }
          }
          return network;
        };
        // Its named Unix-domain sockets, looked up when a program first binds or connects one; as above.
        let unix: NetLocal | null = null;
        const local = (again = false) => {
          if (!unix || again) {
            try { unix = client.lookup<NetLocal>("ossys:net/local@0.2"); } catch { unix = null; }
          }
          return unix;
        };
        // FileSwitch's advisory locks, looked up when a program first locks a file.
        let fileLocks: FsLocks | null | undefined;
        const locks = () => {
          if (fileLocks === undefined) {
            try { fileLocks = client.lookup<FsLocks>("ossys:fs/locks@0.3"); } catch { fileLocks = null; }
          }
          return fileLocks;
        };
        // The Personalities module, looked up when a program execs a file that is neither WebAssembly nor a script.
        let personas: SystemPersonalities | null | undefined;
        const personalities = () => {
          if (personas === undefined) {
            try { personas = client.lookup<SystemPersonalities>("ossys:system/personalities@0.1"); } catch { personas = null; }
          }
          return personas;
        };
        // FileSwitch's watchers (inotify), looked up when a program first makes one.
        let fileswitch: FsFileswitch | null | undefined;
        const watcher = () => {
          if (fileswitch === undefined) {
            try { fileswitch = client.lookup<FsFileswitch>("ossys:fs/fileswitch@0.3"); } catch { fileswitch = null; }
          }
          return fileswitch?.watcher() ?? null;
        };
        // What modules hold in memory (sysinfo's sharedram), asked of the kernel's module manager.
        let modules: KernelModules | null | undefined;
        const shared = () => {
          if (modules === undefined) {
            try { modules = client.lookup<KernelModules>("ossys:kernel/modules@0.2"); } catch { modules = null; }
          }
          try { return modules ? modules.areas().reduce((n, a) => n + Number(a.bytes), 0) : 0; } catch { return 0; }
        };
        // The Audio module, looked up when a program first opens /dev/dsp. Null if it is not loaded.
        let sound: AudioOutput | null | undefined;
        const audio = () => {
          if (sound === undefined) {
            try { sound = client.lookup<AudioOutput>("ossys:audio/output@0.1"); } catch { sound = null; }
          }
          return sound;
        };
        // The Sync module's named semaphores, looked up at the first sem_open.
        let named: SyncSemaphores | null | undefined;
        const semaphores = () => {
          if (named === undefined) {
            try { named = client.lookup<SyncSemaphores>("ossys:sync/semaphores@0.1"); } catch { named = null; }
          }
          return named;
        };
        // Its regions of the buffer processes share, looked up when a region is first made or opened.
        let held: SyncRegions | null | undefined;
        const regions = () => {
          if (held === undefined) {
            try { held = client.lookup<SyncRegions>("ossys:sync/regions@0.8"); } catch { held = null; }
          }
          return held;
        };
        // Its eventfd and timerfd, and its message queues and semaphore sets: looked up when a program first makes one.
        let counters: SyncEvents | null | undefined;
        const events = () => {
          if (counters === undefined) {
            try { counters = client.lookup<SyncEvents>("ossys:sync/events@0.5"); } catch { counters = null; }
          }
          return counters;
        };
        let queues: SyncIpc | null | undefined;
        const ipc = () => {
          if (queues === undefined) {
            try { queues = client.lookup<SyncIpc>("ossys:sync/ipc@0.3"); } catch { queues = null; }
          }
          return queues;
        };
        const root = preopens.find((p) => p.name === "/");
        if (!root) throw new Error("a POSIX program needs the root directory");
        // What the user lent a confined program as it was started (ADR 0136): a look at each makes it its tree's, before
        // the program runs. (Anyone else's look does nothing; the handle stays, unused.)
        if (!init.state && !init.fork && !init.thread) for (const p of preopens) if (p.name === "lent") { try { p.dir.stat(); } catch { /* not a loan */ } }
        // A program with threads imports its memory, shared: the first thread makes it, the others are given it.
        const image = init.thread?.image as ThreadImage | undefined;
        const memory = image?.memory ?? made ?? (init.memory ? sharedMemory(init.memory) : undefined);
        // Its size is in the section ossys.memory, which ossys-cc adds after linking; a strip afterwards takes it away.
        if (!memory && WebAssembly.Module.imports(init.module).some((i) => i.kind === "memory")) {
          throw new Error("this program imports its memory (it has threads) but has no ossys.memory section to say how large: was it stripped after linking? (strip only the name section: llvm-objcopy --remove-section=name)");
        }
        // Listening sockets handed over at the start (a service started on demand),
        // as preopens named "listen:<type>:<name in hex>": descriptors 3 and on, with LISTEN_FDS
        // and LISTEN_PID saying so, as systemd's socket activation does.
        const listening = init.state || init.fork ? [] : preopens.flatMap((p) => {
          const m = /^listen:(\d+):((?:[0-9a-f]{2})*)$/.exec(p.name);
          return m ? [{ desc: p.dir, type: Number(m[1]), name: new Uint8Array((m[2]!.match(/../g) ?? []).map((h) => parseInt(h, 16))) }] : [];
        });
        const env: [string, string][] = listening.length === 0 ? init.env
          : [...init.env.filter(([k]) => k !== "LISTEN_FDS" && k !== "LISTEN_PID" && k !== "LISTEN_FDNAMES"), ["LISTEN_FDS", String(listening.length)], ["LISTEN_PID", String(init.pid)]];
        // A traced program whose tracer asked for stop points: its code with them, compiled here (the kernel's module,
        // and its cache of compiled programs, are the unrewritten program's). One that cannot have them says why and
        // runs as it is, traced all the same.
        let traced: Traced | undefined;
        if (stops && image) traced = new stops({ loaded: image.trace!.stops, memory: image.memory });
        else if (stops) {
          const path = init.args[0]?.startsWith("/") ? init.args[0] : init.state ? (JSON.parse(new TextDecoder().decode(init.state)) as { exe?: string }).exe ?? "" : "";
          try {
            traced = new stops({ path, root: root.dir, ...(memory ? { memory } : {}) });
          } catch (e) {
            // (Nothing is said for a program that only may be debugged: it may be any, as may those it starts.)
            if (tracedStart(init.state)) stdio[2]?.write(new TextEncoder().encode(`${init.args[0] ?? "program"}: no stop points: ${e instanceof Error ? e.message : String(e)}\n`));
          }
        }
        const program = traced?.module ?? init.module;
        const posix = new Posix({
          pid: init.pid, ppid: init.ppid, args: init.args, env, stdio, root: root.dir, listening,
          process: client.lookup<KernelProcess>("ossys:kernel/process@0.2"), core, wrap: descriptor, state: init.state, net, local, audio, locks, personalities, watcher, shared, semaphores,
          wrapSemaphore: (handle) => client.wrap(SEMAPHORE, handle) as unknown as SyncSemaphore,
          regions, wrapRegion: (handle) => client.wrap(REGION, handle) as unknown as SyncRegion,
          events, ipc, wrapSemaphoreUser: (handle) => client.wrap(SEMAPHORE_USER, handle) as unknown as SyncSemaphoreUser,
          // The buffer processes share: the kernel's host adds it to every start message.
          ...((init as ProcessInit & { shared?: SharedArrayBuffer }).shared ? { sharedBuffer: (init as ProcessInit & { shared: SharedArrayBuffer }).shared } : {}),
          wrapLock: (handle) => client.wrap(LOCK_OWNER, handle) as unknown as FsLockOwner,
          wrapStream: (handle) => client.wrap(STREAM, handle) as unknown as AudioStream,
          wrapSocket: (handle) => client.wrap(SOCKET, handle) as unknown as NetSocket, fork: init.fork,
          wrapWebsocket: (handle) => client.wrap(WEBSOCKET, handle) as unknown as NetWebsocket,
          signals: new Int32Array(init.thread?.process ?? init.sab, 0, HEADER_WORDS), boot: init.boot,
          // Who the process runs as: the kernel's host adds it to the start message.
          ...((init as ProcessInit & { user?: { uid: number; gid: number } }).user ? { user: (init as ProcessInit & { user: { uid: number; gid: number } }).user } : {}),
          call: (methodId, handle, args) => ring.call(methodId, handle, args),
          sendImage: (image) => self.postMessage({ type: "fork-image", image }, image.memory ? [image.memory] : []),
          module: program,
          sendSurface: (message) => (message.type === "surface" && message.port ? self.postMessage(message, [message.port]) : self.postMessage(message)),
          ...(gl ? { gl } : {}), ...(linker ? { linker } : {}), ...(surfaces ? { surfaces } : {}), ...(loaded ? { code: loaded } : {}), ...(jspi ? { jspi } : {}), ...(vdec ? { vdec } : {}), ...(webgpu !== undefined ? { webgpu } : {}),
          ...(trace ? { trace, tracer: tracer === true } : {}), ...(traced ? { stops: traced } : {}),
          cwd: init.env.find(([k]) => k === "PWD")?.[1] ?? "/",
          onUnimplemented: (nr) => stdio[2]?.write(new TextEncoder().encode(`${init.args[0] ?? "program"}: system call ${nr} is not implemented\n`)),
          ...(memory ? { memory, sendThread: (image: ThreadImage) => self.postMessage({ type: "thread", image }) } : {}),
          ...(init.thread && image ? { thread: { tid: init.thread.tid, image }, meter: new Int32Array(init.sab, 0, 8) } : {}),
        });
        posixRef = posix;
        const imports = posix.imports();
        traced?.wrap(imports);
        const instance = instantiate(program, imports);
        const ran = init.thread ? posix.runThread(instance) : posix.run(instance);
        // (A program entered so that it can be suspended runs on after this returns: posix.ts's #drive.)
        if (typeof ran !== "number") {
          ran.then((c) => core.exit(c), (e: unknown) => { if (failed(e)) core.exit(CRASHED); }).catch((e: unknown) => self.postMessage({ type: "crash", message: e instanceof Error ? e.message : String(e) }));
          return;
        }
        code = ran;
      } else {
        const wasi = new WasiPart!({ args: init.args, env: init.env, stdio, preopens });
        code = wasi.run(new WebAssembly.Instance(init.module, wasi.imports(init.module)));
      }
    } catch (e) {
      if (!failed(e)) return;
    }
    core.exit(code);
  } catch (e) {
    // The kernel could not be reached at all. Tell it the only other way there is.
    self.postMessage({ type: "crash", message: e instanceof Error ? e.message : String(e) });
  }
}
