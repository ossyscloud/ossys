// Checkpoint: the exact core of suspended sessions. Loaded only when a session
// is suspended or resumed. A freeze brings every process of a tree (a shell and what it started) to rest at a wait,
// takes each one's image and the kernel's state for it through the kernel's hooks, describes every object their
// handles lead to so that it can be made again (by path, by its bytes, as an interface, a terminal with its state),
// and asks each module for its part; a thaw, in a freshly booted system, makes the objects again through the system's
// own interfaces, the processes under their own pids, and gives each module its part back. A member that cannot be
// frozen is left out with what is below it, and its parent sees it end by SIGHUP at the thaw; a tree whose root cannot be
// is reported, with the reason, as one to start again: never half frozen; one that cannot be thawed whole
// (a pid taken, its program changed) is not made at all, and is reported so.
import { err, FsOpenFlags, NetReadiness, ok, type AudioOutput, type AudioSampleFormat, type AudioStream, type FsDescriptor, type FsFileswitch, type IoConsole, type KernelModules, type KernelProcess, type NetAddress, type NetLocal, type NetSocket, type NetWebsocket, type NetWebsocketInfo, type Stub, type SystemServiceAdmin } from "@ossys/abi";
import { KERNEL_VERSION, OSSYS_VERSION, pairContents, pipeContents, taskName, type CheckpointHooks, type FrozenProcess, type ModuleDefinition, type ProcessState } from "@ossys/kernel";
import { offerCheckpoint, type CheckpointApi, type Held, type ModulePart, type SnapshotStore, type Thawed } from "./checkpoint-api.ts";
import { digestOf, gunzip, gzip, keep, PAGE, reference, STORED, unmatched, whole, type KeptMemory, type Reference } from "./checkpoint-memory.ts";
import { BIG, collect, knownAfter, parseTable, perPageOf, randomId, readTable, TABLE_FORMAT, TABLE_MAGIC, tableKeys, tableSums, writeTable, type Bound, type Known, type PackStore, type Parts } from "./checkpoint-blocks.ts";
import { seal, unseal } from "./seal.ts";
import { ptyOfMaster, ptysOf, type PtySaved } from "./pty.ts";
import { deviceNumber, terminalOf, terminalsOf, type TerminalSaved } from "./tty.ts";

export type { SnapshotStore } from "./checkpoint-api.ts";

/** An X server, by its program's name. */
const X_SERVER = /(^|\/)X(ossys|vfb)$/;
/** The program that stands in at a thaw for each process a freeze left out, and how long it has to come to its wait. */
const STAND_IN = "/bin/standin";
const STAND_IN_MS = 10_000;
/** How long a process has to come to a wait, by default. */
const WAIT_MS = 500;
/** A sealed file as OSSys before 1.4 wrote it (a nonce, then the sealed bytes, bound to its label alone), and as it writes it now (an id first, bound to the label and the id). */
/** The format a snapshot is written in (checkpoint-blocks.ts); 3 and 2 are read and brought up to it (`decode`). */
const FORMAT = TABLE_FORMAT;
/** The open flags the POSIX personality keeps (O_ACCMODE, O_APPEND): how a file is opened again. */
const O_WRONLY = 1, O_RDWR = 2, O_APPEND = 0o2000;
const DESCRIPTOR = "ossys:fs/types@0.11.0#descriptor";
const CONSOLE = deviceNumber(5, 1);
const SIGWINCH = 28;
/** The devices that hold nothing, which a thaw opens again by their paths. */
const DEVICES = /^\/dev\/(null|zero|full|random|urandom)$/;
/** Those devices by their numbers. */
const GIVEN = new Map([[deviceNumber(1, 3), "/dev/null"], [deviceNumber(1, 5), "/dev/zero"], [deviceNumber(1, 7), "/dev/full"], [deviceNumber(1, 8), "/dev/random"], [deviceNumber(1, 9), "/dev/urandom"]]);

/** An object a process held, as a snapshot describes it. Pipes are named by `pipe`, the same for both ends; a pseudo-terminal's master by its number. */
type Saved =
  | { kind: "service"; type: string }
  | { kind: "pipe"; pipe: number; reads: boolean }
  | { kind: "pair"; pair: number; side: 0 | 1 }
  | { kind: "tty"; rdev: string }
  | { kind: "ptm"; n: number }
  | { kind: "dir"; path: string }
  | { kind: "file"; path: string; flags: number; offset: string; bytes?: Uint8Array; /** (Of one with holes: its size and its runs of data, `bytes` then empty.) */ sparse?: { size: string; runs: [at: string, bytes: Uint8Array][] } }
  /** One of /dev's devices that hold nothing: opened again by its path. */
  | { kind: "device"; path: string; flags: number }
  /** An object of a module's that its part describes and makes again (the Wimp's windows). */
  | { kind: "module"; module: string; type: string; data: unknown }
  /**
   * What the Net module held for it: made again as one the network has dropped (a socket reset, a
   * WebSocket closed with 1006, a response or upload failed), or, for a socket listening inside OSSys or a
   * datagram socket bound there, listening or bound again under its name, what was waiting dropped; a loopback TCP
   * connection, reset (its other end closed).
   */
  | { kind: "dropped"; type: string; what: "socket" | "websocket" | "body" | "upload"; local?: NetAddress | null; peer?: NetAddress | null; info?: NetWebsocketInfo }
  | { kind: "listen"; key: string; path: string | null; name: Uint8Array; type: number; datagram: boolean }
  /**
   * A sound stream of the Audio module's (/dev/dsp): made again as a new stream of the same rate, channels and
   * format. What was written and not yet played is lost (a short gap); the program carries on writing to it.
   */
  | { kind: "audio"; type: string; rate: number; channels: number; format: AudioSampleFormat };

type Lost = { pid: number; ppid: number; pgid: number; sid: number; args: string[] };
/** The stand-in's image, taken once by a freeze that leaves something out (`standIn`), and its program. */
type StandIn = { program: string; hash: string; image: Image; root?: number };

/** A frozen process's memory as it was handed over, to be kept (`keep`) once the snapshot is written. */
class Raw {
  readonly buffer: ArrayBufferLike; readonly hash: string; readonly program: string; readonly carried?: Uint8Array;
  /** Whose memory it is: "<pid> <program's hash>", by which the next keeping finds what this one kept of it. */
  readonly id: string;
  constructor(buffer: ArrayBufferLike, hash: string, program: string, id: string, carried?: Uint8Array) { this.buffer = buffer; this.hash = hash; this.program = program; this.id = id; if (carried) this.carried = carried; }
}
interface Image { memory: Raw | KeptMemory; globals: Record<string, number>; asyncify: number; state: { exe?: string; files: { handle: number; flags: number; path: string | null }[] } }
interface Snapshot {
  /** Its format as written (2, 3 or 4); in memory, once read, every snapshot is as format 4's reads. */
  format: number;
  /** The system that made it: a thaw needs the same, and when, on both clocks. */
  build: { ossys: string; kernel: string };
  time: { wall: number; uptime: number };
  /**
   * Each tree frozen: its root and its pids, and what the caller called it (a thaw may ask for those of one tag).
   * `lost`: each member left out whose parent was kept, made again at the thaw as a stand-in (`standIn`, stopped,
   * holding nothing) and hung up at once, so that its parent sees it end as by SIGHUP.
   */
  trees: { root: number; pids: number[]; tag?: string; lost?: Lost[] }[];
  /** The stand-in's image, where a tree has `lost`. */
  standIn?: StandIn;
  /** `bytes`: its program, where it was read from a filing system that can be written (a memory volume's), or was deleted. */
  processes: { state: ProcessState; program: string; bytes?: Uint8Array; image: Image; handles: [n: number, object: number][]; /** Its other threads' ids (each thread's own is in the first's image). */ tids?: number[] }[];
  objects: Saved[];
  /**
   * `output`: a service's standard output (fd 1) or error (2), read by the Services module; at the thaw, if no
   * process of the snapshot reads it, the Services module gives the process new ones (`service-admin.output-for`).
   */
  pipes: { bytes: Uint8Array; readerOpen: boolean; writerOpen: boolean; output?: { pid: number; fd: 1 | 2 }; /** F_SETPIPE_SZ's, where it is not 64 KiB: set before the bytes go back, or more than 64 KiB would wait for ever. */ capacity?: number }[];
  /** Socket pairs (a Unix socket's connection, or a loopback TCP one): what waits at each end, and which ends a process of the snapshot holds (one that none does is closed at the thaw: its peer is reset). */
  pairs?: { datagram: boolean; chunks: [Uint8Array[], Uint8Array[]]; held: [boolean, boolean] }[];
  /** Each terminal (by device number), its state and what the caller described of it (a Terminal window's screen). */
  terminals: [rdev: string, TerminalSaved, described: unknown][];
  ptys: PtySaved[];
  modules: [title: string, data: unknown][];
  /** Trees that could not be frozen whole: their root, and why. They are started again from their command lines. */
  again: { pid: number; args: string[]; why: string }[];
}

export default {
  manifest: {
    title: "Checkpoint", version: "0.11.10", kind: "js", entry: "modules/checkpoint", isolation: "kernel", checkpoint: true,
    exports: [], imports: ["ossys:kernel/process@0.2", "ossys:kernel/modules@0.2", "ossys:fs/fileswitch@0.3"], optional: ["ossys:net/local@0.2", "ossys:audio/output@0.1", "ossys:system/services@0.3", "ossys:system/service-admin@0.4"],
    commands: [
      { name: "freeze", syntax: "*freeze [-k] [-p] [-t <ms>] <file> <pid>...", help: "Freezes each process's tree into a snapshot in <file>, then ends them (-k: they carry on). -p: its pages in packs in <file>.packs, only those changed since the last written there added. -t: how long each has to come to a wait.", trusted: true },
      { name: "thaw", syntax: "*thaw <file>", help: "Makes the processes of a snapshot again, under their own pids, and lets them carry on.", trusted: true },
    ],
  },
  init(ctx) {
    const hooks = ctx.checkpoint;
    if (!hooks) throw new Error("the kernel gave no checkpoint hooks");
    const files = async () => ctx.lookup("ossys:fs/fileswitch@0.3");
    /** A file of the snapshot's; `packs`, the directory its packs are kept in (none: a table holds all its pages). */
    const fileStore = (path: string, packs?: string): SnapshotStore => ({
      // (Written by anything but a snapshot's own write, the file is no longer known: a rename's new seal, say.)
      write: async (bytes) => { forgetWritten(path); await writeFile(await root(await files()), path, bytes); },
      read: async () => readFile(await root(await files()), path),
      id: path,
      stamp: async () => stampOf(await root(await files()), path),
      ...(packs ? { packs: packStore(packs) } : {}),
    });
    /** A directory of packs, each a file named by its id. */
    const packStore = (dir: string): PackStore => {
      const within = async <T>(f: (r: FsDescriptor) => Promise<T>): Promise<T> => { const r = await root(await files()); try { return await f(r); } finally { await r.dropAsync().catch(() => {}); } };
      return {
        dir,
        write: (id, bytes) => within((r) => writeFile(r, `${dir}/${id}`, bytes)),
        read: (id) => within((r) => readFile(r, `${dir}/${id}`)),
        list: () => within(async (r) => {
          const d = await r.openAtAsync(dir.replace(/^\/+/, ""), FsOpenFlags.read | FsOpenFlags.directory, 0);
          if (!d.ok) return [];
          try { const l = await d.value.readDirAsync(); return l.ok ? l.value.map((e) => e.name) : []; } finally { await d.value.dropAsync().catch(() => {}); }
        }),
        remove: (id) => within(async (r) => { await r.unlinkAtAsync(`${dir}/${id}`.replace(/^\/+/, "")); }),
      };
    };
    const api: CheckpointApi = {
      check: (pids) => check(ctx, hooks, pids),
      apart: (pids) => apart(ctx, hooks, pids),
      freeze: (roots, how) => freeze(ctx, hooks, roots, how),
      thaw: (store, how) => thaw(ctx, hooks, store, how),
      sealed: (path, key, label, how) => sealed(fileStore(path, how?.packs), key, label, how?.id),
      plain: (path) => fileStore(path),
      collect: (store, tables) => sweep(store, tables),
      bound: async (store) => boundOf(await store.read()),
    };
    offerCheckpoint(ctx.host, api);
    return {
      async command(name, tail, out) {
        const words = tail.split(/\s+/).filter(Boolean);
        if (name === "thaw") {
          if (words.length !== 1) { await out.write("Syntax: *thaw <file>\n"); return 1; }
          let done: Thawed;
          try {
            done = await thaw(ctx, hooks, fileStore(words[0]!, `${words[0]!}.packs`), {});
          } catch (e) {
            await out.write(`Not thawed: ${words[0]}: ${e instanceof Error ? e.message : String(e)}\n`);
            return 1;
          }
          for (const line of done.report) await out.write(`${line}\n`);
          return 0;
        }
        let keep = false, packs = false, ms = WAIT_MS;
        for (;;) {
          if (words[0] === "-k") { keep = true; words.shift(); } else if (words[0] === "-p") { packs = true; words.shift(); } else if (words[0] === "-t") { words.shift(); ms = Number(words.shift()); } else break;
        }
        const [file, ...pids] = words;
        if (!file || pids.length === 0 || pids.some((p) => !/^\d+$/.test(p)) || !(ms >= 0)) { await out.write("Syntax: *freeze [-k] [-p] [-t <ms>] <file> <pid>...\n"); return 1; }
        const held = await freeze(ctx, hooks, pids.map(Number), { ms });
        const report = [
          ...held.again.map((a) => `Will be started again: pid ${a.pid} (${a.args[0] ?? "?"}): ${a.why}`),
          ...held.exact.map((t) => `Frozen: ${t.pids.join(" ")}`),
          ...held.exact.flatMap((t) => t.lost.map((l) => `Left out: pid ${l.pid}: ${l.why}`)),
        ];
        try {
          const store = fileStore(file, packs ? `${file}.packs` : undefined);
          const size = await held.write(store);
          // (With packs: those the table now in place no longer names are removed at once.)
          const swept = packs ? await sweep(store, [store]) : 0;
          report.push(`Snapshot: ${held.exact.reduce((n, t) => n + t.pids.length, 0)} processes, ${size} bytes${packs ? `, ${(await store.packs!.list()).length} packs (${swept} removed)` : ""}`);
          held.release(keep);
        } catch (e) {
          held.release(true);
          report.push(`Not kept: ${e instanceof Error ? e.message : String(e)}`);
        }
        for (const line of report) await out.write(`${line}\n`);
        return 0;
      },
    };
  },
} satisfies ModuleDefinition;

type Ctx = Parameters<ModuleDefinition["init"]>[0];

/**
 * Why these processes could not be frozen together ("pid N: why"), or "": a dry run of a freeze for a suspend's form
 * by the kernel's rules and by what each holds, as `object` would describe it, without freezing.
 * What only the freeze can find (a wait its wait-path list does not name, a process that does not come to a wait in
 * time) is found then, as before.
 */
async function check(ctx: Ctx, hooks: CheckpointHooks, pids: number[]): Promise<string> {
  for (const pid of pids) { const why = hooks.freezable(pid); if (why) return `pid ${pid}: ${why}`; }
  const held = pids.map((pid) => ({ pid, handles: hooks.holds(pid) }));
  try {
    const x = await apartFromX(ctx, hooks, pids, held.flatMap((p) => p.handles.map((h) => ({ pid: p.pid, rep: h.rep }))));
    if (x) return `pid ${x.pid}: ${x.why}`;
    const masters = new Set(held.flatMap((p) => p.handles.flatMap((h) => { const m = ptyOfMaster(h.rep); return m ? [m.n] : []; })));
    for (const { pid, handles } of held) {
      for (const h of handles) {
        const why = await keeps(ctx, hooks, h, masters);
        if (why) return `pid ${pid}: ${why}`;
      }
    }
    return "";
  } finally {
    for (const [h, type] of new Map(held.flatMap((p) => p.handles.map((x) => [x.handle, x.type] as const)))) void ctx.client.wrap(type, h).dropAsync().catch(() => {});
  }
}

/**
 * Whether a process of `pids` is connected to an X server that is not among them: its connection would be
 * reset at the thaw, which ends an X client, so it is started again instead. Only X servers are looked at (by name):
 * a connection to another process outside the snapshot is reset as a dropped network would be.
 */
async function apartFromX(ctx: Ctx, hooks: CheckpointHooks, pids: number[], held: { pid: number; rep: object }[]): Promise<{ pid: number; why: string } | null> {
  const mine = new Map(held.flatMap(({ pid, rep }) => { const p = pairContents(rep); return p?.peerOpen ? [[p.pair, pid] as const] : []; }));
  if (mine.size === 0) return null;
  const servers = (await (await ctx.lookup("ossys:kernel/process@0.2")).listAsync()).filter((p) => !pids.includes(p.pid) && X_SERVER.test(p.args[0] ?? p.name));
  for (const server of servers) {
    const handles = hooks.holds(server.pid);
    try {
      for (const h of handles) {
        const p = pairContents(h.rep);
        const pid = p ? mine.get(p.pair) : undefined;
        if (pid !== undefined) return { pid, why: `it is connected to the X server (pid ${server.pid}), which is not frozen with it` };
      }
    } finally {
      for (const h of handles) void ctx.client.wrap(h.type, h.handle).dropAsync().catch(() => {});
    }
  }
  return null;
}

/**
 * The members of a tree (`tree`, its root first, parents before children) to leave out of its freeze, by pid, each
 * saying why: every member `bad` names, with everything below it. None (the tree is then frozen whole or not at all) if
 * the root is bad, or if a bad one has ended (its parent would have to see it end as it did).
 */
function leaveOut(tree: number[], list: { pid: number; ppid: number }[], bad: Map<number, string>): Map<number, string> {
  const out = new Map<number, string>();
  if (bad.size === 0 || bad.has(tree[0]!)) return out;
  for (const pid of tree) {
    const why = bad.get(pid);
    if (!why || out.has(pid)) continue;
    if (/^it (has )?ended$/.test(why)) return new Map();
    const below = [pid];
    for (let i = 0; i < below.length; i++) for (const p of list) if (p.ppid === below[i] && !below.includes(p.pid)) below.push(p.pid);
    for (const p of below) out.set(p, `pid ${pid}: ${why}`);
  }
  return out;
}

/** The dry run of `leaveOut` for a suspend's form: by the kernel's rules, and the X server's connections, without freezing. */
async function apart(ctx: Ctx, hooks: CheckpointHooks, pids: number[]): Promise<[number, string][]> {
  const list = await (await ctx.lookup("ossys:kernel/process@0.2")).listAsync();
  const bad = new Map(pids.slice(1).flatMap((pid) => { const why = hooks.freezable(pid); return why ? [[pid, why] as const] : []; }));
  // (What each holds is looked at only while an X server runs apart from the tree.)
  const x11 = list.some((p) => !pids.includes(p.pid) && X_SERVER.test(p.args[0] ?? p.name));
  for (;;) {
    const lost = leaveOut(pids, list, bad);
    if (bad.size && !lost.size) return [];
    if (!x11) return [...lost];
    const kept = pids.filter((p) => !lost.has(p));
    const held = kept.flatMap((pid) => hooks.holds(pid).map((h) => ({ pid, h })));
    let x;
    try { x = await apartFromX(ctx, hooks, kept, held.map(({ pid, h }) => ({ pid, rep: h.rep }))); } finally { for (const { h } of held) void ctx.client.wrap(h.type, h.handle).dropAsync().catch(() => {}); }
    if (!x || x.pid === pids[0] || bad.has(x.pid)) return [...lost];
    bad.set(x.pid, x.why);
  }
}

/** The stand-in's image, by the hooks of the system that took it: taken once, from the stand-in started and frozen at its wait. */
const standIns = new WeakMap<CheckpointHooks, Promise<StandIn | string>>();

/** The stand-in's image (`STAND_IN`, frozen at its wait, then ended), or why there is none. Taken once; a failure is tried again next time. */
function standIn(ctx: Ctx, hooks: CheckpointHooks): Promise<StandIn | string> {
  const have = standIns.get(hooks);
  if (have) return have;
  const taking = (async (): Promise<StandIn | string> => {
    const procs = await ctx.lookup("ossys:kernel/process@0.2");
    const dir = await root(await ctx.lookup("ossys:fs/fileswitch@0.3"));
    const opened = await Promise.all([FsOpenFlags.read, FsOpenFlags.write, FsOpenFlags.write].map((how) => dir.openAtAsync("dev/null", how, 0))).finally(() => void dir.dropAsync().catch(() => {}));
    if (!opened.every((d) => d.ok)) { for (const d of opened) if (d.ok) void d.value.dropAsync().catch(() => {}); return "/dev/null cannot be opened"; }
    const child = await procs.startAsync(STAND_IN, [STAND_IN], [], "/", opened.map((d) => d.value!), [], 0);
    if (!child.ok) return `${STAND_IN} could not be started (${child.error})`;
    try {
      const f = await hooks.freeze(await child.value.pidAsync(), STAND_IN_MS);
      if (!f.ok) return `${STAND_IN} could not be frozen (${f.error})`;
      for (const h of f.value.handles) void ctx.client.wrap(h.type, h.handle).dropAsync().catch(() => {});
      hooks.release(f.value.state.pid, false);
      const { hash } = f.value.state;
      // (Its root directory's handle, as it had it: given it again at the thaw, which a POSIX program needs to start.)
      const root = f.value.state.preopens.find((p) => p.name === "/")?.handle;
      return { program: STAND_IN, hash, image: { ...f.value.image, memory: new Raw(f.value.image.memory, hash, STAND_IN, `standin ${hash}`) } as Image, ...(root ? { root } : {}) };
    } finally {
      await child.value.killAsync(9).catch(() => {});
      await child.value.waitAsync().catch(() => {});
      await child.value.dropAsync().catch(() => {});
    }
  })();
  standIns.set(hooks, taking);
  void taking.then((s) => { if (typeof s === "string") standIns.delete(hooks); }, () => standIns.delete(hooks));
  return taking;
}

/** Whether a module's part describes this descriptor of its itself (ModulePart.descriptors). */
const ownDescriptor = (own: ModulePart | null, rep: object): boolean => (typeof own?.descriptors === "function" ? own.descriptors(rep) : !!own?.descriptors);

/** Why one object a process holds could not be put back, or "": `object`'s rules, without what the process's personality says of it. */
async function keeps(ctx: Ctx, hooks: CheckpointHooks, h: FrozenProcess["handles"][number], masters: Set<number>): Promise<string> {
  if (h.service || pipeContents(h.rep) || ptyOfMaster(h.rep)) return "";
  const pair = pairContents(h.rep);
  if (pair) return pair.carrying ? `${h.owner} holds a socket with descriptors on their way through it` : "";
  const rdev = terminalOf(h.rep);
  if (rdev !== undefined) {
    const major = rdev >> 32n;
    if (major === 136n && !masters.has(Number(rdev & 0xffffffffn))) return `it uses /dev/pts/${rdev & 0xffffffffn}, whose master another program holds`;
    return rdev === CONSOLE || major === 4n || major === 136n ? "" : `${h.owner} holds a terminal that cannot be put back`;
  }
  // (The network's: dropped, or listening again; a listening socket is a descriptor of the Net module's. A sound stream: opened again.)
  if (h.owner === "Net" || (h.owner === "Audio" && h.type.endsWith("#stream"))) return "";
  if (h.type.endsWith("#descriptor")) {
    // (A module whose descriptors are its own to describe: the Sync module's eventfds, timerfds and queues.)
    const own = await hooks.part(h.owner) as ModulePart | null;
    if (ownDescriptor(own, h.rep)) return own!.keeps?.(h.rep) ?? `${h.owner} holds a descriptor that cannot be put back`;
    const st = await (ctx.client.wrap(DESCRIPTOR, h.handle) as unknown as FsDescriptor).statAsync();
    return st.ok && (st.value.kind === "directory" || st.value.kind === "regular" || st.value.kind === "character-device" && h.owner === "DevFS") ? "" : `${h.owner} holds a descriptor that cannot be put back (${st.ok ? st.value.kind : st.error})`;
  }
  const part = await hooks.part(h.owner);
  const why = part?.keeps?.(h.rep);
  if (why !== undefined) return why;
  return part?.describe ? "" : `${h.owner} holds a ${h.type.split("#").pop()} that cannot be put back`;
}

/** Freezes the trees of `roots` and holds them at rest. */
export async function freeze(ctx: Ctx, hooks: CheckpointHooks, roots: number[], how: { ms: number; terminal?(rdev: bigint): unknown; tags?: Map<number, string> }): Promise<Held> {
  const procs = await ctx.lookup("ossys:kernel/process@0.2");
  let list = await procs.listAsync();
  const snap: Snapshot = {
    format: FORMAT, build: { ossys: OSSYS_VERSION, kernel: KERNEL_VERSION }, time: { wall: Date.now(), uptime: hooks.uptime() },
    trees: [], processes: [], objects: [], pipes: [], pairs: [], terminals: [], ptys: [], modules: [], again: [],
  };
  const frozen: number[] = [];
  const lent: Stub[] = [];
  // (The services' processes: their standard output and error are the Services module's, given again at the thaw.)
  const services = new Set(await ctx.lookup("ossys:system/services@0.3").then(async (s) => (await s.listAsync()).map((x) => x.pid).filter((pid) => pid > 0), () => []));
  const objects = new Map<object, number>(), pipes = new Map<object, number>(), pairs = new Map<object, number>(), terminals = new Set<bigint>(), ptys = new Set<number>();
  const gone = new Map<number, { pid: number; why: string }[]>();
  for (const root of roots) {
    const tree = [root];
    for (let i = 0; i < tree.length; i++) for (const p of list) if (p.ppid === tree[i] && !tree.includes(p.pid)) tree.push(p.pid);
    const args = list.find((p) => p.pid === root)?.args ?? [];
    // Every process of the tree at once: each comes to rest at its next wait. A child made meanwhile (a fork under way
    // as the freeze began) is found by looking again once the others are at rest, and frozen too.
    const got: { pid: number; r: Awaited<ReturnType<CheckpointHooks["freeze"]>> }[] = [];
    for (let more = [...tree]; more.length > 0;) {
      got.push(...await Promise.all(more.map(async (pid) => ({ pid, r: await hooks.freeze(pid, how.ms) }))));
      list = await procs.listAsync();
      more = [];
      for (let i = 0; i < tree.length; i++) for (const p of list) if (p.ppid === tree[i] && !tree.includes(p.pid)) { tree.push(p.pid); more.push(p.pid); }
    }
    let done = got.flatMap((g) => (g.r.ok ? [g.r.value] : []));
    // Members that could not be frozen are left out, with all below them, where what is left can stand without them.
    const bad = new Map(got.flatMap((g) => (g.r.ok ? [] : [[g.pid, g.r.error] as const])));
    let lost = leaveOut(tree, list, bad);
    const failed = got.find((g) => !g.r.ok);
    let why = bad.size && !lost.size && failed && !failed.r.ok ? `pid ${failed.pid}: ${failed.r.error}` : "";
    // (An X server frozen already in this freeze, a tree before this one, is frozen with it: the X service's.)
    while (!why) {
      const x = await apartFromX(ctx, hooks, [...tree.filter((p) => !lost.has(p)), ...frozen], done.flatMap((f) => (lost.has(f.state.pid) ? [] : f.handles.map((h) => ({ pid: f.state.pid, rep: h.rep })))));
      if (!x) break;
      if (x.pid === root || bad.has(x.pid)) { why = `pid ${x.pid}: ${x.why}`; break; }
      bad.set(x.pid, x.why);
      lost = leaveOut(tree, list, bad);
      if (!lost.size) why = `pid ${x.pid}: ${x.why}`;
    }
    // (Each left out is made again at the thaw as the stand-in, whose image is taken once.)
    if (!why && lost.size) {
      const s = await standIn(ctx, hooks);
      if (typeof s === "string") why = `${lost.values().next().value!}; nothing can stand in for it (${s})`;
      else snap.standIn = s;
    }
    if (!why && lost.size) {
      // (Those left out carry on, frozen or not, and nothing of theirs is lent.)
      for (const f of done) if (lost.has(f.state.pid)) { hooks.release(f.state.pid, true); for (const h of f.handles) void ctx.client.wrap(h.type, h.handle).dropAsync().catch(() => {}); }
      done = done.filter((f) => !lost.has(f.state.pid));
    }
    for (const f of done) for (const h of f.handles) if (!lent.some((s) => s.handle === h.handle)) lent.push(ctx.client.wrap(h.type, h.handle));
    const before = { objects: snap.objects.length, pipes: snap.pipes.length, pairs: snap.pairs!.length, processes: snap.processes.length, terminals: new Set(terminals), ptys: new Set(ptys) };
    if (!why) {
      try {
        for (const f of done) snap.processes.push(await describe(ctx, hooks, f, snap, objects, { pipes, pairs }, terminals, ptys, !!how.terminal, services.has(f.state.pid)));
        const alone = [...ptys].find((n) => !snap.objects.some((o) => o.kind === "ptm" && o.n === n));
        if (alone !== undefined) throw new Error(`it uses /dev/pts/${alone}, whose master another program holds`);
      } catch (e) {
        why = e instanceof Error ? e.message : String(e);
      }
    }
    if (why) {
      // Never half frozen: the whole tree carries on, and is noted to be started again.
      for (const f of done) hooks.release(f.state.pid, true);
      snap.objects.length = before.objects; snap.pipes.length = before.pipes; snap.processes.length = before.processes;
      for (const [rep, i] of objects) if (i >= before.objects) objects.delete(rep);
      for (const [pipe, i] of pipes) if (i >= before.pipes) pipes.delete(pipe);
      snap.pairs!.length = before.pairs;
      for (const [pair, i] of pairs) if (i >= before.pairs) pairs.delete(pair);
      for (const t of terminals) if (!before.terminals.has(t)) terminals.delete(t);
      for (const n of ptys) if (!before.ptys.has(n)) ptys.delete(n);
      snap.again.push({ pid: root, args, why });
      continue;
    }
    const pids = tree.filter((p) => !lost.has(p));
    frozen.push(...pids);
    // (A stand-in for each left out whose parent is kept: its pid and place among the groups.)
    const stand = list.flatMap((p) => (lost.has(p.pid) && pids.includes(p.ppid) ? [{ pid: p.pid, ppid: p.ppid, pgid: p.group, sid: p.session, args: p.args }] : []));
    snap.trees.push({ root, pids, ...(how.tags?.has(root) ? { tag: how.tags.get(root)! } : {}), ...(stand.length ? { lost: stand } : {}) });
    gone.set(root, [...lost].map(([pid, why]) => ({ pid, why })));
  }
  // What waits in each pipe and socket pair is taken again now that every tree is at rest: a tree frozen later may have
  // written into one after an earlier tree holding its other end was described (an X client's request to its server).
  for (const [rep, i] of objects) {
    const o = snap.objects[i], pipe = o?.kind === "pipe" ? pipeContents(rep) : null, pair = o?.kind === "pair" ? pairContents(rep) : null;
    if (pipe) Object.assign(snap.pipes[(o as { pipe: number }).pipe]!, { bytes: pipe.bytes, readerOpen: pipe.readerOpen, writerOpen: pipe.writerOpen });
    if (pair) snap.pairs![(o as { pair: number }).pair]!.chunks[pair.side] = pair.chunks;
  }
  let released = false;
  const release = (carryOn: boolean) => {
    if (released) return;
    released = true;
    for (const s of lent) void s.dropAsync().catch(() => {});
    for (const pid of frozen) hooks.release(pid, carryOn);
  };
  return {
    exact: snap.trees.map((t) => ({ root: t.root, pids: [...t.pids], lost: gone.get(t.root) ?? [] })),
    again: snap.again,
    // (The members left out too: a stand-in takes each one's pid at the thaw, for its parent to see it end.)
    top: Math.max(0, ...frozen, ...snap.processes.flatMap((p) => p.tids ?? []), ...[...gone.values()].flat().map((l) => l.pid)),
    release,
    async write(store, captured, unchanged, bind) {
      // The terminals as they are now (what was typed meanwhile is input not yet read), and what the caller says of each.
      snap.terminals = [];
      for (const rdev of terminals) {
        const t = terminalsOf(ctx.host).get(rdev);
        if (t) snap.terminals.push([String(rdev), t.save(), rdev === CONSOLE || rdev >> 32n === 136n ? null : await how.terminal?.(rdev) ?? null]);
      }
      snap.ptys = [...ptys].flatMap((n) => ptysOf(ctx.host)?.get(n)?.save() ?? []);
      // Each module's own part (the Supervisor's prompt, waiting for one of these).
      snap.modules = [];
      const pids = new Set(frozen);
      if (pids.size) {
        const modules = await ctx.lookup("ossys:kernel/modules@0.2") as KernelModules;
        for (const m of await modules.enumerateAsync()) {
          const part = await hooks.part(m.title);
          const data = part ? await part.save(pids) : null;
          if (data !== null && data !== undefined) snap.modules.push([m.title, data]);
        }
      }
      // Everything taken as it is now (the modules' parts may be their live objects): from here the processes may carry
      // on (a checkpoint's), while their memories are kept against their programs' own data and the whole compressed.
      const taken = take(snap);
      captured?.();
      const parts = await kept(taken, await ctx.lookup("ossys:fs/fileswitch@0.3") as FsFileswitch);
      // What the last table written beside these packs kept, by which pages not changed since keep their names and
      // pages stored already are not stored again: this module's own note of it, else that table read (not its packs).
      const where = store.packs?.dir ?? store.id ?? null;
      let before = where ? knownBy.get(where) ?? null : null;
      if (!before && store.packs) before = await store.read().then((b) => knownFrom(b), () => null);
      // (Only packs still there count as stored: a session deleted after its resume, its packs with it, say.)
      if (before && store.packs && before.packs.size) {
        const there = new Set(await store.packs.list());
        for (const id of [...before.packs.keys()]) if (!there.has(id)) before.packs.delete(id);
        for (const [k, id] of before.where) if (!before.packs.has(id)) before.where.delete(k);
      }
      // (What the caller binds this table to, the ids of the parts kept with it, asked for once the packs are stored.)
      // (Packs stored for a keeping given up, or that failed, are named by no table: swept after the next.)
      const table = await writeTable(parts, before, store.packs, bind).catch((e: unknown) => { if (store.packs) unswept.add(store.packs.dir); throw e; });
      // A checkpoint the same as the last written to this file, which is still as it was written, is not written again.
      const id = store.id && store.stamp ? store.id : null;
      const same = id ? await digestOf([reduced(taken.json), ...table.parts.slice(2)]) : "";
      const last = id ? written.get(id) : undefined;
      if (unchanged && last && last.digest === same && last.stamp === await store.stamp!()) return 0;
      const bytes = await pack(table.parts);
      await store.write(bytes);
      const all = bytes.length + table.packBytes;
      if (where) knownBy.set(where, table.known);
      // (Packs that may no longer be named: removed by `collect` once the table is in its place, by the caller.)
      if (store.packs && (table.dropped || !collected.has(store.packs.dir))) unswept.add(store.packs.dir);
      const stamp = id ? await store.stamp!() : null;
      if (id && stamp) written.set(id, { digest: same, stamp });
      return all;
    },
  };
}

/** A frozen process as the snapshot keeps it, with what its handles lead to added to `snap`. Throws, saying why, for anything that cannot be put back. */
async function describe(ctx: Ctx, hooks: CheckpointHooks, f: FrozenProcess, snap: Snapshot, objects: Map<object, number>, pipes: { pipes: Map<object, number>; pairs: Map<object, number> }, terminals: Set<bigint>, ptys: Set<number>, windows: boolean, service = false): Promise<Snapshot["processes"][number]> {
  const state = f.image.state as Image["state"];
  const handles: [number, number][] = [];
  for (const h of f.handles) {
    let at = objects.get(h.rep);
    if (at === undefined) {
      const o = await object(ctx, hooks, h, state, snap, pipes, terminals, ptys, windows);
      if (!o) continue;
      snap.objects.push(o);
      objects.set(h.rep, (at = snap.objects.length - 1));
    }
    handles.push([h.n, at]);
  }
  // A service's standard output and error, pipes the Services module reads: noted, for the thaw to ask it for new ones.
  if (service) {
    for (const fd of [1, 2] as const) {
      const file = (state as { fds?: [number, number, boolean][] }).fds?.find(([n]) => n === fd)?.[1];
      const at = handles.find(([n]) => n === state.files[file ?? -1]?.handle)?.[1];
      const o = at === undefined ? undefined : snap.objects[at];
      if (o?.kind === "pipe" && !o.reads) snap.pipes[o.pipe]!.output ??= { pid: f.state.pid, fd };
    }
  }
  const program = state.exe ?? f.state.args[0] ?? "";
  if (!program.startsWith("/")) throw new Error(`pid ${f.state.pid}: where its program is, is not known`);
  const { image, tids } = threaded(f);
  // A program from a memory volume (or one deleted since) goes with the snapshot: the kernel kept its bytes.
  return { state: f.state, program, ...(f.program ? { bytes: f.program } : {}), image: { ...image, memory: new Raw(image.memory, f.state.hash, program, `${f.state.pid} ${f.state.hash}`, f.program) } as Image, handles, ...(tids.length ? { tids } : {}) };
}

type ThreadFrozen = { thread: { tid: number }; group?: { header: Uint8Array } };
/** A frozen process's state with the time away (the personality's `Frozen.away`) told to it and to each of its other threads. */
function woken(state: unknown, away: [number, number]): unknown {
  const s = state as { frozen: { threads?: { frozen: object }[] } };
  const threads = s.frozen.threads?.map((t) => ({ ...t, frozen: { ...t.frozen, away } }));
  return { ...s, frozen: { ...s.frozen, away, ...(threads ? { threads } : {}) } };
}
/**
 * A process with threads: one image of the first thread's, which carries the memory, the latest of the
 * group's blocks the threads saw at rest (the highest generations), and each other thread's stack, globals and state.
 */
function threaded(f: FrozenProcess): { image: FrozenProcess["image"]; tids: number[] } {
  if (!f.threads?.length) return { image: f.image, tids: [] };
  const all = [f.image, ...f.threads];
  const frozen = (i: FrozenProcess["image"]) => (i.state as { frozen: ThreadFrozen & Record<string, unknown> }).frozen;
  const first = all.find((i) => (i.state as { entry?: string }).entry !== "thread") ?? f.image;
  const others = all.filter((i) => i !== first);
  const gens = (i: FrozenProcess["image"]) => { const h = frozen(i).group?.header; return h ? [2, 3, 4].reduce((n, w) => n + new DataView(h.buffer, h.byteOffset).getInt32(w * 4, true), 0) : -1; };
  const latest = all.reduce((a, b) => (gens(b) > gens(a) ? b : a));
  const main = { ...frozen(first), group: frozen(latest).group, threads: others.map((i) => ({ asyncify: i.asyncify, globals: i.globals, frozen: { ...frozen(i), group: undefined } })) };
  return { image: { ...first, memory: f.image.memory, state: { ...first.state as object, frozen: main } }, tids: others.map((i) => frozen(i).thread.tid) };
}

/** How one object a process holds is to be made again. */
async function object(ctx: Ctx, hooks: CheckpointHooks, h: FrozenProcess["handles"][number], state: Image["state"], snap: Snapshot, seen: { pipes: Map<object, number>; pairs: Map<object, number> }, terminals: Set<bigint>, ptys: Set<number>, windows: boolean): Promise<Saved | null> {
  if (h.service) return { kind: "service", type: h.type };
  const pipe = pipeContents(h.rep);
  if (pipe) {
    let at = seen.pipes.get(pipe.pipe);
    if (at === undefined) {
      snap.pipes.push({ bytes: pipe.bytes, readerOpen: pipe.readerOpen, writerOpen: pipe.writerOpen, ...(pipe.capacity !== 65536 ? { capacity: pipe.capacity } : {}) });
      seen.pipes.set(pipe.pipe, (at = snap.pipes.length - 1));
    }
    return { kind: "pipe", pipe: at, reads: pipe.reads };
  }
  // A socket pair's end (a Unix socket's connection, or a loopback TCP one): kept with what waits in it; an end that no
  // process of the snapshot holds is closed at the thaw, so its peer finds the connection reset.
  const pair = pairContents(h.rep);
  if (pair) {
    if (pair.carrying) throw new Error(`${h.owner} holds a socket with descriptors on their way through it`);
    let at = seen.pairs.get(pair.pair);
    if (at === undefined) {
      snap.pairs!.push({ datagram: pair.datagram, chunks: [[], []], held: [false, false] });
      seen.pairs.set(pair.pair, (at = snap.pairs!.length - 1));
    }
    const p = snap.pairs![at]!;
    p.chunks[pair.side] = pair.chunks;
    p.held[pair.side] = true;
    return { kind: "pair", pair: at, side: pair.side };
  }
  const master = ptyOfMaster(h.rep);
  if (master) {
    ptys.add(master.n);
    terminals.add(deviceNumber(136, master.n));
    return { kind: "ptm", n: master.n };
  }
  const net = await dropped(ctx, h, state);
  if (net) return net;
  if (h.owner === "Audio" && h.type.endsWith("#stream")) {
    const info = await (ctx.client.wrap(h.type, h.handle) as unknown as AudioStream).infoAsync();
    return { kind: "audio", type: h.type, rate: info.sampleRate, channels: info.channels, format: info.format };
  }
  const rdev = terminalOf(h.rep);
  if (rdev !== undefined) {
    const major = rdev >> 32n;
    // (A Terminal window's terminal only where its window can be made again: a suspend of the desktop, which describes it.)
    if (major === 4n && !windows) throw new Error(`${h.owner} holds a Terminal window's terminal (only a suspend of the desktop keeps those)`);
    if (major === 136n) {
      // A pseudo-terminal's slave: its master must be in the snapshot too (held by a process of it), else it is another's.
      ptys.add(Number(rdev & 0xffffffffn));
    } else if (rdev !== CONSOLE && major !== 4n) throw new Error(`${h.owner} holds a terminal that cannot be put back`);
    terminals.add(rdev);
    return { kind: "tty", rdev: String(rdev) };
  }
  if (h.type.endsWith("#descriptor")) {
    const own = await hooks.part(h.owner) as ModulePart | null;
    if (own && ownDescriptor(own, h.rep)) {
      const data = own.describe?.(h.rep);
      if (data !== undefined) return { kind: "module", module: h.owner, type: h.type, data };
      throw new Error(`${h.owner} holds a descriptor that cannot be put back`);
    }
    const d = ctx.client.wrap(DESCRIPTOR, h.handle) as unknown as FsDescriptor;
    const st = await d.statAsync();
    if (st.ok && st.value.kind === "directory") {
      const path = await d.realPathAtAsync(".");
      if (path.ok) return { kind: "dir", path: path.value };
    }
    // A file: by its path, as the process opened it (HTTPFS's and HostFS's inodes depend on the order things were read).
    const file = state.files.find((x) => x.handle === h.n);
    if (st.ok && st.value.kind === "regular" && file?.path) {
      const at = await d.seekAsync(0n, "cur");
      if (!at.ok) throw new Error(`${file.path}: its place could not be read (${at.error})`);
      // A file open for writing where the filing system saves behind (CloudFS: a /home kept in Dropbox) is saved now: it
      // would be saved at its last writer's close, which a frozen program makes only after a resume, if one ever comes.
      // (Where it cannot be, offline, it waits as it did; a filing system that writes at once has no sync.)
      if (file.flags & (O_WRONLY | O_RDWR)) await d.syncAsync(false).catch(() => null);
      // A file deleted while open: its bytes go with the snapshot.
      let bytes: Uint8Array | undefined, sparse: { size: string; runs: [string, Uint8Array][] } | undefined;
      if (st.value.nlink === 0) {
        // (One that holds less than its size has holes, which are not read.)
        if (st.value.blocks !== undefined && st.value.blocks * 512n < st.value.size) {
          sparse = { size: String(st.value.size), runs: await runsOf(d, st.value.size) };
          bytes = new Uint8Array(0);
        } else bytes = await readAll(d);
        await d.seekAsync(at.value, "set");
      }
      return { kind: "file", path: file.path, flags: file.flags, offset: String(at.value), ...(bytes ? { bytes } : {}), ...(sparse ? { sparse } : {}) };
    }
    // (/dev/null and its kin hold nothing: opened again by path.)
    if (st.ok && st.value.kind === "character-device" && file?.path && DEVICES.test(file.path)) return { kind: "device", path: file.path, flags: file.flags };
    // (One the process was given open, not opened itself, has no path in its personality's account: a service's /dev/null
    // from the Services module. Known then by its device number, opened again for reading and writing.)
    const number = st.ok && st.value.kind === "character-device" && !file?.path ? await d.deviceNumberAsync().catch(() => null) : null;
    const given = number?.ok ? GIVEN.get(number.value) : undefined;
    if (given) return { kind: "device", path: given, flags: FsOpenFlags.read | FsOpenFlags.write };
    // A file the process's descriptors no longer name (one closed on exec whose handle is still being let go) is not kept.
    if (st.ok && st.value.kind === "regular" && !file) return null;
    throw new Error(`${h.owner} holds a descriptor that cannot be put back (${st.ok ? st.value.kind : st.error})`);
  }
  // (A module's own object: its part says what it is, or that it cannot be put back.)
  const part = await hooks.part(h.owner);
  const data = part?.describe?.(h.rep);
  if (data !== undefined) return { kind: "module", module: h.owner, type: h.type, data };
  throw new Error(`${h.owner} holds a ${h.type.split("#").pop()} that cannot be put back`);
}

/**
 * What the Net module held, by what the process's personality says of the descriptor and the object's
 * type: null if it is none of those. A connection between two programs inside OSSys that is not loopback TCP (a Unix
 * socket's) is not one: it is not dropped, and such a tree is started again.
 */
async function dropped(ctx: Ctx, h: FrozenProcess["handles"][number], state: Image["state"]): Promise<Saved | null> {
  const file = state.files.find((x) => x.handle === h.n) as (Image["state"]["files"][number] & { unix?: [number, string, number[] | null, string | null, unknown, number, unknown]; inet?: number }) | undefined;
  const unix = file?.unix;
  if (unix) {
    const [type, st, name, key] = unix;
    if ((st === "listening" || st === "bound") && key && name) {
      // (A name in the file tree is known by its inode, which is another at a thaw: it is looked up again by its path.)
      const bound = new TextDecoder().decode(new Uint8Array(name)).replace(/\0[^]*$/, "");
      const path = key.startsWith("fs:") ? (bound.startsWith("/") ? bound : `${(state as { cwd?: string }).cwd ?? ""}/${bound}`) : null;
      return { kind: "listen", key, path, name: new Uint8Array(name), type, datagram: st === "bound" };
    }
    return null;
  }
  if (h.owner !== "Net") return null;
  const what = h.type.endsWith("#socket") ? "socket" : h.type.endsWith("#websocket") ? "websocket" : h.type.endsWith("#http-body") ? "body" : h.type.endsWith("#http-upload") ? "upload" : null;
  if (!what) return null;
  const o: Extract<Saved, { kind: "dropped" }> = { kind: "dropped", type: h.type, what };
  if (what === "socket") {
    const s = ctx.client.wrap(h.type, h.handle) as unknown as NetSocket;
    const [local, peer] = await Promise.all([s.localAddressAsync().catch(() => null), s.peerAddressAsync().catch(() => null)]);
    o.local = local?.ok ? local.value : null;
    o.peer = peer?.ok ? peer.value : null;
  } else if (what === "websocket") {
    const info = await (ctx.client.wrap(h.type, h.handle) as unknown as NetWebsocket).infoAsync().catch(() => null);
    if (info) o.info = { ...info, state: "closed", closeCode: info.state === "closed" ? info.closeCode : 1006, closeReason: info.state === "closed" ? info.closeReason : "", clean: info.state === "closed" && info.clean, buffered: 0 };
  }
  return o;
}

/** An object the network dropped while the session was suspended: every call answers as such a one does. */
function droppedRep(o: Extract<Saved, { kind: "dropped" }>): object {
  const R = NetReadiness, gone = () => err("connection-reset" as const);
  const ready = (want: number) => ok(want & (R.readable | R.writable | R.hangUp | R.failed) || R.hangUp);
  const plain = { drop() {}, dropAsync: async () => {} };
  switch (o.what) {
    case "socket": {
      let told = false;
      const none = () => err("not-connected" as const);
      return {
        ...plain, bind: () => ok(undefined), connect: () => err("is-connected" as const), send: gone, sendTo: gone, receive: gone, receiveFrom: gone,
        shutdown: () => ok(undefined), poll: (want: number) => ready(want), pending: () => 0,
        localAddress: () => (o.local ? ok(o.local) : none()), peerAddress: () => (o.peer ? ok(o.peer) : none()),
        takeError: () => (told ? null : ((told = true), "connection-reset")), setOption: () => ok(undefined), getOption: () => ok(0n),
      };
    }
    case "websocket":
      return {
        ...plain, send: () => err("pipe" as const), receive: () => ok(null), startClose: () => ok(undefined), poll: (want: number) => ready(want),
        info: () => o.info ?? { state: "closed", url: "", protocol: "", extensions: "", closeCode: 1006, closeReason: "", clean: false, buffered: 0, carriedBy: "none" },
      };
    case "body": return { ...plain, read: gone };
    default: return { ...plain, write: gone, send: gone };
  }
}

/** Makes the trees of the snapshot in `store` again, each whole or not at all. */
export async function thaw(ctx: Ctx, hooks: CheckpointHooks, store: SnapshotStore, how: { parent?: number; terminal?(rdev: bigint, described: unknown): Promise<bigint | null>; tag?: string; progress?(done: number, all: number): void }): Promise<Thawed> {
  const snap = await decode(await store.read(), store.packs);
  const all = snap.processes.length;
  // (Only the trees of the tag asked for: a tree without one is a Terminal window's shell's.)
  if (how.tag !== undefined) {
    const tagged = new Set(snap.trees.filter((t) => (t.tag ?? "") === how.tag).flatMap((t) => t.pids));
    snap.trees = snap.trees.filter((t) => (t.tag ?? "") === how.tag);
    snap.processes = snap.processes.filter((p) => tagged.has(p.state.pid));
  }
  const report: string[] = [];
  const trees: Thawed["trees"] = [];
  const fs = await ctx.lookup("ossys:fs/fileswitch@0.3") as FsFileswitch;
  const procs = await ctx.lookup("ossys:kernel/process@0.2") as KernelProcess;
  const dir = await root(fs);
  // Exact only on the system that made it: its tables and the personality's state are not read by another build.
  const other = snap.build.ossys !== OSSYS_VERSION || snap.build.kernel !== KERNEL_VERSION ? `it was made by OSSys ${snap.build.ossys} (kernel ${snap.build.kernel})` : "";
  // Before anything is made, tree by tree: every pid free, every program there as it was (or carried).
  const used = new Set((await procs.listAsync()).map((p) => p.pid));
  const programs = new Map<number, Uint8Array>();
  const refs = new Map<number, Reference>();
  const ok = new Set<number>();
  // (The stand-in for those left out: its program read once, the first time a tree has any.)
  let stand: { image: Image; ref: Reference | null; program: Uint8Array; root?: number } | null = null;
  const standing = async (s?: StandIn): Promise<string> => {
    const bytes = s ? await readFile(dir, s.program).catch(() => null) : null;
    if (!s || !bytes || await sha256(bytes) !== s.hash) return `the stand-in for the programs left out (${s?.program ?? STAND_IN}) is not there as it was`;
    const kept = s.image.memory as KeptMemory, ref = kept.program === undefined ? null : referenceOf(s.hash, bytes);
    const not = await unmatched(kept, ref);
    if (not) return `the stand-in for the programs left out: ${not}`;
    stand = { image: s.image, ref, program: bytes, ...(s.root ? { root: s.root } : {}) };
    return "";
  };
  for (const t of snap.trees) {
    let why = other;
    const taken = t.lost?.find((l) => used.has(l.pid));
    if (taken && !why) why = `pid ${taken.pid} is in use`;
    if (t.lost?.length && !why && !stand) why = await standing(snap.standIn);
    for (const p of snap.processes.filter((x) => t.pids.includes(x.state.pid))) {
      if (why) break;
      if ([p.state.pid, ...p.tids ?? []].some((n) => used.has(n))) { why = `pid ${p.state.pid} is in use`; break; }
      const bytes = p.bytes ?? await readFile(dir, p.program).catch(() => null);
      if (!bytes) why = `${p.program} is not there`;
      else if (await sha256(bytes) !== p.state.hash) why = `${p.program} has changed since the snapshot`;
      else {
        // (Its memory's pages that were the program's own data are taken from it again: they must be those it was kept against.)
        const kept = p.image.memory as KeptMemory;
        const ref = kept.program === undefined ? null : referenceOf(p.state.hash, bytes);
        const not = await unmatched(kept, ref);
        if (not) why = `pid ${p.state.pid}: ${not}`;
        else { programs.set(p.state.pid, bytes); if (ref) refs.set(p.state.pid, ref); }
      }
    }
    trees.push({ root: t.root, why });
    if (!why) ok.add(t.root);
  }
  const inTree = (pid: number) => snap.trees.find((t) => t.pids.includes(pid) && ok.has(t.root));
  const wanted = new Set(snap.processes.filter((p) => inTree(p.state.pid)).flatMap((p) => p.handles.map(([, o]) => o)));
  const fail = (o: number, why: string) => {
    for (const t of snap.trees) {
      if (!ok.has(t.root) || !snap.processes.some((p) => t.pids.includes(p.state.pid) && p.handles.some(([, x]) => x === o))) continue;
      ok.delete(t.root);
      trees.find((x) => x.root === t.root)!.why = why;
    }
  };
  // Monotonic time goes on from where it was (a sleeping program sleeps what was left); the time of day has moved on.
  if (ok.size) hooks.rebase(snap.time.uptime);
  // The boot-time clock counts the time away, as Linux's counts a suspend: what the monotonic clock did not count, which
  // each process adds to its own sum, and all the clock gained, by which its timers keep their deadlines (the time of day
  // gone back counts as no time gone).
  const mono = hooks.uptime() - snap.time.uptime, slept = Math.max(0, Date.now() - snap.time.wall - Math.max(0, mono));
  const away: [number, number] = [slept, Math.max(0, mono) + slept];
  // Terminals: the console's is there; a Terminal window's is made by the caller; a pseudo-terminal under its own number.
  const ttyPath = new Map<string, string>();
  const ptyNumbers = new Set(snap.objects.flatMap((o, i) => (wanted.has(i) && o.kind === "ptm" ? [o.n] : [])));
  for (const [rdev, saved, described] of snap.terminals) {
    const at = snap.objects.findIndex((o, i) => wanted.has(i) && ((o.kind === "tty" && o.rdev === rdev) || (o.kind === "ptm" && String(deviceNumber(136, o.n)) === rdev)));
    if (at < 0) continue;
    const r = BigInt(rdev), major = r >> 32n;
    let now: bigint | null = r;
    if (major === 4n) now = how.terminal ? await how.terminal(r, described) : null;
    else if (major === 136n) now = ptysOf(ctx.host)?.make(snap.ptys.find((p) => p.n === Number(r & 0xffffffffn))) ? r : null;
    if (now === null) {
      for (const [i] of snap.objects.entries()) if (wanted.has(i)) { const o = snap.objects[i]!; if ((o.kind === "tty" && o.rdev === rdev) || (o.kind === "ptm" && String(deviceNumber(136, o.n)) === rdev)) fail(i, `its terminal ${ttyName(r)} could not be made again`); }
      continue;
    }
    const t = terminalsOf(ctx.host).get(now);
    t?.restore(saved);
    // (A pseudo-terminal's size is its master's, as it was.)
    if (major === 136n) t?.resize(saved.state.rows, saved.state.cols);
    ttyPath.set(rdev, ttyName(now));
  }
  const made: Stub[] = [];
  const keep = <T>(s: T): T => { made.push(s as unknown as Stub); return s; };
  // (A module's objects are made by its part, which is told whose they are.)
  const parts = new Map<string, Awaited<ReturnType<CheckpointHooks["part"]>>>();
  const part = async (title: string) => { if (!parts.has(title)) parts.set(title, await hooks.part(title)); return parts.get(title)!; };
  const ends = await Promise.all(snap.pipes.map(async (p) => {
    const [r, w] = await procs.pipeAsync();
    keep(r); keep(w);
    if (p.capacity) await w.setPipeCapacityAsync(p.capacity);
    if (p.bytes.length && !p.output) await w.writeAsync(p.bytes);
    return { r, w };
  }));
  await serviceOutput(ctx, snap, wanted, ends, keep, (pid) => !!inTree(pid));
  // Socket pairs, with what waited at each end; an end nobody of the snapshot held is closed once the processes hold theirs.
  const pairEnds = await Promise.all((snap.pairs ?? []).map(async (p) => {
    const both = await procs.socketPairAsync(p.datagram);
    // (What waits at one end is written at the other, a chunk at a time: a datagram each.)
    for (const side of [0, 1] as const) for (const c of p.chunks[side]) await both[1 - side]!.writeAsync(c);
    keep(both[0]); keep(both[1]);
    return both;
  }));
  // What a part keeps module-wide put back before any object is made (the Sync module's queues and sets, under their own
  // ids): where it cannot, every tree that holds one of its objects, or has a process it names, is started again.
  const thawing = new Set(snap.processes.filter((p) => inTree(p.state.pid)).map((p) => p.state.pid));
  for (const [title, data] of snap.modules) {
    const p = await part(title) as ModulePart | null;
    const no = p?.before ? await p.before(data, thawing) : undefined;
    if (!no) continue;
    for (const t of snap.trees) {
      if (!ok.has(t.root)) continue;
      const needs = snap.processes.some((x) => t.pids.includes(x.state.pid) && (no.pids.includes(x.state.pid) || x.handles.some(([, o]) => { const s = snap.objects[o]; return s?.kind === "module" && s.module === title; })));
      if (!needs) continue;
      ok.delete(t.root);
      trees.find((x) => x.root === t.root)!.why = `${title}: ${no.why}`;
    }
  }
  // (Each part told first of all its objects in the snapshot: windows a later thaw of other trees makes keep their numbers.)
  for (const m of new Set(snap.objects.flatMap((o) => (o.kind === "module" ? [o.module] : [])))) (await part(m))?.reserve?.(snap.objects.flatMap((o) => (o.kind === "module" && o.module === m ? [o.data] : [])));
  const objects = new Map<number, Stub>();
  for (const [i, o] of snap.objects.entries()) {
    if (!wanted.has(i) || !snap.trees.some((t) => ok.has(t.root) && snap.processes.some((p) => t.pids.includes(p.state.pid) && p.handles.some(([, x]) => x === i)))) continue;
    try {
      if (o.kind === "dropped") objects.set(i, keep(ctx.client.wrap(o.type, hooks.adopt(droppedRep(o), o.type, "Checkpoint")) as unknown as Stub));
      else if (o.kind === "listen") objects.set(i, keep(await listenAgain(ctx, o, dir)));
      else if (o.kind === "audio") objects.set(i, keep(await soundAgain(ctx, hooks, o)));
      else if (o.kind === "module") {
        const p = await part(o.module);
        if (!p?.remake) throw new Error(`${o.module} cannot make its objects again`);
        objects.set(i, keep(ctx.client.wrap(o.type, hooks.adopt(await p.remake(o.data), o.type, o.module)) as unknown as Stub));
      } else objects.set(i, keep(await remake(ctx, o, dir, ends, pairEnds, ttyPath)));
    } catch (e) {
      fail(i, e instanceof Error ? e.message : String(e));
    }
  }
  // (Pseudo-terminals stay locked until every end is open again, as they were.)
  for (const n of ptyNumbers) ptysOf(ctx.host)?.settle(n);
  const roots = new Set(snap.trees.map((t) => t.root));
  const back = new Set<number>();
  let count = 0;
  for (const t of snap.trees) {
    if (!ok.has(t.root)) continue;
    const thawed: number[] = [];
    // Those left out first, as stand-ins that do nothing (stopped, holding nothing, their stop already told), so that
    // each parent finds its child there; hung up once the tree is made, the parent hears of it as of any child's end.
    for (const l of t.lost ?? []) {
      const { image, ref, program, root: n } = stand!;
      // (Given the root directory, as it had it when its image was taken: without one it would trap at once.)
      const state: ProcessState = {
        pid: l.pid, ppid: l.ppid, pgid: l.pgid, sid: l.sid, name: l.args[0] ?? STAND_IN, args: l.args, detached: false, env: [], stdio: [], preopens: n ? [{ name: "/", handle: n }] : [], hash: snap.standIn!.hash,
        caught: 0, ignored: 0, blocked: 0, caughtHigh: 0, ignoredHigh: 0, blockedHigh: 0, noChildWait: false, pending: 0, origins: [], queue: [],
        stopped: true, stopSignal: 19, stopReported: true, continuedUnreported: false, started: Date.now(), cpu: 0, childUser: 0, childSystem: 0,
      };
      const r = await hooks.thaw({ state, image: { ...image, memory: whole(image.memory as KeptMemory, ref) }, program, handles: n ? [[n, (dir as unknown as Stub).handle]] : [] });
      if (!r.ok) { ok.delete(t.root); trees.find((x) => x.root === t.root)!.why = `pid ${l.pid}: ${r.error}`; break; }
      thawed.push(l.pid);
    }
    // Children before their parents (the tree is kept root first): a parent that goes on at once must find its children there to wait for.
    for (const p of ok.has(t.root) ? snap.processes.filter((x) => t.pids.includes(x.state.pid)).reverse() : []) {
      const image = { ...p.image, memory: whole(p.image.memory as KeptMemory, refs.get(p.state.pid) ?? null), state: woken(p.image.state, away) };
      // The tree's root becomes the child of whoever asked for it (the Terminal that will look after its window).
      const state = how.parent !== undefined && roots.has(p.state.pid) ? { ...p.state, ppid: how.parent } : p.state;
      const r = await hooks.thaw({ state, image, program: programs.get(p.state.pid)!, handles: p.handles.flatMap(([n, o]) => (objects.has(o) ? [[n, objects.get(o)!.handle] as [number, number]] : [])), ...(p.bytes ? { carried: true } : {}), ...(p.tids ? { tids: p.tids } : {}) });
      if (!r.ok) {
        // Never half thawed: what was made of the tree goes again (below).
        ok.delete(t.root);
        trees.find((x) => x.root === t.root)!.why = `pid ${p.state.pid}: ${r.error}`;
        break;
      }
      thawed.push(p.state.pid);
      report.push(`Thawed: ${p.state.pid} (${p.program})`);
      how.progress?.(++count, all);
    }
    if (!ok.has(t.root)) { for (const pid of thawed) await procs.killAsync(pid, 9).catch(() => {}); continue; }
    for (const l of t.lost ?? []) {
      await procs.killAsync(l.pid, 1).catch(() => {});
      report.push(`Hung up: ${l.pid} (${l.args[0] ?? "?"}), left out of the snapshot`);
    }
    for (const pid of thawed) if (!t.lost?.some((l) => l.pid === pid)) back.add(pid);
  }
  // (A part that put things back module-wide, `before`, tidies them even when no process came back.)
  for (const [title, data] of snap.modules) { const p = await part(title); if (back.size || (p as ModulePart | null)?.before) await p?.restore(data, hooks, back); }
  // A terminal whose screen is not the size it was: its foreground hears of it, as on a resize.
  for (const [rdev, saved] of snap.terminals) {
    const t = ttyPath.has(rdev) ? terminalsOf(ctx.host).get(terminalDevice(ttyPath.get(rdev)!)) : undefined;
    const now = t?.state();
    if (now && now.foreground && (now.rows !== saved.state.rows || now.cols !== saved.state.cols)) await procs.killAsync(-now.foreground, SIGWINCH).catch(() => {});
  }
  // The processes hold their own handles now; ends of pipes nobody held are closed.
  for (const s of made) await s.dropAsync().catch(() => {});
  await dir.dropAsync().catch(() => {});
  forget(new Set(snap.processes.filter((p) => refs.has(p.state.pid)).map((p) => p.state.hash)));
  for (const t of trees) {
    if (!t.why) continue;
    const pids = snap.trees.find((x) => x.root === t.root)!.pids;
    t.names = [...new Set(snap.processes.filter((p) => pids.includes(p.state.pid)).map((p) => taskName(p.state.args.length ? p.state.args : [p.state.name])))];
    report.push(`Not thawed: pid ${t.root}: ${t.why}`);
  }
  for (const a of snap.again) report.push(`To be started again: ${a.args.join(" ")} (${a.why})`);
  return { trees, report };
}

/**
 * A service's standard output and error made again: where a process of a tree being thawed wrote to a pipe the
 * Services module read, and nothing in the snapshot reads it, it is given the writing end of a new pipe of the Services
 * module's (`service-admin.output-for`), which keeps what it writes for the service that adopts it, as for one it
 * started. What waited in the old pipe goes first. Without the Services module, the pipe is made as any other (and its
 * reader closed).
 */
async function serviceOutput(ctx: Ctx, snap: Snapshot, wanted: Set<number>, ends: { r: FsDescriptor; w: FsDescriptor }[], keep: <T>(s: T) => T, thawing: (pid: number) => boolean): Promise<void> {
  const read = new Set(snap.objects.flatMap((o, i) => (wanted.has(i) && o.kind === "pipe" && o.reads ? [o.pipe] : [])));
  const byPid = new Map<number, number[]>();
  for (const [i, p] of snap.pipes.entries()) if (p.output && thawing(p.output.pid) && !read.has(i)) byPid.set(p.output.pid, [...byPid.get(p.output.pid) ?? [], i]);
  const admin = byPid.size ? await ctx.lookup("ossys:system/service-admin@0.4").catch(() => null) as SystemServiceAdmin | null : null;
  const given = new Map<number, FsDescriptor>();
  if (admin) {
    for (const [pid, which] of byPid) {
      const both = await admin.outputForAsync(pid).catch(() => null);
      for (const [n, w] of (both ?? []).entries()) {
        keep(w);
        const i = which.find((x) => snap.pipes[x]!.output!.fd === n + 1);
        if (i !== undefined) given.set(i, w);
      }
    }
  }
  for (const [i, p] of snap.pipes.entries()) {
    if (!p.output) continue;
    const w = given.get(i) ?? ends[i]!.w;
    if (p.capacity) await w.setPipeCapacityAsync(p.capacity).catch(() => {});
    if (p.bytes.length) await w.writeAsync(p.bytes);
    ends[i]!.w = w;
  }
}

/**
 * A sound stream made again: a new one of the Audio module's with the same settings. Where there is no sound
 * now (no Audio module, or no audio host), a stand-in that takes samples at the pace they would be played, so that a
 * program writing them is paced as before and hears nothing.
 */
async function soundAgain(ctx: Ctx, hooks: CheckpointHooks, o: Extract<Saved, { kind: "audio" }>): Promise<Stub> {
  const out = await ctx.lookup("ossys:audio/output@0.1").catch(() => null) as AudioOutput | null;
  const r = out ? await out.openOutputAsync(o.rate, o.channels, o.format) : null;
  if (r?.ok) return r.value as unknown as Stub;
  const frame = o.channels * (o.format === "u8" ? 1 : o.format === "s16le" ? 2 : 4);
  let played = 0n, due = performance.now();
  const info = () => ({ sampleRate: o.rate, channels: o.channels, format: o.format, bufferBytes: 0, framesPlayed: played, underruns: 0, peak: 0 });
  const rep = {
    drop() {}, dropAsync: async () => {},
    async write(data: Uint8Array) {
      const frames = Math.floor(data.length / frame);
      const wait = due - performance.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      due = Math.max(due, performance.now()) + (frames * 1000) / o.rate;
      played += BigInt(frames);
      return ok(Math.max(frames * frame, Math.min(data.length, 1)));
    },
    space: () => 1 << 16, waitWritable: () => ok(true), drain: () => ok(undefined), flush() {}, setVolume: () => ok(undefined), pause() {},
    latency: () => ({ bufferedFrames: 0, latencyUs: 0 }), info, takePeak: () => 0,
  };
  return ctx.client.wrap(o.type, hooks.adopt(rep, o.type, "Checkpoint")) as unknown as Stub;
}

/** A socket listening (or a datagram socket bound) inside OSSys made again under its name: what waited for it is not kept. */
async function listenAgain(ctx: Ctx, o: Extract<Saved, { kind: "listen" }>, dir: FsDescriptor): Promise<Stub> {
  const local = await ctx.lookup("ossys:net/local@0.2").catch(() => null) as NetLocal | null;
  if (!local) throw new Error("the Net module is not loaded, so its listening socket cannot be made again");
  let key = o.key;
  if (o.path !== null) {
    const rel = o.path.replace(/^\/+/, "");
    let st = await dir.statAtAsync(rel);
    // (A socket's file that has gone, as one in /tmp has in a system whose memory volumes did not come back: made again.)
    if (!st.ok && st.error === "noent" && (await dir.makeNodeAtAsync(rel, "socket", 0o777)).ok) st = await dir.statAtAsync(rel);
    if (!st.ok || st.value.kind !== "socket") throw new Error(`its socket ${o.path} is not there`);
    key = `fs:${st.value.dev}:${st.value.ino}`;
  }
  const r = o.datagram ? await local.bindDatagramAsync(key, o.name) : await local.listenAsync(key, o.name, o.type, 128);
  if (!r.ok) throw new Error(`its socket could not listen again (${r.error})`);
  return r.value as unknown as Stub;
}

/** /dev's name for a terminal, from its device number. */
function ttyName(rdev: bigint): string {
  const major = rdev >> 32n, minor = Number(rdev & 0xffffffffn);
  return major === 4n ? `/dev/tty${minor}` : major === 136n ? `/dev/pts/${minor}` : "/dev/console";
}
function terminalDevice(path: string): bigint {
  const m = /^\/dev\/(tty|pts\/)(\d+)$/.exec(path);
  return m ? deviceNumber(m[1] === "tty" ? 4 : 136, Number(m[2])) : CONSOLE;
}

/** An object made again, in this module's table. */
async function remake(ctx: Ctx, o: Saved, dir: FsDescriptor, ends: { r: FsDescriptor; w: FsDescriptor }[], pairEnds: [FsDescriptor, FsDescriptor][], ttys: Map<string, string>): Promise<Stub> {
  switch (o.kind) {
    case "service": return await ctx.client.lookupAsync(o.type as never) as unknown as Stub;
    case "pipe": return (o.reads ? ends[o.pipe]!.r : ends[o.pipe]!.w) as unknown as Stub;
    case "pair": return pairEnds[o.pair]![o.side] as unknown as Stub;
    case "ptm": {
      // (DevFS made it under its number; its master is opened as /dev/ptmx is, the number asked for.)
      ptysOf(ctx.host)!.wanted = o.n;
      try {
        return must(await dir.openAtAsync("dev/ptmx", FsOpenFlags.read | FsOpenFlags.write, 0), "/dev/ptmx") as unknown as Stub;
      } finally { ptysOf(ctx.host)!.wanted = -1; }
    }
    case "tty": {
      if (BigInt(o.rdev) === CONSOLE) return await (await ctx.lookup("ossys:io/console@0.1" as never) as IoConsole).openAsync() as unknown as Stub;
      const path = ttys.get(o.rdev);
      if (!path) throw new Error(`its terminal ${ttyName(BigInt(o.rdev))} could not be made again`);
      return must(await dir.openAtAsync(path.slice(1), FsOpenFlags.read | FsOpenFlags.write, 0), path) as unknown as Stub;
    }
    case "device": {
      const access = (o.flags & 3) === O_RDWR ? FsOpenFlags.read | FsOpenFlags.write : (o.flags & 3) === O_WRONLY ? FsOpenFlags.write : FsOpenFlags.read;
      return must(await dir.openAtAsync(o.path.slice(1), access, 0), o.path) as unknown as Stub;
    }
    case "dir": return must(await dir.openAtAsync(o.path.slice(1) || ".", FsOpenFlags.read | FsOpenFlags.directory, 0), o.path) as unknown as Stub;
    case "file": {
      const access = (o.flags & 3) === O_RDWR ? FsOpenFlags.read | FsOpenFlags.write : (o.flags & 3) === O_WRONLY ? FsOpenFlags.write : FsOpenFlags.read;
      const flags = access | (o.flags & O_APPEND ? FsOpenFlags.append : 0);
      let path = o.path.slice(1);
      if (o.bytes) {
        // A file that was deleted while open: made, opened, and deleted again.
        path = `tmp/.thaw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        await writeFile(dir, path, o.bytes);
        if (o.sparse) await writeRuns(dir, path, o.sparse.size, o.sparse.runs);
      }
      const f = must(await dir.openAtAsync(path, flags, 0), o.path);
      if (o.bytes) await dir.unlinkAtAsync(path);
      await f.seekAsync(BigInt(o.offset), "set");
      return f as unknown as Stub;
    }
    default: throw new Error("a module's object, or the network's, is made where the thaw makes it");
  }
}

// ---- Sealing: seal.ts (shared with the Wimp's recovery copies) ----------------------------------------------

/** A store whose bytes are sealed under `key` on their way out (as `id`, or a fresh one each time) and opened on their way in; its packs too. */
export function sealed(store: SnapshotStore, key: Uint8Array, label: string, id?: string): SnapshotStore {
  return {
    ...(store.id && store.stamp ? { id: `${store.id}\n${label}`, stamp: () => store.stamp!() } : {}),
    ...(store.packs ? { packs: sealedPacks(store.packs, key) } : {}),
    async write(bytes) { await store.write(await seal(bytes, key, label, id ?? randomId())); },
    async read() { return (await unseal(await store.read(), key, label)).bytes; },
    async opened() { return unseal(await store.read(), key, label); },
  };
}

/** Packs sealed as a table is, each bound to its session's id and its own. */
function sealedPacks(packs: PackStore, key: Uint8Array): PackStore {
  return {
    dir: packs.dir, list: () => packs.list(), remove: (id) => packs.remove(id),
    write: async (id, bytes, session) => packs.write(id, await seal(bytes, key, `${session}/pack`, id), session),
    async read(id, session) {
      const o = await unseal(await packs.read(id, session), key, `${session}/pack`);
      if (o.id !== id) throw new Error("it is sealed as another pack");
      return o.bytes;
    },
  };
}

// ---- The snapshot's format ------------------------------------------------------------------------------------
// Written in format 4 (checkpoint-blocks.ts: a table, with packs beside it). Each earlier format that a release wrote is
// read and brought up to the latest a step at a time (`decode`), so that every 1.x format stays readable:
// - format 3 (OSSys 1.3.3 to 1.3.5): "OSSYS-SNAPSHOT 3\n", then gzipped: a 32-bit length and the snapshot as JSON (every byte array
//   {"$b": n}, every memory {"$m": n}), a 32-bit length and the memories as JSON (each a `KeptMemory`, its arrays
//   {"$b": n}), then the arrays, each a 32-bit length and its bytes. Its memories are what a table of format 4 reads as
//   once its pages are in place, so it is brought up by nothing more than being read;
// - format 2 (OSSys 1.2.0 to 1.3.2): a 32-bit length, EARLIER and the snapshot as JSON (format 2 in it), then the arrays,
//   none of it compressed, a memory as the numbers of its pages not all zero and their bytes: brought to format 3 by
//   making those pages STORED and the rest ZERO;
// - format 1 was in no release (development builds of 8 and 9 Dec 2026 alone, before 1.2.0) and is refused.
// What a snapshot read so can then be is the thaw's rules', as for any: one from a release before this build is from
// another build, so its trees are started again (`other`), never thawed.

/** What a snapshot of format 1 or 2 began with, after a 32-bit length. */
const EARLIER = "OSSYS-SNAPSHOT\n";
const EARLIER_WHY = "it was made by a development build of OSSys before 1.2.0, and cannot be resumed";

/** A snapshot taken as it is at one moment: its JSON, and the arrays (small ones and those of BIG or more) and memories it names, to be kept after. */
interface Taken { json: string; blobs: Uint8Array[]; bigs: Uint8Array[]; memories: Raw[] }

function take(snap: Snapshot): Taken {
  const blobs: Uint8Array[] = [], bigs: Uint8Array[] = [], memories: Raw[] = [];
  // (Arrays copied: a module's part may hand over its own, which go on changing once the processes carry on.)
  const json = JSON.stringify(snap, (_k, v: unknown) => (v instanceof Uint8Array ? (v.length >= BIG ? { $k: bigs.push(v.slice()) - 1 } : { $b: blobs.push(v.slice()) - 1 }) : v instanceof Raw ? { $m: memories.push(v) - 1 } : v));
  return { json, blobs, bigs, memories };
}

/** A taken snapshot's parts for its table: each memory kept against its program's own data. */
async function kept(t: Taken, fs: FsFileswitch): Promise<Parts> {
  const used = new Set<string>();
  const memories: Parts["memories"] = [];
  const dir = t.memories.length ? await root(fs) : null;
  try {
    for (const raw of t.memories) {
      const ref = await referenceAt(dir!, raw);
      if (ref) used.add(raw.hash);
      memories.push({ id: raw.id, kept: await keep(raw.buffer, ref) });
    }
  } finally { await dir?.dropAsync().catch(() => {}); }
  forget(used);
  return { json: t.json, blobs: t.blobs, bigs: t.bigs, memories };
}

/** A table's bytes: its parts compressed. */
async function pack(parts: Uint8Array[]): Promise<Uint8Array> {
  const head = new TextEncoder().encode(TABLE_MAGIC), body = await gzip(parts);
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}

/**
 * The snapshot's JSON as two snapshots of a session nobody touched have it alike: without the time it was taken
 * (a thaw sets the monotonic clocks forward to it: from an older snapshot, the programs see the time since then as
 * time they were at rest, and none of them has kept a later reading, or its memory would differ) and each process's
 * processor time (which the freeze itself adds to: from an older snapshot, it is what it was then, and no program has
 * kept a later reading of it either).
 */
function reduced(json: string): Uint8Array {
  const snap = JSON.parse(json) as { time?: unknown; processes: { state: { cpu?: unknown } }[] };
  delete snap.time;
  for (const p of snap.processes) delete p.state.cpu;
  return new TextEncoder().encode(JSON.stringify(snap));
}

/** What this module last wrote to each file (`SnapshotStore.id`): its digest (`reduced`), and the file's stamp after. */
const written = new Map<string, { digest: string; stamp: string }>();
/** What the last table written or read beside each directory of packs (or, without packs, to each file) left known. */
const knownBy = new Map<string, Known>();
/** Directories of packs where a table written since may have left packs no table names, and those swept since this module was loaded. */
const unswept = new Set<string>(), collected = new Set<string>();

function forgetWritten(path: string): void {
  for (const id of written.keys()) if (id === path || id.startsWith(`${path}\n`)) written.delete(id);
}

async function stampOf(dir: FsDescriptor, path: string): Promise<string | null> {
  try {
    const s = await dir.statAtAsync(path.replace(/^\/+/, ""));
    return s.ok ? `${s.value.ino} ${s.value.size} ${s.value.mtimeNs}` : null;
  } finally { await dir.dropAsync().catch(() => {}); }
}

/** A snapshot read, of any format a release wrote, as the latest: its pages from `packs` where it is a table that has them. */
async function decode(bytes: Uint8Array, packs?: PackStore): Promise<Snapshot> {
  // (A snapshot cut short, as one written to a volume that was full, is refused whole: never thawed in part.)
  const short = () => new Error(`it is not whole (${bytes.length} bytes; cut short, as by a full volume)`);
  const text = new TextDecoder();
  const head = /^OSSYS-SNAPSHOT (\d+)\n/.exec(text.decode(bytes.subarray(0, 32)));
  if (!head) {
    if (bytes.length >= 4 + EARLIER.length && text.decode(bytes.subarray(4, 4 + EARLIER.length)) === EARLIER) return from2(decode2(bytes, short));
    throw new Error("not a snapshot");
  }
  const format = Number(head[1]), body = bytes.subarray(head[0].length);
  if (format > FORMAT) throw new Error("it was made by a later OSSys and cannot be resumed by this one");
  if (format === 4) return decode4(body, packs, short);
  if (format === 3) return decode3(body, short);
  throw new Error(EARLIER_WHY);
}

/** For tests: a snapshot's bytes read as the latest, as a thaw reads them. */
export const decodeSnapshot = (bytes: Uint8Array, packs?: PackStore): Promise<unknown> => decode(bytes, packs);

/** Format 4: the table, its pages from its packs and tail; what it leaves known noted for the next keeping beside the same packs. */
async function decode4(body: Uint8Array, packs: PackStore | undefined, short: () => Error): Promise<Snapshot> {
  const t = await readTable(body, packs, short);
  const snap = JSON.parse(t.main, (_k, v: unknown) => {
    if (!(v && typeof v === "object")) return v;
    if ("$b" in v) { const b = t.blobs[(v as { $b: number }).$b]; if (!b) throw short(); return b; }
    if ("$k" in v) { const b = t.bigs[(v as { $k: number }).$k]; if (!b) throw short(); return b; }
    if ("$m" in v) { const m = t.memories[(v as { $m: number }).$m]; if (!m) throw short(); return m; }
    return v;
  }) as Snapshot;
  if (snap.format !== 4) throw short();
  if (packs) knownBy.set(packs.dir, knownAfter(t, memoryIds(snap, (m) => t.memories.indexOf(m as KeptMemory), t.memories.length)));
  return snap;
}

/** Each memory's "<pid> <hash>" (as `Raw.id`), by its index (`indexOf`). */
function memoryIds(snap: Snapshot, indexOf: (memory: unknown) => number, n: number): string[] {
  const ids = new Array<string>(n).fill("");
  for (const p of snap.processes) { const i = indexOf(p.image.memory); if (i >= 0) ids[i] = `${p.state.pid} ${p.state.hash}`; }
  if (snap.standIn) { const i = indexOf(snap.standIn.image.memory); if (i >= 0) ids[i] = `standin ${snap.standIn.hash}`; }
  return ids;
}

/** What a table of format 4 (its bytes, opened) leaves known for the next keeping, without reading its packs; null for anything else. */
async function knownFrom(bytes: Uint8Array): Promise<Known | null> {
  if (new TextDecoder().decode(bytes.subarray(0, TABLE_MAGIC.length)) !== TABLE_MAGIC) return null;
  const p = await parseTable(bytes.subarray(TABLE_MAGIC.length), () => new Error("not whole")).catch(() => null);
  if (!p) return null;
  const snap = JSON.parse(p.main) as Snapshot;
  const ids = memoryIds(snap, (m) => (m && typeof m === "object" && "$m" in m ? (m as { $m: number }).$m : -1), p.tables.length);
  p.tables.forEach((t, i) => { if (ids[i]) p.known.memories.set(ids[i]!, perPageOf(t.kinds, tableKeys(t), tableSums(t))); });
  return p.known;
}

/** What a snapshot's table binds the session's other sealed parts to (format 4), or null (an earlier format, or none). */
async function boundOf(bytes: Uint8Array): Promise<Bound | null> {
  if (new TextDecoder().decode(bytes.subarray(0, TABLE_MAGIC.length)) !== TABLE_MAGIC) return null;
  const p = await parseTable(bytes.subarray(TABLE_MAGIC.length), () => new Error("its table is not whole"));
  return p.known.keeping ?? null;
}

/** The packs each table of `tables` that is there names (a table that is there and cannot be read: null, so that nothing is removed). */
async function namedBy(tables: SnapshotStore[]): Promise<Set<string> | null> {
  const live = new Set<string>();
  for (const t of tables) {
    if (t.stamp && await t.stamp() === null) continue;
    const bytes = await t.read().catch(() => null);
    if (!bytes) return null;
    if (new TextDecoder().decode(bytes.subarray(0, TABLE_MAGIC.length)) !== TABLE_MAGIC) continue;
    const p = await parseTable(bytes.subarray(TABLE_MAGIC.length), () => new Error("not whole")).catch(() => null);
    if (!p) return null;
    for (const id of p.known.packs.keys()) live.add(id);
  }
  return live;
}

/**
 * Removes the packs beside `store` that none of `tables` (the tables kept beside them: the one in place, and any written
 * beside it and not yet put in place) names, where a table written since the last sweep may have left some. Returns how
 * many; none if a table there could not be read.
 */
async function sweep(store: SnapshotStore, tables: SnapshotStore[]): Promise<number> {
  const packs = store.packs;
  if (!packs || !unswept.has(packs.dir)) return 0;
  const live = await namedBy(tables);
  if (!live) return 0;
  unswept.delete(packs.dir);
  collected.add(packs.dir);
  return collect(packs, live);
}

/** Format 3, as it was written. */
async function decode3(body: Uint8Array, short: () => Error): Promise<Snapshot> {
  let all: Uint8Array;
  try { all = await gunzip(body); } catch { throw short(); }
  const view = new DataView(all.buffer, all.byteOffset, all.byteLength);
  let at = 0;
  const piece = (): Uint8Array => {
    if (at + 4 > all.length) throw short();
    const n = view.getUint32(at, true);
    if (at + 4 + n > all.length) throw short();
    // (A copy: a program's bytes among them are handed to the kernel, which may keep them.)
    const b = all.slice(at + 4, at + 4 + n);
    at += 4 + n;
    return b;
  };
  const text = new TextDecoder();
  const main = text.decode(piece()), mem = text.decode(piece());
  const blobs: Uint8Array[] = [];
  while (at < all.length) blobs.push(piece());
  const blob = (v: { $b: number }) => { const b = blobs[v.$b]; if (!b) throw short(); return b; };
  const memories = JSON.parse(mem, (_k, v: unknown) => (v && typeof v === "object" && "$b" in v ? blob(v as { $b: number }) : v)) as KeptMemory[];
  const snap = JSON.parse(main, (_k, v: unknown) => {
    if (!(v && typeof v === "object")) return v;
    if ("$b" in v) return blob(v as { $b: number });
    if ("$m" in v) { const m = memories[(v as { $m: number }).$m]; if (!m) throw short(); return m; }
    return v;
  }) as Snapshot;
  if (snap.format !== 3) throw short();
  return snap;
}

/** A process's memory as format 2 kept it: the numbers of its pages not all zero, and their bytes. */
interface Memory2 { size: number; pages: number[]; bytes: Uint8Array }

/** Format 2, as it was written (its memories as `Memory2`). */
function decode2(bytes: Uint8Array, short: () => Error): Snapshot {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const len = view.getUint32(0, true);
  if (4 + len > bytes.length) throw short();
  const text = new TextDecoder().decode(bytes.subarray(4, 4 + len));
  const blobs: Uint8Array[] = [];
  for (let at = 4 + len; at < bytes.length;) {
    if (at + 4 > bytes.length) throw short();
    const n = view.getUint32(at, true);
    if (at + 4 + n > bytes.length) throw short();
    blobs.push(bytes.slice(at + 4, at + 4 + n));
    at += 4 + n;
  }
  const snap = JSON.parse(text.slice(EARLIER.length), (_k, v: unknown) => {
    if (!(v && typeof v === "object" && "$b" in v)) return v;
    const blob = blobs[(v as { $b: number }).$b];
    if (!blob) throw short();
    return blob;
  }) as Snapshot;
  if (snap.format !== 2) throw new Error(EARLIER_WHY);
  return snap;
}

/** Format 2 brought to format 3: each memory's pages not all zero STORED, the rest ZERO. */
function from2(snap: Snapshot): Snapshot {
  for (const p of snap.processes) {
    const m = p.image.memory as unknown as Memory2;
    const kinds = new Uint8Array(Math.ceil(m.size / PAGE));
    for (const page of m.pages) kinds[page] = STORED;
    p.image.memory = { size: m.size, kinds, bytes: m.bytes };
  }
  return snap;
}

// ---- A program's own data -------------------------------------------------------------------------------------
// Worked out from its bytes once and kept by its hash while it is in use: a checkpoint every few minutes reads each
// program once, not each time. Only from bytes whose hash is the process's.

const references = new Map<string, Reference>();

function referenceOf(hash: string, bytes: Uint8Array): Reference {
  let r = references.get(hash);
  if (!r) references.set(hash, (r = reference(bytes)));
  return r;
}

/** A frozen process's program's own data: from the bytes it carried, or its file, if that is still what it ran (else null: its pages are stored). */
async function referenceAt(dir: FsDescriptor, raw: Raw): Promise<Reference | null> {
  const have = references.get(raw.hash);
  if (have) return have;
  const bytes = raw.carried ?? await readFile(dir, raw.program).catch(() => null);
  if (!bytes || await sha256(bytes) !== raw.hash) return null;
  return referenceOf(raw.hash, bytes);
}

/** Lets go of the programs' data not used by the last snapshot written or read. */
function forget(used: Set<string>): void {
  for (const hash of references.keys()) if (!used.has(hash)) references.delete(hash);
}

// ---- Files ----------------------------------------------------------------------------------------------------

/** How much one read or write carries: well inside a call ring (1 MiB, header and all), as a filing system may be in a worker. */
const PIECE = 1 << 18;

async function root(fs: FsFileswitch): Promise<FsDescriptor> {
  const r = await fs.rootAsync();
  if (!r.ok) throw new Error(`no root (${r.error})`);
  return r.value;
}

async function readAll(f: FsDescriptor): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for (;;) {
    const r = await f.readAsync(PIECE);
    if (!r.ok) throw new Error(`a read failed (${r.error})`);
    if (r.value.length === 0) break;
    parts.push(r.value);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

function must<T>(r: { ok: true; value: T } | { ok: false; error: string }, what: string): T { if (!r.ok) throw new Error(`${what}: ${r.error}`); return r.value; }

/** The runs of data of an open file with holes. */
async function runsOf(f: FsDescriptor, size: bigint): Promise<[string, Uint8Array][]> {
  const runs: [string, Uint8Array][] = [];
  for (let at = 0n; at < size;) {
    const run = must(await f.dataAtAsync(at), "a file with holes");
    if (!run) break;
    for (at = run.start; at < run.end;) {
      const bytes = must(await f.readAtAsync(at, Number(run.end - at > BigInt(PIECE) ? BigInt(PIECE) : run.end - at)), "a file with holes");
      if (bytes.length === 0) return runs;
      runs.push([String(at), bytes]);
      at += BigInt(bytes.length);
    }
  }
  return runs;
}

/** Puts a file's runs of data into it, the rest of its size being holes. */
async function writeRuns(dir: FsDescriptor, path: string, size: string, runs: [string, Uint8Array][]): Promise<void> {
  const f = must(await dir.openAtAsync(path, FsOpenFlags.write, 0), path);
  try {
    must(await f.setSizeAsync(BigInt(size)), path);
    for (const [at, bytes] of runs) if (must(await f.writeAtAsync(BigInt(at), bytes), path) < bytes.length) throw new Error(`${path}: there is no room for it`);
  } finally { await f.dropAsync(); }
}

async function readFile(dir: FsDescriptor, path: string): Promise<Uint8Array> {
  const f = await dir.openAtAsync(path.replace(/^\/+/, ""), FsOpenFlags.read, 0);
  if (!f.ok) throw new Error(`${path}: ${f.error}`);
  try { return await readAll(f.value); } finally { await f.value.dropAsync(); }
}

/** Writes a file whole, making the directories above it, and waits until it is stored (with Dropbox, uploaded).
 *  A file that could not be written whole is deleted, so that no part of one is left to be taken for a snapshot. */
async function writeFile(dir: FsDescriptor, path: string, bytes: Uint8Array): Promise<void> {
  try { await writeWhole(dir, path, bytes); } catch (e) {
    await dir.unlinkAtAsync(path.replace(/^\/+/, "")).catch(() => null);
    throw e;
  }
}

async function writeWhole(dir: FsDescriptor, path: string, bytes: Uint8Array): Promise<void> {
  const rel = path.replace(/^\/+/, "");
  for (let i = rel.indexOf("/"); i > 0; i = rel.indexOf("/", i + 1)) await dir.createDirAtAsync(rel.slice(0, i), 0o755);
  const f = await dir.openAtAsync(rel, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o600);
  if (!f.ok) throw new Error(`${path}: ${f.error}`);
  try {
    for (let at = 0; at < bytes.length;) {
      const w = await f.value.writeAsync(bytes.subarray(at, at + PIECE));
      if (!w.ok) throw new Error(w.error === "nospc" ? `${path}: there is no room for it (${bytes.length} bytes)` : `${path}: ${w.error}`);
      // (A filing system that is full takes what fits; the next write says so, or nothing is taken at all.)
      if (w.value === 0) throw new Error(`${path}: there is no room for it (${bytes.length} bytes)`);
      at += w.value;
    }
    // (A filing system that keeps nothing behind has no sync.)
    const s = await f.value.syncAsync(false).catch(() => null);
    if (s && !s.ok && s.error !== "notsup" && s.error !== "inval") throw new Error(`${path} could not be stored (${s.error})`);
  } finally { await f.value.dropAsync(); }
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}
