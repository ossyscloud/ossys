// What passes between the page, the sandbox's frame and the kernel worker for Node processes.
// Interface calls never travel as these messages' own fields: they are a process's call frames, carried as they are.
//
//   page <-> frame       window.postMessage, each side checking the other's origin and window
//   kernel <-> frame     one MessagePort a process, made by the kernel worker and handed through the page
import type { ProcessInit } from "../../kernel/src/module.ts";

/** What a Node process's worker in the sandbox is started with: its start message less what cannot cross origins. */
export type NodeStart = Omit<ProcessInit, "sab" | "module" | "fork" | "thread" | "memory"> & {
  /** Who the process runs as, as the kernel worker adds it to every start. */
  user?: { uid: number; gid: number; groups?: number[] };
  /** A thread of the process (node:worker_threads), not its first: its id, and what the Worker that made it handed over (plain data). */
  thread?: { tid: number; image: unknown };
};

/** The tag every message between the page and the frame carries, so that nothing else posted to either is taken for one. */
export const TAG = "ossys-sandbox";

export type FromFrame =
  /** The frame has loaded: its build's version, and whether it is cross-origin isolated (SharedArrayBuffer and Atomics.wait). */
  | { tag: typeof TAG; type: "ready"; version: string; isolated: boolean }
  | { tag: typeof TAG; type: "pong"; n: number };

export type ToFrame =
  /** Start a Node process; its port (transferred with this) leads to its relay in the kernel worker. */
  | { tag: typeof TAG; type: "start"; pid: number; start: NodeStart }
  | { tag: typeof TAG; type: "ping"; n: number };

// On a process's port. From the sandbox: a Uint8Array whose first REPORT_BYTES are the words of its call buffer's
// header the kernel reads (REPORT), then the call frame, if any (none: only the words changed). Or `{ crash }`, or
// `{ thread }` (what a Worker hands the kernel's host before it calls start-thread: the kernel's threadImage), or
// `{ surface }` (a pixel surface made, presented to, or let go).
// From the kernel: a Uint8Array reply frame, `{ sig, seq }` (signals now waiting), `{ unsig }` (no longer), `{ parent }`, `{ end }`,
// `{ surfaceWords }` (a surface's counts, as they change).

/** The header words reported, in this order: signals waiting (4), memory size (5), processor time (6), running since (7); then the last `seq` taken. */
export const REPORT = [4, 5, 6, 7] as const;
export const REPORT_BYTES = (REPORT.length + 1) * 4;

/**
 * A Node program's pixel surface (lib/ossys/surfaces.ts in packages/node): made by the kernel worker, which keeps the
 * SharedArrayBuffer the page shows; each present carries the rows it changed (`top` the first), red first or blue first
 * as the surface's format says; `rects` null for the whole surface.
 */
export type SurfaceOp =
  | { op: "create"; token: number; width: number; height: number; format: number }
  | { op: "present"; token: number; pixels: Uint8Array; stride: number; top: number; rects: [number, number, number, number][] | null }
  | { op: "free"; token: number };

export type PortControl =
  | { crash: string }
  | { thread: unknown }
  | { surface: SurfaceOp }
  /** A surface's words as they are now in the kernel's copy: token, ACK, STATE, FRAMES, TAKEN. */
  | { surfaceWords: [number, number, number, number, number] }
  | { sig: number; seq: number }
  | { unsig: number }
  /** The process's parent now, its first having ended. */
  | { parent: number }
  | { end: true };
