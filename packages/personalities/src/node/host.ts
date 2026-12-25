// OSSys in Node: the kernel on this thread, each process in a worker thread making blocking calls over its
// shared-memory ring, and each module that has a worker of its own in another. What the tests'
// stack (packages/personalities/test/stack.ts) and the `ossys` command (packages/cli) both stand on: they differ only
// in which modules they load and what the console is.
import { Worker } from "node:worker_threads";
import { sharedRegionsBuffer, SurfaceTable } from "@ossys/abi";
import { Kernel, type AudioPort, type ForkImage, type KernelHost, type NetPort } from "@ossys/kernel";
import type { TestHost } from "@ossys/kernel/testing";
import { loadCoreModule } from "@ossys/modules";
import { COMPILE_CACHE, moduleWorkers } from "@ossys/modules/node";

/** Whether a spare process worker is kept ready (below). */
const SPARE_WORKER = true;

export interface NodeKernelOptions {
  /** The way out to the network for the Net module (a test's stand-in, or a relay in this process). */
  net?: NetPort;
  /** The stored options, as the page would hand them over (network.mode, .relay, .token...). */
  options?: [string, string][];
  /** The page's audio, as a stand-in. */
  audio?: AudioPort;
  /** Who every process runs as; none: `user`, 1000. */
  user?: { uid: number; gid: number; groups?: number[] };
  /** Modules other than the core ones, by name: loaded in the kernel's thread. */
  modules?: Record<string, NonNullable<Awaited<ReturnType<KernelHost["loadModule"]>>>>;
}

/**
 * Makes `host` (a test host, whose console and screen are stand-ins the caller may replace) run processes and
 * modules in Node's worker threads, and gives it a kernel.
 */
export function nodeKernel(host: TestHost, options: NodeKernelOptions = {}): { kernel: Kernel; workers(): number } {
  let workers = 0;
  const surfaces = new SurfaceTable();
  // A spare worker, its process worker loaded and waiting (unref'd: it keeps nobody's Node running), taken by the next
  // start, which makes the next spare: so a start does not wait for a worker thread to load the personality's modules.
  // Node only (the browser's process workers are the page's; its kernel worker keeps no spare).
  let spare: { worker: Worker; ready: boolean } | null = null;
  const fresh = () => {
    const made = { worker: new Worker(new URL("./process-thread.ts", import.meta.url), { env: { ...process.env, NODE_COMPILE_CACHE: COMPILE_CACHE } }), ready: false };
    made.worker.unref();
    made.worker.on("message", (m: { type: string }) => { if (m.type === "ready") made.ready = true; });
    made.worker.on("error", () => { if (spare === made) spare = null; });
    made.worker.on("exit", () => { if (spare === made) spare = null; });
    return made;
  };
  host.startProcess = (init, onCrash) => {
    const taken = spare ?? fresh();
    spare = SPARE_WORKER ? fresh() : null;
    const worker = taken.worker;
    worker.ref();
    const start = () => worker.postMessage({ ...init, shared: host.shared, ...(options.user ? { user: { uid: options.user.uid, gid: options.user.gid, groups: options.user.groups ?? [] } } : {}) });
    if (taken.ready) start();
    workers++;
    worker.on("exit", () => { workers--; });
    worker.on("error", (e: Error) => onCrash(e.message));
    worker.on("message", (m: { type: string; message?: string; image?: ForkImage; token?: number; buffer?: SharedArrayBuffer }) => {
      if (m.type === "ready") start();
      // Pixel surfaces, kept as the page's host keeps them: the buffer goes with the surface-attach command.
      else if (m.type === "surface") surfaces.offer(init.pid, worker, m.token, m.buffer);
      else if (m.type === "surface-free") surfaces.free(init.pid, m.token);
      else if (m.type === "crash") onCrash(m.message ?? "");
      else if (m.type === "fork-image" && m.image) kernel.forkImage(init.pid, m.image);
      else if (m.type === "thread" && m.image) kernel.threadImage(init.pid, m.image);
    });
    return { terminate: () => { surfaces.ended(worker); void worker.terminate(); } };
  };
  const shown = host.display.send;
  host.display.send = (command) => {
    if (command.type !== "surface-attach") return shown(command);
    // (A thawed process's surface: its worker posts it as it starts.)
    if (command.later) { const rest = { ...command }; delete rest.later; surfaces.when(command.owner, command.token, (buffer) => shown({ ...rest, buffer })); return; }
    shown({ ...command, buffer: command.token ? surfaces.find(command.owner, command.token) : null });
  };
  const extra = options.modules ?? {};
  host.loadModule = async (name) => extra[name.toLowerCase()] ?? loadCoreModule(name);
  // Net's way out, and the audio, are carried to their modules' workers from here.
  host.startModule = moduleWorkers(host.logs, () => host.net, () => host.audio);
  host.net = options.net;
  host.display.options = options.options ?? [];
  host.audio = options.audio;
  // The buffer processes share: the Sync module's regions, carried in every start message.
  host.shared = sharedRegionsBuffer();
  const kernel = new Kernel(host);
  return { kernel, workers: () => workers };
}
