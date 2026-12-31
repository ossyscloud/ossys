// Named Unix-domain sockets: the names being listened on, and each listener's queue
// of connections. A connection is a socket pair made by the kernel (`process.socket-pair`): one
// end waits in the listener's queue for `accept`, the other goes back to whoever connected. A
// name in the file tree is the inode the binder made (MemFS keeps the name, this keeps the
// socket: "fs:<device>:<inode>"); an abstract name is "@" and its bytes. Nothing else here
// knows about paths, so the image, /proc and /dev refuse a bind by themselves.
//
// A confined personality's program has its keys put within that personality's names by the kernel ("<name>\0<key>"),
// so it reaches only its own kind's listeners; but where its reach names a directory for `sockets` (the Personalities
// module passes it as the rule "connect-out=<dir>/"), a connect that finds no one there reaches a listener of an
// unconfined program bound at a path under that directory (the X display's, /tmp/.X11-unix/X0), asked once a personality;
// with "connect-out=<dir>/=<task>", only a listener of a process of that task's name (Xossys: no other X server, and no
// other OSSys program's socket there), or Services' for a service. Its connection carries the peer name "\0ossys-confined:<personality>" in place
// of whatever the connecting socket is bound to, so the listener (Xossys) knows it is a confined program's.
//
// A datagram socket with a name is a Receiver here, bound under its key the same
// way: datagrams are sent to the key (`send-datagram`), each with its sender's address, and wait in
// the receiver's queue (64 KiB, as a pipe holds) to be read one at a time.
import { err, FsReadiness, ok, type Caller, type FsConnection, type FsDescriptor, type FsDescriptorImpl, type FsErrno, type FsMessage, type FsPollState, type FsStat, type KernelProcess, type NetError, type NetLocalImpl, type Result, type SystemPersonalities } from "@ossys/abi";

const SOCK_STREAM = 1;
/**
 * The WireGuard tunnel's service socket (net-tunnel.ts): only modules (the Net module, and Services, which listens for
 * the service) may listen or connect there. A program that could would reach past the routing, or, listening while the
 * service is stopped, be handed the private key. Every name that starts so is guarded: the service Carrier's
 * (`@ossys-tunnel-http`, ADR 0143), which is handed programs' HTTP requests, among them.
 */
const TUNNEL_SOCKET = "@ossys-tunnel";

/** As Linux: `listen(fd, n)` lets n + 1 connections wait. */
const MOST_BACKLOG = 4096;

/** What a listening socket is not: a file, a directory or a terminal. (Reads and writes on it are refused by the personality first; each kind says what a read is.) */
export class NotAFile {
  write() { return err("notsup" as const); }
  seek() { return err("spipe" as const); }
  statFs() { return err("notsup" as const); }
  setSize() { return err("inval" as const); }
  readDir() { return err("notdir" as const); }
  openAt() { return err("notdir" as const); }
  statAt() { return err("notdir" as const); }
  createDirAt() { return err("notdir" as const); }
  unlinkAt() { return err("notdir" as const); }
  removeDirAt() { return err("notdir" as const); }
  renameAt() { return err("notdir" as const); }
  setTimeAt() { return err("notdir" as const); }
  setModeAt() { return err("notdir" as const); }
  getTerminal() { return err("notty" as const); }
  setTerminal() { return err("notty" as const); }
}

/** Waits to be woken through `list` for at most `timeoutMs` (negative: no limit). "intr" if a signal for the caller came first. */
export function waitOn(list: (() => void)[], caller: Caller, timeoutMs = -1): Promise<"woken" | "timeout" | "intr"> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (how: "woken" | "timeout" | "intr") => {
      forget();
      if (timer !== undefined) clearTimeout(timer);
      const i = list.indexOf(woken);
      if (i >= 0) list.splice(i, 1);
      resolve(how);
    };
    const woken = () => done("woken");
    const forget = caller.onInterrupt(() => done("intr"));
    if (timeoutMs >= 0) timer = setTimeout(() => done("timeout"), timeoutMs);
    list.push(woken);
  });
}

interface Waiting { end: FsDescriptor; peerPid: number; peerName: Uint8Array }

/** A listening socket: a descriptor whose `accept` takes connections, readable while one waits. */
class Listener extends NotAFile implements FsDescriptorImpl {
  readonly queue: Waiting[] = [];
  /** Those waiting for a connection (accept, poll). */
  readonly accepters: (() => void)[] = [];
  /** Those waiting for room in the queue (connect). */
  readonly connectors: (() => void)[] = [];
  closed = false;
  readonly key: string;
  readonly name: Uint8Array;
  readonly kind: number;
  readonly backlog: number;
  readonly pid: number;
  readonly #table: Map<string, Listener>;

  constructor(table: Map<string, Listener>, key: string, name: Uint8Array, kind: number, backlog: number, pid: number) {
    super();
    this.#table = table;
    this.key = key;
    this.name = name.slice();
    this.kind = kind;
    this.backlog = Math.max(0, Math.min(backlog, MOST_BACKLOG));
    this.pid = pid;
  }

  get full(): boolean { return this.queue.length > this.backlog; }
  read() { return err("notsup" as const); }
  wake(list: (() => void)[]): void { for (const w of list.splice(0)) w(); }

  async accept(wait: boolean, caller: Caller): Promise<Result<FsConnection, FsErrno>> {
    for (;;) {
      const next = this.queue.shift();
      if (next) {
        this.wake(this.connectors);
        return ok({ end: next.end, peerPid: next.peerPid, peerName: next.peerName });
      }
      if (!wait) return err("again");
      if ((await waitOn(this.accepters, caller)) === "intr") return err("intr");
    }
  }

  #state(): FsPollState { return { ready: this.queue.length > 0 ? FsReadiness.readable : 0, bytes: 0 }; }

  async poll(want: number, timeoutMs: number, caller: Caller): Promise<Result<FsPollState, FsErrno>> {
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    for (;;) {
      const state = this.#state();
      // (Closed while it was waited on: by the Services module, holding it for a service. Nothing will come.)
      if (state.ready & want || timeoutMs === 0 || this.closed) return ok(state);
      const left = deadline - performance.now();
      if (left <= 0) return ok(state);
      const how = await waitOn(this.accepters, caller, deadline === Infinity ? -1 : left);
      if (how === "intr") return err("intr");
    }
  }

  async waitReadable(timeoutMs: number, caller: Caller): Promise<Result<boolean, FsErrno>> {
    const r = await this.poll(FsReadiness.readable, timeoutMs, caller);
    return r.ok ? ok((r.value.ready & FsReadiness.readable) !== 0) : r;
  }

  stat(): Result<FsStat, FsErrno> { return ok({ kind: "socket", size: 0n, mtimeNs: 0n, mode: 0o777, ino: 0n, dev: 0n, nlink: 1 }); }

  /** The listener is closed: its name is free again, and the connections still waiting are refused (their other ends read end of file). */
  drop(): void {
    this.closed = true;
    if (this.#table.get(this.key) === this) this.#table.delete(this.key);
    for (const w of this.queue.splice(0)) void w.end.dropAsync().catch(() => {});
    this.wake(this.connectors);
    this.wake(this.accepters);
  }
}

/** What a datagram socket's queue holds, in bytes (as the kernel's pipes). */
const DATAGRAM_ROOM = 1 << 16;

/** A datagram socket bound to a name: what has been sent to it, each datagram with its sender's address. */
class Receiver extends NotAFile implements FsDescriptorImpl {
  readonly queue: { data: Uint8Array; from: Uint8Array }[] = [];
  bytes = 0;
  closed = false;
  /** Those waiting for a datagram (read, poll), and for room (send). */
  readonly readers: (() => void)[] = [];
  readonly writers: (() => void)[] = [];
  readonly #table: Map<string, Receiver>;
  readonly #key: string;

  constructor(table: Map<string, Receiver>, key: string) {
    super();
    this.#table = table;
    this.#key = key;
  }

  wake(list: (() => void)[]): void { for (const w of list.splice(0)) w(); }

  /** The next datagram, waiting for one if `wait`. */
  async #next(wait: boolean, caller: Caller): Promise<Result<{ data: Uint8Array; from: Uint8Array }, FsErrno>> {
    while (this.queue.length === 0) {
      if (!wait) return err("again");
      if ((await waitOn(this.readers, caller)) === "intr") return err("intr");
    }
    return ok(this.queue[0]!);
  }

  /** Takes the next datagram: up to `len` bytes of it, the rest lost. */
  async #take(len: number, caller: Caller): Promise<Result<FsMessage, FsErrno>> {
    const r = await this.#next(true, caller);
    if (!r.ok) return r;
    this.queue.shift();
    this.bytes -= r.value.data.length;
    this.wake(this.writers);
    return ok({ data: r.value.data.subarray(0, len), handles: [], notes: r.value.from });
  }

  async read(len: number, caller: Caller): Promise<Result<Uint8Array, FsErrno>> {
    const r = await this.#take(len, caller);
    return r.ok ? ok(r.value.data) : r;
  }
  receiveWith(len: number, caller: Caller) { return this.#take(len, caller); }
  async peek(len: number, wait: boolean, caller: Caller): Promise<Result<FsMessage, FsErrno>> {
    const r = await this.#next(wait, caller);
    return r.ok ? ok({ data: r.value.data.slice(0, len), handles: [], notes: r.value.from.slice() }) : r;
  }

  /** (Always writable: what it sends goes to others' queues. `bytes` is the next datagram's size, as FIONREAD says on Linux.) */
  #state(): FsPollState { return { ready: (this.queue.length > 0 ? FsReadiness.readable : 0) | FsReadiness.writable, bytes: this.queue[0]?.data.length ?? 0 }; }

  async poll(want: number, timeoutMs: number, caller: Caller): Promise<Result<FsPollState, FsErrno>> {
    const deadline = timeoutMs < 0 ? Infinity : performance.now() + timeoutMs;
    for (;;) {
      const state = this.#state();
      if (state.ready & want || timeoutMs === 0) return ok(state);
      const left = deadline - performance.now();
      if (left <= 0) return ok(state);
      if ((await waitOn(this.readers, caller, deadline === Infinity ? -1 : left)) === "intr") return err("intr");
    }
  }

  async waitReadable(timeoutMs: number, caller: Caller): Promise<Result<boolean, FsErrno>> {
    const r = await this.poll(FsReadiness.readable, timeoutMs, caller);
    return r.ok ? ok((r.value.ready & FsReadiness.readable) !== 0) : r;
  }

  stat(): Result<FsStat, FsErrno> { return ok({ kind: "socket", size: 0n, mtimeNs: 0n, mode: 0o777, ino: 0n, dev: 0n, nlink: 1 }); }

  /** Closed: its key is free again, and what waited in its queue is lost. */
  drop(): void {
    this.closed = true;
    if (this.#table.get(this.#key) === this) this.#table.delete(this.#key);
    this.queue.length = 0;
    this.bytes = 0;
    this.wake(this.writers);
    this.wake(this.readers);
  }
}

/** The `ossys:net/local` interface: listen and connect by key. `procs` is the kernel's process interface, asked for when first needed; `personalities` the Personalities module, if there is one. */
export function createLocal(procs: () => Promise<KernelProcess>, personalities: () => Promise<SystemPersonalities | null> = async () => null): NetLocalImpl {
  const table = new Map<string, Listener>();
  const datagrams = new Map<string, Receiver>();
  // Each confined personality's directories of OSSys's own sockets (its `sockets`), asked when first wanted.
  const outside = new Map<string, Promise<string[]>>();
  const dirsOf = (name: string) => outside.get(name) ?? outside.set(name, personalities().then((p) => p?.confinementAsync(name)).then((r) =>
    (r?.ok ? r.value.interfaces.find(([id]) => id.split("@")[0] === "ossys:net/local")?.[1] ?? [] : []).filter((m) => m.startsWith("connect-out=")).map((m) => m.slice(12)), () => [])).get(name)!;
  /** For a key within a personality's names that no one listens on: a listener of OSSys's own at a path its reach names for sockets. */
  const reachedOut = async (key: string): Promise<Listener | undefined> => {
    const at = key.indexOf("\0"), l = at > 0 ? table.get(key.slice(at + 1)) : undefined;
    const path = l ? new TextDecoder().decode(l.name).replace(/\0[^]*$/, "") : "";
    if (!l || !path.startsWith("/") || path.split("/").some((c) => c === "." || c === "..")) return undefined;
    let task: string | undefined;
    for (const rule of await dirsOf(key.slice(0, at))) {
      const [dir = "", only] = rule.split("=");
      if (!path.startsWith(dir)) continue;
      // (A module's listener is Services', holding the socket for a service that says it provides the path: the desktop's X.)
      if (only === undefined || l.pid === 0) return l;
      task ??= (await (await procs()).listAsync().catch(() => [])).find((p) => p.pid === l.pid)?.name ?? "";
      if (task === only) return l;
    }
    return undefined;
  };
  return {
    bindDatagram(key): Result<FsDescriptorImpl, NetError> {
      if (key === "") return err("invalid");
      if (datagrams.has(key)) return err("address-in-use");
      const r = new Receiver(datagrams, key);
      datagrams.set(key, r);
      return ok(r);
    },
    async sendDatagram(key, data, name, wait, caller): Promise<Result<number, NetError>> {
      const r = datagrams.get(key);
      if (!r) return err("connection-refused");
      if (data.length > DATAGRAM_ROOM) return err("message-size");
      while (r.bytes + data.length > DATAGRAM_ROOM) {
        if (!wait) return err("again");
        if ((await waitOn(r.writers, caller)) === "intr") return err("intr");
        if (r.closed) return err("connection-refused");
      }
      r.queue.push({ data, from: name });
      r.bytes += data.length;
      r.wake(r.readers);
      return ok(data.length);
    },
    listen(key, name, kind, backlog, caller): Result<FsDescriptorImpl, NetError> {
      if (key === "") return err("invalid");
      if (key.startsWith(TUNNEL_SOCKET) && caller.kind !== "module") return err("access");
      if (table.has(key)) return err("address-in-use");
      const l = new Listener(table, key, name, kind, backlog, caller.kind === "process" ? caller.id : 0);
      table.set(key, l);
      return ok(l);
    },
    async connect(key, name, kind, wait, caller): Promise<Result<FsConnection, NetError>> {
      if (key.startsWith(TUNNEL_SOCKET) && caller.kind !== "module") return err("access");
      let l = table.get(key);
      const outside = !l && key.includes("\0") ? await reachedOut(key) : undefined;
      l ??= outside;
      if (!l) return err("connection-refused");
      if (outside) name = new TextEncoder().encode(`\0ossys-confined:${key.slice(0, key.indexOf("\0"))}`);
      key = l.key;
      if (l.kind !== kind) return err("invalid");
      while (l.full) {
        if (!wait) return err("again");
        if ((await waitOn(l.connectors, caller)) === "intr") return err("intr");
        if (l.closed) return err("connection-refused");
      }
      const [mine, theirs] = await (await procs()).socketPairAsync(kind !== SOCK_STREAM);
      // (The listener may have gone, or its queue filled, while the pair was made.)
      l = table.get(key);
      if (!l || l.full) {
        await mine.dropAsync().catch(() => {});
        await theirs.dropAsync().catch(() => {});
        return err(l ? "again" : "connection-refused");
      }
      l.queue.push({ end: mine, peerPid: caller.kind === "process" ? caller.id : 0, peerName: name.slice() });
      l.wake(l.accepters);
      return ok({ end: theirs, peerPid: l.pid, peerName: l.name });
    },
  };
}
