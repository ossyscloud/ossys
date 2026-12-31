// What the Checkpoint module (checkpoint.ts, loaded only when a session is suspended or resumed) offers the Wimp, which
// freezes and thaws Terminal windows' shells through it, and where the account's key for snapshots comes
// from. Kept apart, and small, so that the Wimp can name these without the Checkpoint module's code coming with it.

import type { CheckpointPart } from "@ossys/kernel";
import type { Bound, PackStore } from "./checkpoint-blocks.ts";

export type { Bound, PackStore } from "./checkpoint-blocks.ts";

/**
 * A module's part of a snapshot with what the Checkpoint module asks of it beyond the kernel's `CheckpointPart`
 * (Checkpoint 0.10.0; the kernel only hands the part over, so these are the Checkpoint module's alone).
 */
export interface ModulePart extends CheckpointPart {
  /**
   * Its descriptors of ossys:fs/types are its own to describe (`keeps`, `describe`), not by what their stat says: the Sync
   * module's eventfds, timerfds and POSIX queues. A function: those for which it says so (FileSwitch's inotify
   * instances); the others are files and directories, kept by the Checkpoint module's own rules.
   */
  descriptors?: boolean | ((rep: object) => boolean);
  /**
   * At a thaw, once the pipes are made and before any object is: what the part keeps module-wide put back (the Sync
   * module's queues and sets, under their own ids), `pids` being the processes about to be thawed. Called again for each
   * thaw of the same snapshot (one for each tag). Its answer, where it cannot: why, and the processes whose trees are
   * then started again with every tree that holds one of its objects. Never half done.
   */
  before?(data: unknown, pids: ReadonlySet<number>): { why: string; pids: number[] } | void | Promise<{ why: string; pids: number[] } | void>;
}

/** Where a snapshot's bytes are written and read: the one place, so that encryption comes in here. */
export interface SnapshotStore {
  write(bytes: Uint8Array): Promise<void>;
  read(): Promise<Uint8Array>;
  /**
   * A store that is a file (the Checkpoint module's own, sealed or not): which (its path, and the label it is sealed
   * under), and how the file stands now (its inode, size and time; null if it is not there), so that what was written
   * to it can be known to be still there as written.
   */
  id?: string;
  stamp?(): Promise<string | null>;
  /** Where the snapshot's packs are (format 4): none, and a table holds all its pages. */
  packs?: PackStore;
  /** A sealed store's bytes opened, with the id they were sealed as (null: sealed by an OSSys before 1.4's format 2 seal). */
  opened?(): Promise<{ bytes: Uint8Array; id: string | null }>;
}

/** Trees frozen and held at rest (none of their processes runs) until `release`. */
export interface Held {
  /**
   * The trees frozen: their root and every pid; `lost`, the members left out (each that could not be frozen, with all
   * below it), which carry on unfrozen: at a thaw, the parent of each sees it end by SIGHUP.
   */
  exact: { root: number; pids: number[]; lost: { pid: number; why: string }[] }[];
  /** The trees that could not be: their root, and why. They carry on, and are to be started again. */
  again: { pid: number; args: string[]; why: string }[];
  /** The highest pid frozen (0: none). */
  top: number;
  /**
   * Writes the snapshot (each terminal described as the freeze's `terminal` says now); returns its size. `captured` is
   * called once all of it has been taken, before it is compressed and stored: the processes may carry on from then.
   * `unchanged` (a checkpoint's): nothing is written, and 0 answered, if the snapshot is the same as the last this module
   * wrote to the same file and that file is still as it was written. The same: every byte but the time it was taken
   * and each process's processor time. `bind`, asked once all is taken and before the table is made: the ids of the
   * session's other sealed parts kept with it, which the table names (ADR 0106); null: the keeping was given up, and
   * nothing is written.
   */
  write(store: SnapshotStore, captured?: () => void, unchanged?: boolean, bind?: () => Promise<Bound | null>): Promise<number>;
  /** The processes carry on (`carryOn`), or are ended. */
  release(carryOn: boolean): void;
}

/** What a thaw did, tree by tree: each root's pid, and why it was not made again ("" if it was; else with its programs' names). */
export interface Thawed { trees: { root: number; why: string; names?: string[] }[]; report: string[] }

export interface CheckpointApi {
  /** Why one of these processes could not be frozen ("pid N: why"), or "" if each could, by a dry run: what they hold is looked at, nothing is frozen. */
  check(pids: number[]): Promise<string>;
  /** Which members of the tree `pids` (its root first) a freeze would leave out, by the same dry run, each with why; none if the tree would be frozen whole or not at all. */
  apart(pids: number[]): Promise<[pid: number, why: string][]>;
  /**
   * Freezes each root's tree within `ms` (without the members that cannot be, if what is left can stand without them; else not at all). A terminal other than the console's is kept only
   * where `terminal` describes it (the Wimp: a Terminal window's, its screen and size); a pseudo-terminal always.
   * `tags` names roots' trees ("program", a desktop program's), for a thaw to ask for those alone.
   */
  freeze(roots: number[], how: { ms: number; terminal?(rdev: bigint): unknown; tags?: Map<number, string> }): Promise<Held>;
  /**
   * Makes the trees of a snapshot again. Their roots become `parent`'s children (the Terminal that asked), if given.
   * A Terminal window's terminal is made again by `terminal` (given its device number and what was described), which
   * answers the device number it has now (null: it could not be: that tree is not made again). `tag`: only the trees
   * of that tag ("": those of none); all of them if it is not given. `progress`: told after each process is made, how
   * many have been in this thaw, and how many the snapshot has (of every tag).
   */
  thaw(store: SnapshotStore, how: { parent?: number; terminal?(rdev: bigint, described: unknown): Promise<bigint | null>; tag?: string; progress?(done: number, all: number): void }): Promise<Thawed>;
  /**
   * A file of the snapshot, sealed with AES-256-GCM under `key`: a fresh nonce for each write, `label` and its id as
   * associated data (`how.id`, the keeping's, or a fresh one each write). `how.packs`: the directory its packs are kept
   * in, sealed the same way.
   */
  sealed(path: string, key: Uint8Array, label: string, how?: { packs?: string; id?: string }): SnapshotStore;
  /** A file as it is, unsealed (where the Wimp takes the Filer's archive of a session's files from, and puts it back). */
  plain(path: string): SnapshotStore;
  /**
   * Removes the packs beside `store` that none of `tables` names (each table kept beside them that is there), once a new
   * table is in its place: only where a keeping since the last may have left any. How many were removed.
   */
  collect(store: SnapshotStore, tables: SnapshotStore[]): Promise<number>;
  /** What the table in `store` binds the session's other sealed parts to; null for a snapshot of an earlier format. */
  bound(store: SnapshotStore): Promise<Bound | null>;
}

/** What a sealed store's read says of a file that is not sealed (as a session's `files` was before OSSys 1.4). */
export const NOT_SEALED = "it is not a sealed snapshot";
/** Why a part sealed as OSSys 1.3 and earlier sealed (seal.ts's SEALED_1) is refused: here, so that the Wimp knows it without loading seal.ts. */
export const SEALED_1_REFUSED = "it was sealed by OSSys 1.3 or earlier, whose sealing this OSSys no longer accepts; suspend the session again to keep it in the present form";

const apis = new WeakMap<object, CheckpointApi>();
/** The Checkpoint module offers itself to the other modules of the system whose modules share `host`. */
export const offerCheckpoint = (host: object, api: CheckpointApi): void => { apis.set(host, api); };
export const checkpointOf = (host: object): CheckpointApi | undefined => apis.get(host);

/**
 * The account's key for snapshots, or why there is none: the host asks the page, which keeps it in its memory for the
 * session once the sign-in gate gave it (or, in development without one, uses a fixed key). Asked each time it is
 * needed, and never kept here: it reaches no process, file or local storage. `fresh`: the key given failed to open
 * something sealed, so the page is to ask the gate again rather than give the one it keeps.
 */
const keys = new WeakMap<object, (fresh?: boolean) => Promise<Uint8Array | string>>();
export const keySource = (host: object, ask: (fresh?: boolean) => Promise<Uint8Array | string>): void => { keys.set(host, ask); };
export const snapshotKey = (host: object, fresh = false): Promise<Uint8Array | string> => keys.get(host)?.(fresh) ?? Promise.resolve("this system has no key for suspended sessions");
