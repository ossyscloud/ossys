// The sandbox's document: a hidden frame of the page, on an origin of its own, where Node processes run.
// It answers only the page's origins this build was made for (never one it is told), and only messages from its parent
// window. For each process the page hands it a start and a port to the process's relay in the kernel worker; it makes
// the process's call buffer and worker here, and relays between them (relay.ts, the sandbox's half), on this thread.
import { createCallBuffer } from "../../abi/src/ring.ts";
import { sandboxHalf } from "./relay.ts";
import { SURFACE, SURFACE_HEADER_BYTES } from "../../abi/src/pixel-surface.ts";
import { TAG, type FromFrame, type NodeStart, type ToFrame } from "./protocol.ts";

declare const __OSSYS_SANDBOX_PARENTS__: string[];
declare const __OSSYS_SANDBOX_VERSION__: string;

/** The page's origins this build serves (packages/sandbox/vite.config.ts): fixed at build time, never taken from the address. */
const PARENTS: readonly string[] = __OSSYS_SANDBOX_PARENTS__;
/** The one that spoke first: the frame then answers only it. */
let parentOrigin = "";

const tell = (message: FromFrame) => {
  // (Before the page has spoken its origin is not known: each allowed one is tried, and the browser delivers to none
  // but the one the parent really has.)
  for (const origin of parentOrigin ? [parentOrigin] : PARENTS) window.parent.postMessage(message, origin);
};

/** Node processes' workers running here, by pid and thread ("<pid>" for a process's first, "<pid>.<tid>" for a Worker's thread). */
const running = new Map<string, { worker: Worker; stop(): void }>();

function start(pid: number, init: NodeStart, port: MessagePort): void {
  const key = init.thread ? `${pid}.${init.thread.tid}` : String(pid);
  running.get(key)?.stop();
  const sab = createCallBuffer();
  /** The process's pixel surfaces' copies of their headers (its worker's, shared): where the kernel's counts are written. */
  const mirrors = new Map<number, Int32Array>();
  const worker = new Worker(new URL("./ossys-node-runtime.ts", import.meta.url), { type: "module", name: "ossys-node" });
  const end = () => { worker.terminate(); if (running.get(key)?.worker === worker) running.delete(key); };
  const relay = sandboxHalf(sab, port, end, ([token, ack, state, frames, taken]) => {
    const m = mirrors.get(token);
    if (!m) return;
    Atomics.store(m, SURFACE.STATE, state); Atomics.store(m, SURFACE.FRAMES, frames); Atomics.store(m, SURFACE.TAKEN, taken); Atomics.store(m, SURFACE.ACK, ack);
    Atomics.notify(m, SURFACE.ACK); Atomics.notify(m, SURFACE.TAKEN);
  });
  const crash = (why: string) => { relay.crash(why); end(); };
  worker.onerror = (event) => { event.preventDefault(); crash(event.message || "the Node process's worker failed"); };
  worker.onmessageerror = () => crash("the Node process's worker sent what could not be read");
  worker.onmessage = (event: MessageEvent<{ type?: string; message?: string; image?: unknown; name?: string; data?: unknown }>) => {
    if (event.data?.type === "crash") crash(event.data.message ?? "unknown error");
    // A BroadcastChannel's message (ossys-node-runtime.ts: how a process's threads share SharedArrayBuffers): to the
    // process's other workers, and no other process's.
    else if (event.data?.type === "broadcast" && typeof event.data.name === "string") {
      for (const [other, r] of running) if (r.worker !== worker && (other === String(pid) || other.startsWith(`${pid}.`))) r.worker.postMessage({ broadcast: event.data.name, data: event.data.data });
    }
    // A Worker about to start (node:worker_threads): what it hands over goes to the kernel (threadImage), and the kernel's
    // start of the thread comes back here as a start of its own (a worker, call buffer and relay of its own).
    else if (event.data?.type === "thread") relay.thread(event.data.image);
    // A pixel surface (wimp.Surface): made by the kernel worker, which this copy of its header hears from; presents carry rows.
    else if (event.data?.type?.startsWith("surface")) {
      const d = event.data as { type: string; token?: unknown; width?: unknown; height?: unknown; format?: unknown; mirror?: unknown; pixels?: unknown; stride?: unknown; top?: unknown; rects?: unknown };
      const token = d.token, int = (v: unknown): v is number => Number.isInteger(v);
      if (!int(token)) return crash("a surface with no token");
      if (d.type === "surface" && int(d.width) && int(d.height) && int(d.format) && d.mirror instanceof SharedArrayBuffer && d.mirror.byteLength >= SURFACE_HEADER_BYTES && !mirrors.has(token) && mirrors.size < 256) {
        mirrors.set(token, new Int32Array(d.mirror, 0, SURFACE_HEADER_BYTES / 4));
        relay.surface({ op: "create", token, width: d.width, height: d.height, format: d.format });
      } else if (d.type === "surface-present" && mirrors.has(token) && d.pixels instanceof Uint8Array && int(d.stride) && int(d.top)) {
        const rects = Array.isArray(d.rects) && d.rects.every((r) => Array.isArray(r) && r.length === 4 && r.every(int)) ? d.rects as [number, number, number, number][] : null;
        relay.surface({ op: "present", token, pixels: d.pixels, stride: d.stride, top: d.top, rects });
      } else if (d.type === "surface-free") { if (mirrors.delete(token)) relay.surface({ op: "free", token }); }
      else crash(`a Node process asked for ${d.type} wrongly`);
    }
    // Nothing else is taken from a Node process's worker: no fork images.
    else crash(`a Node process may not ask for ${String(event.data?.type)}`);
  };
  running.set(key, { worker, stop: () => { relay.stop(); end(); } });
  worker.postMessage({ ...init, sab });
}

window.addEventListener("message", (event: MessageEvent<ToFrame>) => {
  if (event.source !== window.parent || !PARENTS.includes(event.origin)) return;
  if (parentOrigin && event.origin !== parentOrigin) return;
  const message = event.data;
  if (message?.tag !== TAG) return;
  parentOrigin = event.origin;
  if (message.type === "ping" && Number.isInteger(message.n)) tell({ tag: TAG, type: "pong", n: message.n });
  else if (message.type === "start" && Number.isInteger(message.pid) && message.pid > 0 && event.ports.length === 1 && message.start?.personality === "node") {
    start(message.pid, message.start, event.ports[0]!);
  }
});

// Offline: a service worker of this origin keeps this build's files (sw.js, made by the build; none in development).
if (__OSSYS_SANDBOX_VERSION__ !== "dev" && "serviceWorker" in navigator) {
  navigator.serviceWorker.register(new URL("./sw.js", location.href), { scope: "./" }).catch(() => {});
}

tell({ tag: TAG, type: "ready", version: __OSSYS_SANDBOX_VERSION__, isolated: self.crossOriginIsolated && typeof SharedArrayBuffer === "function" });
