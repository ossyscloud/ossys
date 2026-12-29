// Control-plane messages between the page and the kernel worker. Interface calls never
// travel this way: they use the shared-memory call rings.
import type { DisplayCommand, DisplayEvent, KernelCaps } from "@ossys/kernel";
import type { NodeStart } from "../../sandbox/src/protocol.ts";

export type ToKernel =
  /** `safe` boots to the Supervisor's prompt and starts nothing; `boot` names a program to
      start in place of what /etc/boot says (the desktop); `options` are the desktop's stored options, `tz` the time zone programs are to have (a POSIX TZ rule);
      `user` who is using OSSys, as the gate said (none: `user`, 1000); `sparing`: nothing is run only to have it ready (/sys/warm). */
  | { type: "hello"; safe?: boolean; sparing?: boolean; boot?: string; options?: [string, string][]; tz?: string; user?: Identity }
  /** What the user did on the desktop. */
  | { type: "display-event"; event: DisplayEvent }
  /** What the user typed, as UTF-8. The Console module applies the line discipline. */
  | { type: "console-input"; bytes: Uint8Array }
  | { type: "console-size"; rows: number; cols: number }
  /** Asks for the kernel's boot marks (see boot.ts) again, for what has happened since kernel-up. */
  | { type: "marks" }
  /** The page has handled kernel-up and painted what it shows first (the desktop, or the console where there is none): boot is over for the user. */
  | { type: "shown" }
  /** The sandbox stopped answering, or could not be made: the Node processes running end. */
  | { type: "sandbox-lost"; message: string }
  /** The account's key for suspended sessions, as asked (`snapshot-key-wanted`), or why there is none. */
  | { type: "snapshot-key"; request: number; key?: Uint8Array; why?: string };

/** Who is using OSSys: their login name, uid and group's gid; and the groups the gate's admin put them in. */
export interface Identity { name: string; uid: number; gid: number; groups?: { name: string; gid: number }[] }

/** The kernel's boot marks: `performance.mark` entries named "ossys:..." with the worker's clock origin. */
export interface BootMarks { origin: number; marks: [string, number][] }

/** What the Audio module asks of the page's audio half (control only: samples go through shared rings). */
export type AudioCommand =
  | { op: "open"; id: number; ring: SharedArrayBuffer }
  | { op: "close"; id: number }
  | { op: "tone"; frequencyHz: number; durationMs: number; volume: number }
  | { op: "master"; gain: number };

export type FromKernel =
  /** The words the page's audio half keeps up to date and the Audio module reads (AUDIO_STATUS). */
  | { type: "audio-hello"; status: SharedArrayBuffer }
  | { type: "audio"; command: AudioCommand }
  | { type: "kernel-up"; version: string; caps: KernelCaps; modules: string[]; marks?: BootMarks }
  | ({ type: "marks" } & BootMarks)
  | { type: "boot-failed"; message: string }
  /** How many of the boot modules have loaded, for the splash's progress bar. */
  | { type: "boot-progress"; done: number; of: number }
  /** Bytes for the on-screen console. */
  | { type: "console-output"; bytes: Uint8Array }
  /** Something for the desktop to do. */
  | { type: "display"; command: DisplayCommand; /** With a frame surface's surface-attach, the first time: the port its frames come on. */ port?: MessagePort; /** With the first surface-attach of a process that decodes video through its helper: the control block and the helper's port (ADR 0159). */ video?: { buffer: SharedArrayBuffer; port: MessagePort } }
  /** Such a process has ended. */
  | { type: "video-gone"; owner: number }
  /** The page's end of a port to HostFS's worker, made at each start of it. */
  | { type: "host-port"; port: MessagePort }
  /** CloudFS's end is in its worker; this is the page's. */
  | { type: "cloud-port"; port: MessagePort }
  /** A Node process to start in the sandbox; `port` leads to its relay here, and goes on to the sandbox's frame. */
  | { type: "node-process"; pid: number; start: NodeStart; port: MessagePort }
  /** The Checkpoint module wants the account's key for suspended sessions: the page gives the one it keeps for the session,
   *  or asks the gate (`fresh`: the kept one failed to open a copy), and answers `snapshot-key`. */
  | { type: "snapshot-key-wanted"; request: number; fresh?: boolean };
