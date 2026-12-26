// node:child_process: programs started as children over the kernel's `start-child`, as posix_spawn is:
// the program found along PATH and its "#!" line followed here, the child given the descriptors its
// stdio names under their numbers and, for a POSIX child, the state an exec would have left it (packages/personalities'
// SavedState: directory, umask, descriptors, the controlling terminal). Its end is waited for in the event loop, on the
// descriptor `process.watch` gives (pidfd_open's), then collected with `wait-for`. The synchronous forms wait in the
// kernel on the child's pipes and its end together. fork's IPC channel is a socket pair on descriptor 3 (or wherever
// 'ipc' is), named by NODE_CHANNEL_FD, carrying JSON a line at a time, as Node's does.
import { applicationDirectory, FsOpenFlags, FsReadiness, KernelStartOptions, KernelWaitOptions, type FsDescriptor, type KernelCall, type KernelWaitStatus, type Stub } from "../../../abi/src/process.ts";
import { argType, nodeError, sysError } from "../errors.ts";
import { loop, type Timeout, type Watch } from "../loop.ts";
import { signalName, sys, SIGNALS } from "../sys.ts";
import { Buffer } from "./buffer.ts";
import { EventEmitter } from "./events.ts";
import { adoptFd, descriptorOf } from "./fs.ts";
import { Inbox, Outbox } from "./pipe.ts";
import { adoptSocket, socketDescriptor } from "./net.ts";
import { processObject, type NodeProcess } from "./process.ts";
import { Duplex, Readable, Writable } from "./stream.ts";
import { FdReadStream } from "./tty.ts";
import { promisifyCustom } from "./util.ts";

type Env = Record<string, string | undefined>;
type StdioSlot = "pipe" | "overlapped" | "inherit" | "ignore" | "ipc" | number | null | undefined | { fd?: unknown };
interface SpawnOptions {
  cwd?: string | URL; env?: Env; argv0?: string; stdio?: StdioSlot | StdioSlot[]; detached?: boolean; uid?: number; gid?: number;
  shell?: boolean | string; timeout?: number; killSignal?: string | number; signal?: AbortSignal; windowsHide?: boolean;
  windowsVerbatimArguments?: boolean; serialization?: string; input?: string | ArrayBufferView; maxBuffer?: number; encoding?: string | null;
  execPath?: string; execArgv?: string[]; silent?: boolean;
}
type Cb = (err?: Error | null) => void;

const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";
const MAX_BUFFER = 1024 * 1024;
const O_RDONLY = 0, O_WRONLY = 1, O_RDWR = 2;

// ---- the program ----

/** The interpreter and its one optional argument from a script's "#!" line (as the POSIX personality reads it), or null. */
function shebang(head: Uint8Array): string[] | null {
  if (head[0] !== 0x23 || head[1] !== 0x21) return null;
  const end = head.indexOf(10);
  const line = new TextDecoder().decode(head.subarray(2, end < 0 ? head.length : end)).trim();
  if (!line) return null;
  const space = line.search(/\s/);
  return space < 0 ? [line] : [line.slice(0, space), line.slice(space).trim()];
}

interface Program { exe: FsDescriptor; path: string; args: string[]; app: string | null }

/** The program `file` names (along `path` when it has no "/"), opened, with the arguments it is to be given; or an errno name. */
function findProgram(file: string, args: string[], path: string, cwd: string): Program | string {
  const s = sys();
  if (file === "") return "ENOENT";
  const candidates = file.includes("/") ? [file] : path.split(":").map((d) => `${d || "."}/${file}`);
  let refused = false;
  for (const candidate of candidates) {
    const abs = s.abs(candidate.startsWith("/") ? candidate : `${cwd}/${candidate}`);
    const r = open(abs, args);
    if (typeof r !== "string") return r;
    if (r === "EACCES") refused = true;
    else if (r !== "ENOENT" && r !== "ENOTDIR") return r;
  }
  return refused ? "EACCES" : "ENOENT";
}
const ERRNO_OF: Record<string, string> = { noent: "ENOENT", notdir: "ENOTDIR", access: "EACCES", perm: "EACCES", loop: "ELOOP", link: "ELOOP" };
function open(path: string, args: string[]): Program | string {
  const s = sys();
  let app: string | null = null;
  for (let hops = 0; ; hops++) {
    const rel = s.walk(path);
    const st = s.root.statAt(rel);
    if (!st.ok) return ERRNO_OF[st.error] ?? "ENOENT";
    if (st.value.kind !== "regular" || !(st.value.mode & 0o111)) return "EACCES";
    const opened = s.root.openAt(rel, FsOpenFlags.read, 0);
    if (!opened.ok) return ERRNO_OF[opened.error] ?? "EACCES";
    const head = opened.value.read(256);
    const interpreter = head.ok ? shebang(head.value) : null;
    // An application's own program is given its directory as APP, as the POSIX personality gives it.
    if (hops === 0 && (interpreter || applicationDirectory(path))) {
      try { const real = s.root.realPathAt(rel); app = real.ok ? applicationDirectory(real.value.startsWith("/") ? real.value : `/${real.value}`) : null; } catch { app = null; }
    }
    if (!interpreter) { opened.value.seek(0n, "set"); return { exe: opened.value, path, args, app }; }
    opened.value.drop();
    if (hops >= 4) return "ENOEXEC";
    args = [...interpreter, path, ...args.slice(1)];
    path = interpreter[0]!;
  }
}

const handleOf = (d: FsDescriptor) => (d as unknown as { handle: number }).handle;

/**
 * Starts `program` as a child holding `fds` (descriptor number to descriptor and how it is open), with the state a
 * POSIX program reads after posix_spawn (and the Node personality reads its descriptors 3 and up from). The pid, or an errno name.
 */
function startChild(program: Program, env: [string, string][], cwd: string, fds: Map<number, { desc: FsDescriptor; flags: number }>, detached: boolean): number | string {
  const s = sys();
  const files: { handle: number; flags: number; kind: null; path: null }[] = [];
  const fdList: [number, number, boolean][] = [];
  let ctty: number | undefined;
  for (const [fd, { desc, flags }] of [...fds].sort((a, b) => a[0] - b[0])) {
    const h = handleOf(desc);
    let at = files.findIndex((f) => f.handle === h);
    if (at < 0) { at = files.length; files.push({ handle: h, flags, kind: null, path: null }); }
    fdList.push([fd, at, false]);
    if (!detached && fd <= 2 && ctty === undefined) { try { if (desc.getTerminal().ok) ctty = at; } catch { /* not a terminal */ } }
  }
  const state = { cwd, umask: s.umask, fds: fdList, close: [], actions: [], blocked: 0, exe: program.path, ...(ctty !== undefined ? { ctty } : {}), files };
  const root = handleOf(s.root);
  const stdio = [0, 1, 2].map((fd) => { const e = fds.get(fd); return e ? handleOf(e.desc) : root; });
  const environment = env.filter(([k]) => k !== "PWD" && (program.app === null || k !== "APP")).concat([["PWD", cwd]], program.app === null ? [] : [["APP", program.app]]);
  const r = s.kernel.startChild(program.exe, program.args, environment, stdio, [["/", root]], files.map((f) => f.handle), new TextEncoder().encode(JSON.stringify(state)), detached ? KernelStartOptions.newSession : 0);
  program.exe.drop();
  if (!r.ok) return r.error === "invalid" || r.error === "unsupported" ? "ENOEXEC" : r.error === "failed" ? "EAGAIN" : "EIO";
  return r.value;
}

// ---- options ----

function toEnv(env: Env | undefined): [string, string][] {
  const from = env ?? (processObject().env as Env);
  const out: [string, string][] = [];
  for (const k of Object.keys(from)) { const v = from[k]; if (v !== undefined) out.push([k, String(v)]); }
  return out;
}
function cwdOf(cwd: unknown): string {
  if (cwd === undefined || cwd === null) return sys().cwd;
  if (cwd instanceof URL) { if (cwd.protocol !== "file:") throw nodeError("ERR_INVALID_URL_SCHEME", "The URL must be of scheme file", TypeError); return sys().abs(decodeURIComponent(cwd.pathname)); }
  if (typeof cwd !== "string") throw argType("options.cwd", "of type string or an instance of URL", cwd);
  return sys().abs(cwd);
}
function signalOf(sig: unknown, name = "signal"): number {
  if (sig === undefined || sig === null) return SIGNALS.SIGTERM!;
  if (typeof sig === "number") { if (sig >= 0 && sig <= 64) return sig; throw nodeError("ERR_UNKNOWN_SIGNAL", `Unknown signal: ${sig}`, TypeError); }
  const n = SIGNALS[String(sig)];
  if (n === undefined) throw nodeError("ERR_UNKNOWN_SIGNAL", `Unknown signal: ${String(sig)}`, TypeError);
  void name;
  return n;
}
function stdioOf(stdio: SpawnOptions["stdio"]): StdioSlot[] {
  const list = stdio === undefined || stdio === null ? ["pipe", "pipe", "pipe"] : typeof stdio === "string" ? [stdio, stdio, stdio] : Array.isArray(stdio) ? [...stdio] : null;
  if (!list) throw nodeError("ERR_INVALID_ARG_VALUE", `The argument 'stdio' is invalid. Received ${String(stdio)}`, TypeError);
  while (list.length < 3) list.push("pipe");
  return list as StdioSlot[];
}

interface Normal { file: string; args: string[]; options: SpawnOptions; argv: string[] }
/** spawn's arguments as Node normalises them: (file, args?, options?), a shell making `sh -c "file args"`. */
function normalise(file: unknown, args: unknown, options: unknown): Normal {
  if (typeof file !== "string" || file === "") throw file === "" ? nodeError("ERR_INVALID_ARG_VALUE", "The argument 'file' cannot be empty. Received ''", TypeError) : argType("file", "of type string", file);
  if (args === undefined || args === null) args = [];
  else if (!Array.isArray(args)) { options = args; args = []; }
  const list = (args as unknown[]).map((a, i) => { if (typeof a !== "string") throw argType(`args[${i}]`, "of type string", a); if (a.includes("\0")) throw nodeError("ERR_INVALID_ARG_VALUE", `The argument 'args[${i}]' must be a string without null bytes`, TypeError); return a; });
  const o = { ...((options ?? {}) as SpawnOptions) };
  if (typeof o !== "object") throw argType("options", "of type object", options);
  if (o.shell) {
    const command = [file, ...list].join(" ");
    const shell = typeof o.shell === "string" ? o.shell : "/bin/sh";
    return { file: shell, args: ["-c", command], options: o, argv: [o.argv0 ?? shell, "-c", command] };
  }
  return { file, args: list, options: o, argv: [o.argv0 ?? file, ...list] };
}

function spawnError(code: string, file: string, args: string[], path?: string, verb = "spawn"): Error {
  const e = sysError(code, `${verb} ${file}`) as unknown as Error & Record<string, unknown>;
  e.message = `${verb} ${file} ${code}`;
  e.path = path ?? file;
  e.spawnargs = args;
  return e;
}

/** The descriptor a stdio slot of the parent's names ('inherit' at `i`, a number, a stream with an fd). */
function parentDesc(slot: StdioSlot, i: number): FsDescriptor {
  const fd = slot === "inherit" ? i : typeof slot === "number" ? slot : typeof (slot as { fd?: unknown })?.fd === "number" ? (slot as { fd: number }).fd : undefined;
  if (fd === undefined) throw nodeError("ERR_INVALID_ARG_VALUE", `The argument 'stdio' is invalid. Received ${String(slot)}`, TypeError);
  const d = descriptorOf(fd);
  if (!d) throw sysError("EBADF", "spawn");
  return d;
}
const devNull: { r?: FsDescriptor; w?: FsDescriptor } = {};
function nullDesc(write: boolean): FsDescriptor {
  const key = write ? "w" : "r";
  if (!devNull[key]) {
    const r = sys().root.openAt("dev/null", write ? FsOpenFlags.write : FsOpenFlags.read, 0);
    if (r.ok) devNull[key] = r.value;
    else {
      // No /dev: an empty pipe for input; for output a pipe nobody reads would stop the child, so it goes to standard error's place.
      const [rd, wr] = sys().kernel.pipe();
      if (write) { rd.drop(); return wr; }
      wr.drop(); return rd;
    }
  }
  return devNull[key]!;
}

// ---- the streams of a child ----

/** A child's end of a pipe, read: the pipe is closed when the stream is. */
class PipeReadable extends FdReadStream {
  constructor(desc: FsDescriptor) { super(-1, desc); }
  _destroy(err: Error | null, cb: Cb): void { super._destroy(err, (e) => { try { this.desc?.drop(); } catch { /* gone */ } cb(e); }); }
}

/** A child's standard input: writes wait in the loop for room, as Node's do; end() closes the pipe. */
class PipeWritable extends Writable {
  readonly desc: FsDescriptor;
  readonly fd = -1;
  #out: Outbox;
  #dropped = false;
  constructor(desc: FsDescriptor) {
    super({ decodeStrings: false });
    this.desc = desc;
    this.#out = new Outbox(desc, (e) => this.destroy(e));
  }
  _write(chunk: unknown, enc: string, cb: Cb): void {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, enc) : (chunk as Uint8Array);
    this.#out.write(bytes, cb);
  }
  _final(cb: Cb): void { this.#drop(); cb(); }
  _destroy(err: Error | null, cb: Cb): void { this.#out.clear(); this.#drop(); cb(err); }
  /** As a pipe's handle in Node: writes still waiting for room keep the process alive only while ref'ed. */
  ref(): this { this.#out.setRef(true); return this; }
  unref(): this { this.#out.setRef(false); return this; }
  #drop(): void { if (!this.#dropped) { this.#dropped = true; try { this.desc.drop(); } catch { /* gone */ } } }
}

/** One end of a socket pair as a duplex stream (extra 'pipe' slots, 3 and up). */
class SocketDuplex extends Duplex {
  readonly desc: FsDescriptor;
  #in: Inbox;
  #out: Outbox;
  constructor(desc: FsDescriptor) {
    super({ decodeStrings: false });
    this.desc = desc;
    this.#in = new Inbox(desc, (b) => { if (!this.push(Buffer.from(b.buffer, b.byteOffset, b.byteLength))) this.#in.stop(); }, (e) => { if (e) this.destroy(e); else this.push(null); });
    this.#out = new Outbox(desc, (e) => this.destroy(e));
  }
  _read(): void { this.#in.start(); }
  _write(chunk: unknown, enc: string, cb: Cb): void { this.#out.write(typeof chunk === "string" ? Buffer.from(chunk, enc) : (chunk as Uint8Array), cb); }
  _final(cb: Cb): void { try { this.desc.shutDown(false, true); } catch { /* not a socket */ } cb(); }
  _destroy(err: Error | null, cb: Cb): void { this.#in.stop(); this.#out.clear(); try { this.desc.drop(); } catch { /* gone */ } cb(err); }
}

// ---- the IPC channel (both ends) ----

/** JSON messages, a line each, over a socket pair: the parent's end on a ChildProcess, the child's on `process`. */
class Channel {
  readonly desc: FsDescriptor;
  readonly fd: number;
  #in: Inbox;
  #out: Outbox;
  #text = "";
  #decoder = new TextDecoder();
  #open = true;
  #handles: FsDescriptor[] | null = null;
  readonly owner: EventEmitter & { connected: boolean };
  readonly onClose: () => void;
  constructor(desc: FsDescriptor, fd: number, owner: EventEmitter & { connected: boolean }, onClose: () => void) {
    this.owner = owner;
    this.onClose = onClose;
    this.desc = desc;
    this.fd = fd;
    this.#in = new Inbox(desc, (b, h) => this.#data(b, h), () => this.close(), true);
    this.#out = new Outbox(desc, () => this.close());
    this.#in.start();
  }
  get open(): boolean { return this.#open; }
  #data(b: Uint8Array, handles?: FsDescriptor[]): void {
    // (Handles come with the first byte of the message they were sent with, and a read stops short of them: they
    // belong to the next line to begin.)
    if (handles) { if (this.#text.length) for (const h of handles) h.drop(); else this.#handles = handles; }
    this.#text += this.#decoder.decode(b, { stream: true });
    for (let nl = this.#text.indexOf("\n"); nl >= 0; nl = this.#text.indexOf("\n")) {
      const line = this.#text.slice(0, nl);
      this.#text = this.#text.slice(nl + 1);
      const handle = this.#handles?.[0];
      this.#handles = null;
      if (!line) { handle?.drop(); continue; }
      let message: unknown;
      try { message = JSON.parse(line); } catch { handle?.drop(); continue; }
      const cmd = (message as { cmd?: unknown } | null)?.cmd;
      if (cmd === "NODE_HANDLE") {
        const m = message as { type?: string; msg?: unknown; peer?: number[] };
        this.owner.emit("message", m.msg, handle ? handleObject(m.type ?? "", handle, m.peer) : undefined);
      } else if (typeof cmd === "string" && cmd.startsWith("NODE_")) this.owner.emit("internalMessage", message, handle);
      else { handle?.drop(); this.owner.emit("message", message, undefined); }
    }
  }
  /** Sends `message`, and a descriptor with it when `handle` is given (it travels with the message's first byte). */
  send(message: unknown, cb?: Cb, handle?: FsDescriptor): boolean {
    if (!this.#open) {
      const e = nodeError("ERR_IPC_CHANNEL_CLOSED", "Channel closed");
      if (cb) loop.nextTick(() => cb(e), []); else loop.nextTick(() => this.owner.emit("error", e), []);
      return false;
    }
    if (message === undefined) throw nodeError("ERR_MISSING_ARGS", 'The "message" argument must be specified', TypeError);
    const bytes = new TextEncoder().encode(`${JSON.stringify(message)}\n`);
    if (!handle) { this.#out.write(bytes, cb); return true; }
    this.#out.flushSync();
    const r = sys().again(() => this.desc.sendWith(bytes, [handle], new Uint8Array(0)));
    if (!r.ok) { const e = sysError(r.error, "sendmsg"); if (cb) loop.nextTick(() => cb(e), []); else loop.nextTick(() => this.owner.emit("error", e), []); return false; }
    if (r.value < bytes.length) this.#out.write(bytes.subarray(r.value), cb);
    else if (cb) loop.nextTick(() => cb(null), []);
    return true;
  }
  setRef(on: boolean): void { this.#in.setRef(on); this.#out.setRef(on); }
  close(): void {
    if (!this.#open) return;
    this.#open = false;
    this.owner.connected = false;
    this.#in.stop();
    this.#out.flushSync();
    try { this.desc.drop(); } catch { /* gone */ }
    loop.nextTick(() => { this.owner.emit("disconnect"); this.onClose(); }, []);
  }
}

/** A received descriptor as the object it was sent as: a net.Socket over a connection's end. */
function handleObject(type: string, handle: FsDescriptor, peer?: number[]): unknown {
  if (type !== "net.Socket") { handle.drop(); return undefined; }
  return adoptSocket(handle, peer ? Uint8Array.from(peer) : undefined);
}
/**
 * `send(message, handle)`: a net.Socket over one of the kernel's socket pairs (a connection to a server here, on
 * loopback or a Unix socket) goes with its descriptor, and the sender's copy is closed unless `keepOpen`. A connection
 * through the Net module, or a server, cannot be handed over: that says so.
 */
function sendHandle(ch: Channel, message: unknown, handle: unknown, options: unknown, cb?: Cb): boolean {
  if (handle === undefined || handle === null || typeof handle === "function") return ch.send(message, cb);
  const desc = socketDescriptor(handle);
  if (!desc) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "Only a net.Socket connected to a server in OSSys (on loopback or a Unix socket) can be sent to another process in OSSys's Node");
  const peer = (handle as { _peerName?: Uint8Array })._peerName;
  const ok = ch.send({ cmd: "NODE_HANDLE", type: "net.Socket", msg: message, ...(peer ? { peer: [...peer] } : {}) }, cb, desc);
  if (ok && !(options as { keepOpen?: boolean } | undefined)?.keepOpen) (handle as { destroy(): void }).destroy();
  return ok;
}

// ---- ChildProcess ----

export class ChildProcess extends EventEmitter {
  pid: number | undefined = undefined;
  stdin: Writable | null = null;
  stdout: FdReadStream | null = null;
  stderr: FdReadStream | null = null;
  stdio: unknown[] = [];
  killed = false;
  connected = false;
  exitCode: number | null = null;
  signalCode: string | null = null;
  spawnfile = "";
  spawnargs: string[] = [];
  channel: { fd: number; ref(): void; unref(): void } | undefined = undefined;
  #watch: Watch | null = null;
  #ipc: Channel | null = null;
  #closesNeeded = 1;
  #closesGot = 0;
  #timer: Timeout | null = null;
  #exited = false;

  /** (For the module's functions.) Starts the child as `n` says, or reports why it could not be, as Node does, on the next tick. */
  _spawn(n: Normal): void {
    const s = sys();
    const o = n.options;
    this.spawnfile = n.file;
    this.spawnargs = n.argv;
    const env = toEnv(o.env);
    const slots = stdioOf(o.stdio);
    const ipcAt = slots.indexOf("ipc");
    if (slots.lastIndexOf("ipc") !== ipcAt) throw nodeError("ERR_IPC_ONE_PIPE", "Child process can have only one IPC pipe");
    if (ipcAt >= 0) env.push(["NODE_CHANNEL_FD", String(ipcAt)], ["NODE_CHANNEL_SERIALIZATION_MODE", "json"]);
    if ((o.uid !== undefined && o.uid !== s.uid) || (o.gid !== undefined && o.gid !== s.gid)) throw sysError("EPERM", "spawn");
    const cwd = cwdOf(o.cwd);
    const fail = (code: string, path?: string) => {
      const err = spawnError(code, n.file, n.argv, path);
      loop.nextTick(() => { this.emit("error", err); this.#exit((err as Error & { errno: number }).errno, null); }, []);
    };
    const st = s.root.statAt(s.walk(cwd));
    if (!st.ok || st.value.kind !== "directory") { fail("ENOENT", cwd); this.#makeDeadStreams(slots); return; }
    const pathVar = env.find(([k]) => k === "PATH")?.[1] ?? (processObject().env.PATH as string | undefined) ?? DEFAULT_PATH;
    const program = findProgram(n.file, n.argv, pathVar, cwd);
    if (typeof program === "string") { fail(program); this.#makeDeadStreams(slots); return; }

    // The descriptors the child gets, and what the parent keeps of each pipe.
    const fds = new Map<number, { desc: FsDescriptor; flags: number }>();
    const mine: (() => void)[] = [];
    const childEnds: FsDescriptor[] = [];
    try {
    slots.forEach((slot, i) => {
      if (slot === "pipe" || slot === "overlapped" || ((slot === null || slot === undefined) && i < 3)) {
        if (i < 3) {
          const [r, w] = s.kernel.pipe();
          const [child, parent] = i === 0 ? [r, w] : [w, r];
          fds.set(i, { desc: child, flags: i === 0 ? O_RDONLY : O_WRONLY });
          childEnds.push(child);
          mine.push(() => {
            const stream = i === 0 ? new PipeWritable(parent) : new PipeReadable(parent);
            this.stdio[i] = stream;
            if (i === 0) this.stdin = stream as Writable;
            else { if (i === 1) this.stdout = stream as FdReadStream; else this.stderr = stream as FdReadStream; this.#closesNeeded++; (stream as FdReadStream).on("close", () => this.#closed()); }
          });
        } else {
          const [a, b] = s.kernel.socketPair(false);
          fds.set(i, { desc: b, flags: O_RDWR });
          childEnds.push(b);
          mine.push(() => { const d = new SocketDuplex(a); this.stdio[i] = d; this.#closesNeeded++; d.on("close", () => this.#closed()); });
        }
      } else if (slot === "ipc") {
        const [a, b] = s.kernel.socketPair(false);
        fds.set(i, { desc: b, flags: O_RDWR });
        childEnds.push(b);
        mine.push(() => {
          this.stdio[i] = null;
          this.#closesNeeded++;
          this.connected = true;
          this.#ipc = new Channel(a, i, this as unknown as EventEmitter & { connected: boolean }, () => this.#closed());
          const ipc = this.#ipc;
          this.channel = { fd: i, ref: () => ipc.setRef(true), unref: () => ipc.setRef(false) };
        });
      } else if (slot === "ignore" || slot === null || slot === undefined) {
        fds.set(i, { desc: nullDesc(i !== 0), flags: i === 0 ? O_RDONLY : O_WRONLY });
        mine.push(() => { this.stdio[i] = null; });
      } else {
        fds.set(i, { desc: parentDesc(slot, i), flags: i === 0 ? O_RDONLY : i < 3 ? O_WRONLY : O_RDWR });
        mine.push(() => { this.stdio[i] = null; });
      }
    });
    } catch (e) {
      // (A slot that cannot be given: nothing is started, and nothing made for it is kept.)
      program.exe.drop();
      for (const d of childEnds) { try { d.drop(); } catch { /* gone */ } }
      throw e;
    }
    const pid = startChild(program, env, cwd, fds, !!o.detached);
    // What the child holds of each pipe is its own: the parent's copies go, so that the parent sees the end of them.
    for (const d of childEnds) { try { d.drop(); } catch { /* gone */ } }
    if (typeof pid === "string") { fail(pid); this.#makeDeadStreams(slots); return; }
    this.pid = pid;
    for (const make of mine) make();
    // Its end, waited for in the loop.
    const w = s.kernel.watch(pid);
    if (w.ok) {
      this.#watch = { desc: w.value, want: FsReadiness.readable, refed: true, ready: () => this.#reap() };
      loop.watch(this.#watch);
    }
    if (o.timeout !== undefined && o.timeout !== null) {
      if (typeof o.timeout !== "number" || o.timeout < 0) throw argType("options.timeout", "a non-negative number", o.timeout);
      if (o.timeout > 0) { const sig = o.killSignal; this.#timer = loop.timer(() => { this.kill(sig as string); }, o.timeout, [], false); }
    }
    if (o.signal) {
      const signal = o.signal;
      const abort = () => { if (this.kill(o.killSignal as string)) this.emit("error", Object.assign(new Error("The operation was aborted", { cause: signal.reason }), { name: "AbortError", code: "ABORT_ERR" })); };
      if (signal.aborted) loop.nextTick(abort, []);
      else { signal.addEventListener("abort", abort, { once: true }); this.once("exit", () => signal.removeEventListener("abort", abort)); }
    }
    loop.nextTick(() => this.emit("spawn"), []);
  }

  /** A child that never started has streams that end at once, as Node gives it. */
  #makeDeadStreams(slots: StdioSlot[]): void {
    slots.forEach((slot, i) => { this.stdio[i] = null; void slot; });
  }

  #reap(): void {
    const s = sys();
    if (this.pid === undefined || this.#exited) return;
    const r = s.kernel.waitFor(this.pid, KernelWaitOptions.exited | KernelWaitOptions.nohang);
    if (r.ok && r.value.pid === 0) return;
    const status: KernelWaitStatus | null = r.ok ? r.value : null;
    if (this.#watch) { loop.unwatch(this.#watch); try { this.#watch.desc.drop(); } catch { /* gone */ } this.#watch = null; }
    if (!status) { this.#exit(null, null); return; }
    if (status.state === "killed") this.#exit(null, signalName(status.signal) ?? `SIG${status.signal}`);
    else this.#exit(status.code, null);
  }

  #exit(code: number | null, signal: string | null): void {
    if (this.#exited) return;
    this.#exited = true;
    if (this.#timer) { loop.clearTimer(this.#timer); this.#timer = null; }
    this.exitCode = code;
    this.signalCode = signal;
    if (this.stdin) this.stdin.destroy();
    this.emit("exit", code, signal);
    // (As Node's flushStdio: output nobody reads is read to its end, so that 'close' comes.)
    for (const st of this.stdio) if (st instanceof Readable && st.readableFlowing === null && !st.destroyed) st.resume();
    this.#closed();
  }

  #closed(): void {
    if (++this.#closesGot >= this.#closesNeeded) loop.nextTick(() => this.emit("close", this.exitCode, this.signalCode), []);
  }

  kill(sig?: string | number): boolean {
    const n = signalOf(sig);
    if (this.pid === undefined || this.#exited) return false;
    const r = sys().kernel.kill(this.pid, n);
    if (!r.ok) return false;
    this.killed = true;
    return true;
  }
  send(message: unknown, handle?: unknown, options?: unknown, cb?: Cb): boolean {
    if (typeof handle === "function") cb = handle as Cb;
    else if (typeof options === "function") cb = options as Cb;
    if (!this.#ipc) throw nodeError("ERR_IPC_CHANNEL_CLOSED", "Channel closed");
    return sendHandle(this.#ipc, message, handle, options, cb);
  }
  /** (node:cluster.) An internal message, with a descriptor if `handle` is given. */
  _sendInternal(message: unknown, handle?: FsDescriptor): boolean { return this.#ipc ? this.#ipc.send(message, undefined, handle) : false; }
  disconnect(): void {
    if (!this.#ipc?.open) { this.emit("error", nodeError("ERR_IPC_DISCONNECTED", "IPC channel is already disconnected")); return; }
    this.#ipc.close();
  }
  ref(): this { if (this.#watch) loop.setRef(this.#watch, true); this.#ipc?.setRef(true); return this; }
  unref(): this { if (this.#watch) loop.setRef(this.#watch, false); this.#ipc?.setRef(false); return this; }
  [Symbol.dispose](): void { if (!this.killed) this.kill(); }
}

// ---- the asynchronous functions ----

export function spawn(file: unknown, args?: unknown, options?: unknown): ChildProcess {
  const n = normalise(file, args, options);
  const child = new ChildProcess();
  child._spawn(n);
  return child;
}

function fork(modulePath: unknown, args?: unknown, options?: unknown): ChildProcess {
  if (typeof modulePath !== "string" && !(modulePath instanceof URL)) throw argType("modulePath", "of type string or an instance of URL", modulePath);
  const path = modulePath instanceof URL ? decodeURIComponent(modulePath.pathname) : modulePath;
  if (args !== undefined && args !== null && !Array.isArray(args)) { options = args; args = []; }
  const o = { ...((options ?? {}) as SpawnOptions) };
  const p = processObject();
  const execArgv = o.execArgv ?? (p.execArgv as string[]);
  let stdio = o.stdio;
  if (typeof stdio === "string") stdio = [stdio, stdio, stdio, "ipc"];
  else if (Array.isArray(stdio)) { if (!stdio.includes("ipc")) throw nodeError("ERR_CHILD_PROCESS_IPC_REQUIRED", "Forked processes must have an IPC channel, missing value 'ipc' in options.stdio"); }
  else stdio = o.silent ? ["pipe", "pipe", "pipe", "ipc"] : [0, 1, 2, "ipc"];
  return spawn(o.execPath ?? "/usr/bin/node", [...execArgv, path, ...((args as string[] | undefined) ?? [])], { ...o, stdio, shell: false });
}

interface ExecError extends Error { code?: number | string | null; killed?: boolean; signal?: string | null; cmd?: string; stdout?: unknown; stderr?: unknown }
type ExecCb = (err: ExecError | null, stdout: string | Buffer, stderr: string | Buffer) => void;

function execFile(file: unknown, args?: unknown, options?: unknown, cb?: unknown): ChildProcess {
  if (typeof args === "function") { cb = args; args = []; options = {}; }
  else if (typeof options === "function") { cb = options; if (!Array.isArray(args)) { options = args; args = []; } else options = {}; }
  if (args !== undefined && args !== null && !Array.isArray(args)) { options = args; args = []; }
  const o = { encoding: "utf8", maxBuffer: MAX_BUFFER, killSignal: "SIGTERM", timeout: 0, ...((options ?? {}) as SpawnOptions) };
  const list = (args as string[] | undefined) ?? [];
  const child = spawn(file, list, { ...o, stdio: ["pipe", "pipe", "pipe"] });
  const cmd = [file as string, ...list].join(" ");
  return collect(child, o, cmd, cb as ExecCb | undefined);
}

function exec(command: unknown, options?: unknown, cb?: unknown): ChildProcess {
  if (typeof command !== "string") throw argType("command", "of type string", command);
  if (typeof options === "function") { cb = options; options = {}; }
  const o = { encoding: "utf8", maxBuffer: MAX_BUFFER, killSignal: "SIGTERM", timeout: 0, ...((options ?? {}) as SpawnOptions) };
  const child = spawn(command, [], { ...o, shell: o.shell || true, stdio: ["pipe", "pipe", "pipe"] });
  return collect(child, o, command, cb as ExecCb | undefined);
}

/** exec's and execFile's buffering of the child's output, then the callback with an error for a failure. */
function collect(child: ChildProcess, o: SpawnOptions, cmd: string, cb: ExecCb | undefined): ChildProcess {
  const enc = o.encoding && o.encoding !== "buffer" ? o.encoding : null;
  const max = o.maxBuffer ?? MAX_BUFFER;
  const out: Uint8Array[] = [], err: Uint8Array[] = [];
  let outLen = 0, errLen = 0;
  let failure: ExecError | null = null;
  let done = false;
  const text = (parts: Uint8Array[]) => { const b = Buffer.concat(parts); return enc ? b.toString(enc as BufferEncoding) : b; };
  const finish = (code: number | null, signal: string | null) => {
    if (done) return;
    done = true;
    const stdout = text(out), stderr = text(err);
    if (!failure && (code !== 0 || signal !== null)) {
      failure = new Error(`Command failed: ${cmd}\n${String(stderr)}`) as ExecError;
      Object.assign(failure, { code: code ?? null, killed: child.killed, signal, cmd });
    } else if (failure) Object.assign(failure, { cmd, killed: child.killed, signal });
    if (failure) Object.assign(failure, { stdout, stderr });
    if (cb) cb(failure, stdout, stderr);
  };
  const take = (parts: Uint8Array[], which: "stdout" | "stderr") => (chunk: Uint8Array) => {
    const len = which === "stdout" ? (outLen += chunk.length) : (errLen += chunk.length);
    if (len > max) {
      const keep = chunk.subarray(0, chunk.length - (len - max));
      parts.push(keep);
      failure = nodeError("ERR_CHILD_PROCESS_STDIO_MAXBUFFER", `${which} maxBuffer length exceeded`, RangeError);
      child.kill(o.killSignal as string);
      return;
    }
    parts.push(chunk);
  };
  child.stdout?.on("data", take(out, "stdout"));
  child.stderr?.on("data", take(err, "stderr"));
  child.on("error", (e: Error) => { failure = e as ExecError; if (child.pid === undefined) finish(null, null); });
  child.on("close", (code: number | null, signal: string | null) => finish(code, signal));
  return child;
}
Object.defineProperty(exec, promisifyCustom, { enumerable: false, value: (command: string, options?: SpawnOptions) => promised((cb) => exec(command, options, cb)) });
Object.defineProperty(execFile, promisifyCustom, { enumerable: false, value: (file: string, args?: unknown, options?: unknown) => promised((cb) => execFile(file, args, options, cb)) });
function promised(run: (cb: ExecCb) => ChildProcess): Promise<{ stdout: unknown; stderr: unknown }> & { child: ChildProcess } {
  let child!: ChildProcess;
  const p = new Promise<{ stdout: unknown; stderr: unknown }>((resolve, reject) => {
    child = run((err, stdout, stderr) => (err ? reject(err) : resolve({ stdout, stderr })));
  }) as Promise<{ stdout: unknown; stderr: unknown }> & { child: ChildProcess };
  p.child = child;
  return p;
}

// ---- the synchronous functions ----

export interface SpawnSyncResult {
  pid: number; output: (string | Buffer | null)[] | null; stdout: string | Buffer | null; stderr: string | Buffer | null;
  status: number | null; signal: string | null; error?: Error;
}

/** poll on several descriptors at once, waiting in the kernel for the first to be ready (or `ms`): which, or -1. */
function first(descs: { desc: FsDescriptor; want: number }[], ms: number): number {
  const s = sys();
  const prepared = descs.map(({ desc, want }) => { const stub = desc as unknown as Stub; return stub.client.prepare(stub, "poll", [want, -1]); });
  for (;;) {
    const r = s.core.first(prepared.map((p) => p.call as KernelCall), ms);
    if (!r.ok) { s.takeSignals(); if (r.error === "interrupted") { if (ms >= 0) return -1; continue; } return -1; }
    return r.value ? r.value.index : -1;
  }
}

function spawnSync(file: unknown, args?: unknown, options?: unknown): SpawnSyncResult {
  const n = normalise(file, args, options);
  const o = n.options;
  const s = sys();
  const enc = o.encoding && o.encoding !== "buffer" ? o.encoding : null;
  const slots = stdioOf(o.stdio);
  const max = o.maxBuffer ?? MAX_BUFFER;
  const result: SpawnSyncResult = { pid: 0, output: null, stdout: null, stderr: null, status: null, signal: null };
  const failed = (e: Error) => Object.assign(result, { error: e });
  let cwd: string;
  try { cwd = cwdOf(o.cwd); } catch (e) { return failed(e as Error); }
  const env = toEnv(o.env);
  const st = s.root.statAt(s.walk(cwd));
  if (!st.ok || st.value.kind !== "directory") return failed(spawnError("ENOENT", n.file, n.argv, cwd, "spawnSync"));
  const pathVar = env.find(([k]) => k === "PATH")?.[1] ?? (processObject().env.PATH as string | undefined) ?? DEFAULT_PATH;
  const program = findProgram(n.file, n.argv, pathVar, cwd);
  if (typeof program === "string") return failed(spawnError(program, n.file, n.argv, undefined, "spawnSync"));

  const fds = new Map<number, { desc: FsDescriptor; flags: number }>();
  const childEnds: FsDescriptor[] = [];
  let input: { desc: FsDescriptor; bytes: Uint8Array; at: number } | null = null;
  const outputs = new Map<number, { desc: FsDescriptor; parts: Uint8Array[]; len: number }>();
  const kept = new Map<number, Uint8Array[]>();
  slots.forEach((slot, i) => {
    if (slot === "pipe" || slot === "overlapped" || ((slot === null || slot === undefined) && i < 3)) {
      const [r, w] = s.kernel.pipe();
      const [child, parent] = i === 0 ? [r, w] : [w, r];
      fds.set(i, { desc: child, flags: i === 0 ? O_RDONLY : O_WRONLY });
      childEnds.push(child);
      if (i === 0) {
        const raw = o.input;
        const bytes = raw === undefined ? new Uint8Array(0) : typeof raw === "string" ? Buffer.from(raw, (enc ?? "utf8") as BufferEncoding) : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        input = { desc: parent, bytes, at: 0 };
      } else { const parts: Uint8Array[] = []; kept.set(i, parts); outputs.set(i, { desc: parent, parts, len: 0 }); }
    } else if (slot === "ignore" || slot === null || slot === undefined) fds.set(i, { desc: nullDesc(i !== 0), flags: i === 0 ? O_RDONLY : O_WRONLY });
    else if (slot === "ipc") throw nodeError("ERR_INVALID_ARG_VALUE", "The argument 'stdio' is invalid: spawnSync has no IPC", TypeError);
    else fds.set(i, { desc: parentDesc(slot, i), flags: i === 0 ? O_RDONLY : O_WRONLY });
  });
  const pid = startChild(program, env, cwd, fds, !!o.detached);
  for (const d of childEnds) { try { d.drop(); } catch { /* gone */ } }
  if (typeof pid === "string") {
    if (input) (input as { desc: FsDescriptor }).desc.drop();
    for (const out of outputs.values()) out.desc.drop();
    return failed(spawnError(pid, n.file, n.argv, undefined, "spawnSync"));
  }
  result.pid = pid;
  const watch = s.kernel.watch(pid);
  let ended = !watch.ok;
  const deadline = o.timeout && o.timeout > 0 ? performance.now() + o.timeout : Infinity;
  let timedOut = false, tooMuch = false;
  const killWith = () => { try { s.kernel.kill(pid, signalOf(o.killSignal)); } catch { /* gone */ } };
  const inp = input as { desc: FsDescriptor; bytes: Uint8Array; at: number } | null;
  if (inp && inp.bytes.length === 0) { inp.desc.drop(); input = null; }
  for (;;) {
    const waiting: { desc: FsDescriptor; want: number; what: "in" | "out" | "end"; fd?: number }[] = [];
    if (input) waiting.push({ desc: (input as { desc: FsDescriptor }).desc, want: FsReadiness.writable, what: "in" });
    for (const [fd, out] of outputs) waiting.push({ desc: out.desc, want: FsReadiness.readable, what: "out", fd });
    if (!ended && watch.ok) waiting.push({ desc: watch.value, want: FsReadiness.readable, what: "end" });
    if (waiting.length === 0) break;
    const left = deadline === Infinity || timedOut ? -1 : Math.max(0, Math.ceil(deadline - performance.now()));
    const at = first(waiting, left);
    if (at < 0) {
      if (!timedOut && deadline !== Infinity && performance.now() >= deadline) { timedOut = true; killWith(); }
      continue;
    }
    const w = waiting[at]!;
    if (w.what === "end") { ended = true; continue; }
    if (w.what === "in") {
      const i = input as unknown as { desc: FsDescriptor; bytes: Uint8Array; at: number };
      const room = i.desc.waitWritable(0);
      if (!room.ok) { i.desc.drop(); input = null; continue; }
      const wr = i.desc.write(i.bytes.subarray(i.at, i.at + Math.max(1, Math.min(room.value, 65536))));
      if (!wr.ok) { i.desc.drop(); input = null; continue; }
      i.at += wr.value;
      if (i.at >= i.bytes.length) { i.desc.drop(); input = null; }
      continue;
    }
    const out = outputs.get(w.fd!)!;
    const r = s.again(() => out.desc.read(65536));
    if (!r.ok || r.value.length === 0) { out.desc.drop(); outputs.delete(w.fd!); continue; }
    out.parts.push(r.value);
    out.len += r.value.length;
    if (out.len > max && !tooMuch) { tooMuch = true; killWith(); }
  }
  if (watch.ok) { try { watch.value.drop(); } catch { /* gone */ } }
  const r = s.kernel.waitFor(pid, KernelWaitOptions.exited);
  if (r.ok) {
    if (r.value.state === "killed") result.signal = signalName(r.value.signal) ?? `SIG${r.value.signal}`;
    else result.status = r.value.code;
  }
  const collected: (string | Buffer | null)[] = slots.map((_, i) => {
    const parts = kept.get(i);
    return parts ? (enc ? Buffer.concat(parts).toString(enc as BufferEncoding) : Buffer.concat(parts)) : null;
  });
  result.output = collected;
  result.stdout = collected[1] ?? null;
  result.stderr = collected[2] ?? null;
  if (timedOut) result.error = Object.assign(sysError("ETIMEDOUT", `spawnSync ${n.file}`), { path: n.file, spawnargs: n.argv });
  else if (tooMuch) result.error = Object.assign(sysError("ENOBUFS", `spawnSync ${n.file}`), { path: n.file, spawnargs: n.argv });
  return result;
}


function checkSync(ret: SpawnSyncResult, cmd: string, o: SpawnOptions, inheritStderr: boolean): string | Buffer {
  if (inheritStderr && ret.stderr && ret.stderr.length > 0) (processObject() as NodeProcess).stderr.write(ret.stderr as never);
  const err = ret.error ?? (ret.status !== 0 ? new Error(`Command failed: ${cmd}${ret.stderr && ret.stderr.length ? `\n${String(ret.stderr)}` : ""}`) : null);
  if (err) {
    Object.assign(err, { status: ret.status, signal: ret.signal, output: ret.output, pid: ret.pid, stdout: ret.stdout, stderr: ret.stderr });
    throw err;
  }
  void o;
  return ret.stdout ?? Buffer.alloc(0);
}
function spawnSyncFor(file: string, args: string[], options: SpawnOptions | undefined, shell: boolean): { ret: SpawnSyncResult; inherit: boolean; o: SpawnOptions } {
  const o = { ...(options ?? {}) } as SpawnOptions;
  const inherit = o.stdio === undefined;
  if (inherit) o.stdio = ["pipe", "pipe", "pipe"];
  return { ret: spawnSync(file, args, { ...o, ...(shell ? { shell: o.shell || true } : {}) }), inherit, o };
}
function execSync(command: unknown, options?: SpawnOptions): string | Buffer {
  if (typeof command !== "string") throw argType("command", "of type string", command);
  const { ret, inherit, o } = spawnSyncFor(command, [], options, true);
  return checkSync(ret, command, o, inherit);
}
function execFileSync(file: unknown, args?: unknown, options?: unknown): string | Buffer {
  if (args !== undefined && args !== null && !Array.isArray(args)) { options = args; args = []; }
  const list = (args as string[] | undefined) ?? [];
  const { ret, inherit, o } = spawnSyncFor(file as string, list, options as SpawnOptions, false);
  return checkSync(ret, [file as string, ...list].join(" "), o, inherit);
}

// ---- the child's end of fork's channel ----

/**
 * At the start of every Node program: descriptors 3 and up that exec or posix_spawn left it are made its own, and if
 * its parent forked it (NODE_CHANNEL_FD), `process.send`, 'message', `disconnect` and `connected` work over that one.
 */
export function setupChild(p: NodeProcess): void {
  const s = sys();
  if (s.thread) return;
  for (const [fd, desc] of s.inherited) adoptFd(fd, desc);
  const fdText = p.env.NODE_CHANNEL_FD;
  if (fdText === undefined) return;
  delete p.env.NODE_CHANNEL_FD;
  delete p.env.NODE_CHANNEL_SERIALIZATION_MODE;
  const fd = Number(fdText);
  const desc = s.inherited.get(fd);
  if (!desc) return;
  const owner = p as unknown as EventEmitter & { connected: boolean };
  let listening = 0;
  const channel = new Channel(desc, fd, owner, () => {});
  // (As Node's: the channel keeps the program alive only while something listens for messages or the end.)
  channel.setRef(false);
  p.on("newListener", (ev: string) => { if (ev === "message" || ev === "disconnect") { if (listening++ === 0) channel.setRef(true); } });
  p.on("removeListener", (ev: string) => { if ((ev === "message" || ev === "disconnect") && --listening === 0) channel.setRef(false); });
  Object.assign(p, {
    connected: true,
    channel: { fd, ref: () => channel.setRef(true), unref: () => channel.setRef(false) },
    send: (message: unknown, handle?: unknown, options?: unknown, cb?: Cb) => {
      if (typeof handle === "function") cb = handle as Cb; else if (typeof options === "function") cb = options as Cb;
      return sendHandle(channel, message, handle, options, cb);
    },
    _sendInternal: (message: unknown, handle?: FsDescriptor) => channel.send(message, undefined, handle),
    disconnect: () => {
      if (!channel.open) { p.emit("error", nodeError("ERR_IPC_DISCONNECTED", "IPC channel is already disconnected")); return; }
      channel.close();
    },
  });
}

export function makeChildProcess(): Record<string, unknown> {
  return { ChildProcess, spawn, fork, exec, execFile, spawnSync, execSync, execFileSync, _forkChild: () => {} };
}
