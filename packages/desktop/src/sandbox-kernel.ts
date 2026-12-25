/// <reference lib="webworker" />
// The kernel worker's side of Node processes. A process whose personality is "node" never gets a worker
// of this origin: it runs in the sandbox, a hidden frame of the page on an origin of its own. Its call buffer stays
// here, served by the kernel as any process's; its relay's kernel half (packages/sandbox/src/relay.ts) feeds the buffer
// from, and drains it to, a port whose other end the page hands to the frame. The frame is made by the page when the
// first Node process of a session starts, never at boot.
import type { KernelHost, ProcessInit } from "@ossys/kernel";
import { presentDamage, SURFACE, SURFACE_FORMAT, SURFACE_HEADER_BYTES, SURFACE_MAX_PIXELS, SURFACE_MAX_SIDE, surfaceBuffer, writeRects, clipRect, type SurfaceRect, type SurfaceTable } from "@ossys/abi";
import { kernelHalf } from "../../sandbox/src/relay.ts";
import type { NodeStart, SurfaceOp } from "../../sandbox/src/protocol.ts";
import type { FromKernel } from "./protocol.ts";

type Started = ReturnType<KernelHost["startProcess"]>;

/** Node processes' workers running, the first and each Worker's thread: what to tell them when the sandbox is lost. */
const running = new Set<(why: string) => void>();

/**
 * Starts the relay of a Node process's worker (its first, or a thread a Worker of node:worker_threads asked for), and
 * asks the page to start the worker in the sandbox. `user` is who it runs as (the kernel worker adds it to every
 * process's start); `onThread` passes on what a Worker hands over before it starts a thread (the kernel's threadImage).
 */
export function startNodeProcess(init: ProcessInit, onCrash: (message: string) => void, user: NodeStart["user"], onThread: (image: unknown) => void, table?: SurfaceTable): Started {
  // (A Node process has no fork: its child_process starts programs afresh.)
  if (init.fork) {
    setTimeout(() => onCrash("a Node process cannot fork"), 0);
    return { terminate() {} };
  }
  let ended = false;
  const crash = (why: string) => { if (!ended) { ended = true; running.delete(crash); onCrash(why); } };
  const channel = new MessageChannel();
  const surfaces = table ? nodeSurfaces(init.pid, table) : null;
  const stop = kernelHalf(init.sab, channel.port1, crash, onThread, surfaces ? surfaces.op : undefined);
  running.add(crash);
  const start: NodeStart = {
    pid: init.pid, ppid: init.ppid, personality: "node", args: init.args, env: init.env, stdio: init.stdio, preopens: init.preopens,
    boot: init.boot, cpu: init.cpu, ...(init.state ? { state: init.state } : {}), ...(user ? { user } : {}),
    // (A thread's: its id and what its Worker handed over. Not the process's call buffer: it cannot cross origins.)
    ...(init.thread ? { thread: { tid: init.thread.tid, image: init.thread.image } } : {}),
  };
  self.postMessage({ type: "node-process", pid: init.pid, start, port: channel.port2 } satisfies FromKernel, [channel.port2]);
  return {
    terminate() {
      ended = true;
      running.delete(crash);
      surfaces?.end();
      stop();
    },
  };
}

/** The page says the sandbox stopped answering (or could not be made): every Node process running ends, as crashed. */
export function sandboxLost(why: string): void {
  for (const crash of [...running]) crash(why);
}

/**
 * A Node process's pixel surfaces (wimp.Surface), kept here for it: a SharedArrayBuffer cannot cross from the sandbox,
 * so each is made here and offered to the surface table under the process's pid as a POSIX process's worker would offer
 * its own; each present brings the rows it changed, copied in. What the page writes back (TAKEN, FRAMES, STATE) is sent
 * to the sandbox as it changes, and every 100 ms at most while nothing changes it.
 */
function nodeSurfaces(pid: number, table: SurfaceTable): { op(op: SurfaceOp, words: (w: [number, number, number, number, number]) => void): void; end(): void } {
  const owner = {};
  const mine = new Map<number, { header: Int32Array; pixels: Uint32Array; width: number; height: number; bgr: boolean; live: boolean }>();
  const watch = async (token: number, s: { header: Int32Array; live: boolean }, words: (w: [number, number, number, number, number]) => void) => {
    let last = "";
    while (s.live) {
      const w: [number, number, number, number, number] = [token, Atomics.load(s.header, SURFACE.ACK), Atomics.load(s.header, SURFACE.STATE), Atomics.load(s.header, SURFACE.FRAMES), Atomics.load(s.header, SURFACE.TAKEN)];
      const key = w.join();
      if (key !== last) { last = key; words(w); }
      const r = Atomics.waitAsync(s.header, SURFACE.TAKEN, w[4], 100);
      if (r.async) await r.value;
    }
  };
  return {
    op(op, words) {
      if (op.op === "create") {
        const { token, width, height, format } = op;
        if (mine.has(token) || mine.size >= 256 || width < 1 || height < 1 || width > SURFACE_MAX_SIDE || height > SURFACE_MAX_SIDE || width * height > SURFACE_MAX_PIXELS || (format !== SURFACE_FORMAT.RGBX && format !== SURFACE_FORMAT.BGRX)) return;
        const buffer = surfaceBuffer(width, height);
        const s = { header: new Int32Array(buffer, 0, SURFACE_HEADER_BYTES / 4), pixels: new Uint32Array(buffer, SURFACE_HEADER_BYTES, width * height), width, height, bgr: format === SURFACE_FORMAT.BGRX, live: true };
        mine.set(token, s);
        table.offer(pid, owner, token, buffer);
        void watch(token, s, words);
      } else if (op.op === "present") {
        const s = mine.get(op.token);
        if (!s || !(op.pixels instanceof Uint8Array)) return;
        const rects = (op.rects ?? [[0, 0, s.width, s.height]]).map((r) => clipRect(r as SurfaceRect, s.width, s.height)).filter((r): r is SurfaceRect => r !== null);
        if (!rects.length || !writeRects(s.pixels, s.width, op.pixels, op.stride, op.top, rects, s.bgr)) return;
        // (The page holds the lock only to copy a few words: a short wait here, as a process's worker waits.)
        presentDamage(s.header, op.rects ? rects : null, (on, index, value) => { const until = performance.now() + 1; while (Atomics.load(on, index) === value && performance.now() < until) { /* the page is copying a few words */ } });
      } else if (op.op === "free") {
        const s = mine.get(op.token);
        if (!s) return;
        s.live = false;
        mine.delete(op.token);
        table.free(pid, op.token);
      }
    },
    end() { for (const s of mine.values()) s.live = false; mine.clear(); table.ended(owner); },
  };
}
