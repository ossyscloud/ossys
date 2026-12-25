// node:cluster: a primary and its workers, the workers started by child_process.fork (NODE_UNIQUE_ID names each)
// and spoken to over its IPC channel, as Node's are. A server a worker listens with is listened on by the primary,
// which accepts each connection and hands it to the workers in turn (round-robin, Node's default on Linux): the
// connection's end goes to the worker as a descriptor with the message (send-with on the channel's socket pair), so the
// worker reads and writes it directly and the primary relays nothing. Servers here listen on loopback or Unix sockets
// only (nothing outside connects in), so every connection can be handed over. SCHED_NONE (each worker accepting on a
// shared listener) is not offered: the policy is always round-robin.
import { nodeError } from "../errors.ts";
import { loop } from "../loop.ts";
import type { FsDescriptor } from "../../../abi/src/process.ts";
import { EventEmitter } from "./events.ts";
import { clusterHook, createServer, type Server } from "./net.ts";
import { processObject } from "./process.ts";
import { builtin } from "../registry.ts";

type Cb = (err?: Error | null) => void;
interface Proc extends EventEmitter {
  pid?: number; connected: boolean; exitCode?: number | null; signalCode?: string | null;
  send(m: unknown, handle?: unknown, options?: unknown, cb?: Cb): boolean;
  disconnect(): void; kill?(signal?: string): boolean;
}
interface Msg { cmd: "NODE_CLUSTER"; act: string; seq?: number; key?: string; port?: number; host?: string; path?: string; backlog?: number; where?: unknown; error?: { code?: string; errno?: number; syscall?: string; message: string }; peer?: number[] }

const SCHED_NONE = 1, SCHED_RR = 2;

export class Worker extends EventEmitter {
  readonly id: number;
  readonly process: Proc;
  exitedAfterDisconnect: boolean | undefined = undefined;
  state = "none";
  constructor(id: number, proc: Proc) { super(); this.id = id; this.process = proc; }
  send(message: unknown, handle?: unknown, options?: unknown, cb?: Cb): boolean { return this.process.send(message, handle, options, cb); }
  isConnected(): boolean { return this.process.connected; }
  isDead(): boolean { return this.process.exitCode !== null && this.process.exitCode !== undefined || !!this.process.signalCode; }
  kill(signal = "SIGTERM"): void { this.destroy(signal); }
  destroy(signal = "SIGTERM"): void {
    this.exitedAfterDisconnect = true;
    if (cluster.isPrimary) { if (this.isConnected()) this.process.disconnect(); this.process.kill?.(signal); }
    else { for (const s of workerServers) s.close(); if (this.isConnected()) this.process.disconnect(); processObject().exit(0); }
  }
  disconnect(): this {
    this.exitedAfterDisconnect = true;
    this.state = "disconnecting";
    if (cluster.isPrimary) {
      if (this.isConnected()) internal(this.process, { act: "disconnect" });
    } else {
      // (A worker leaving: its servers closed, then the channel, so the primary hands it nothing more.)
      for (const s of [...workerServers]) s.close();
      if (this.isConnected()) this.process.disconnect();
    }
    return this;
  }
}

const internal = (p: Proc, m: Omit<Msg, "cmd">, handle?: FsDescriptor) => {
  // (A descriptor goes by the channel's own send-with: child_process's send takes it as a third argument there.)
  const ch = p as unknown as { _sendInternal?: (m: unknown, h?: FsDescriptor) => boolean };
  if (ch._sendInternal) return ch._sendInternal({ cmd: "NODE_CLUSTER", ...m }, handle);
  return p.send({ cmd: "NODE_CLUSTER", ...m });
};

// ---- the primary ----

interface Shared { server: Server; workers: Worker[]; next: number; waiting: { worker: Worker; seq: number }[]; where: unknown; error?: Msg["error"] }
const shared = new Map<string, Shared>();
let nextId = 0;

function primaryMessage(worker: Worker, m: Msg): void {
  switch (m.act) {
    case "online":
      worker.state = "online";
      worker.emit("online");
      cluster.emit("online", worker);
      return;
    case "listen": {
      const key = m.key!;
      let sh = shared.get(key);
      if (!sh) {
        const server = createServer();
        sh = { server, workers: [], next: 0, waiting: [], where: null };
        const s = sh;
        shared.set(key, s);
        server._handoff = (end, peer) => {
          const live = s.workers.filter((w) => w.isConnected());
          if (!live.length) { end.drop(); return; }
          const w = live[s.next++ % live.length]!;
          internal(w.process, { act: "newconn", key, ...(peer.length >= 32 ? { peer: [...peer] } : {}) }, end);
          end.drop();
        };
        server.on("listening", () => {
          s.where = server.address();
          for (const { worker: w, seq } of s.waiting.splice(0)) listened(s, w, seq);
        });
        server.on("error", (e: Error & { code?: string; errno?: number; syscall?: string }) => {
          s.error = { code: e.code, errno: e.errno, syscall: e.syscall, message: e.message };
          for (const { worker: w, seq } of s.waiting.splice(0)) internal(w.process, { act: "listening", seq, error: s.error });
          shared.delete(key);
        });
        if (m.path !== undefined) server.listen({ path: m.path, backlog: m.backlog });
        else server.listen({ port: m.port, host: m.host, backlog: m.backlog });
      }
      if (sh.where) listened(sh, worker, m.seq!);
      else sh.waiting.push({ worker, seq: m.seq! });
      return;
    }
    case "close": release(worker, m.key!); return;
  }
}
function listened(sh: Shared, worker: Worker, seq: number): void {
  if (!sh.workers.includes(worker)) sh.workers.push(worker);
  internal(worker.process, { act: "listening", seq, where: sh.where });
  const where = sh.where as { address?: string; port?: number; family?: string } | string;
  const address = typeof where === "string" ? { address: where, port: -1, addressType: -1 } : { address: where.address, port: where.port, addressType: where.family === "IPv6" ? 6 : 4 };
  worker.state = "listening";
  worker.emit("listening", address);
  cluster.emit("listening", worker, address);
}
function release(worker: Worker, key?: string): void {
  for (const [k, sh] of shared) {
    if (key !== undefined && k !== key) continue;
    sh.workers = sh.workers.filter((w) => w !== worker);
    if (!sh.workers.length && !sh.waiting.length) { shared.delete(k); sh.server.close(); }
  }
}

function fork(env?: Record<string, string>): Worker {
  if (!cluster.isPrimary) throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "cluster.fork() can only be called from the primary");
  setupPrimary();
  const id = ++nextId;
  const p = processObject();
  const s = cluster.settings as { exec: string; args: string[]; execArgv: string[]; silent?: boolean; stdio?: unknown; cwd?: string; serialization?: string };
  const cp = builtin("child_process") as { fork(path: string, args: string[], o: object): Proc };
  const proc = cp.fork(s.exec, s.args, { env: { ...p.env, ...env, NODE_UNIQUE_ID: String(id) }, execArgv: s.execArgv, silent: s.silent, stdio: s.stdio, cwd: s.cwd });
  const worker = new Worker(id, proc);
  cluster.workers[id] = worker;
  proc.on("internalMessage", (m: Msg) => { if (m?.cmd === "NODE_CLUSTER") primaryMessage(worker, m); });
  proc.on("message", (m: unknown, h: unknown) => { worker.emit("message", m, h); cluster.emit("message", worker, m, h); });
  proc.on("error", (e: Error) => worker.emit("error", e));
  proc.once("disconnect", () => {
    worker.state = "disconnected";
    worker.exitedAfterDisconnect ??= false;
    release(worker);
    worker.emit("disconnect");
    cluster.emit("disconnect", worker);
  });
  proc.once("exit", (code: number | null, signal: string | null) => {
    worker.state = "dead";
    worker.exitedAfterDisconnect ??= false;
    release(worker);
    delete cluster.workers[id];
    worker.emit("exit", code, signal);
    cluster.emit("exit", worker, code, signal);
  });
  loop.nextTick(() => cluster.emit("fork", worker), []);
  return worker;
}

let setUp = false;
function setupPrimary(settings: Record<string, unknown> = {}): void {
  const p = processObject();
  const before = cluster.settings as Record<string, unknown>;
  cluster.settings = { args: p.argv.slice(2), exec: p.argv[1], execArgv: p.execArgv, silent: false, ...before, ...settings };
  if (!setUp || Object.keys(settings).length) { setUp = true; loop.nextTick(() => cluster.emit("setup", cluster.settings), []); }
}

function disconnectAll(cb?: () => void): void {
  const all = Object.values(cluster.workers) as Worker[];
  let left = all.length;
  if (!left) { if (cb) loop.nextTick(cb, []); return; }
  for (const w of all) {
    w.once("disconnect", () => { if (--left === 0 && cb) cb(); });
    w.disconnect();
  }
}

// ---- a worker ----

const workerServers = new Set<Server>();
let seq = 0;
const asked = new Map<number, { server: Server; key: string; o: { path?: string } }>();
const serving = new Map<string, Server>();

function setupWorker(id: number): Worker {
  const p = processObject() as unknown as Proc & { env: Record<string, string> };
  const worker = new Worker(id, p);
  worker.state = "online";
  p.on("internalMessage", (m: Msg, handle?: FsDescriptor) => {
    if (m?.cmd !== "NODE_CLUSTER") { handle?.drop(); return; }
    if (m.act === "newconn") {
      const server = serving.get(m.key!);
      if (!server || !handle) { handle?.drop(); return; }
      server._adopt(handle, m.peer ? Uint8Array.from(m.peer) : undefined);
    } else if (m.act === "listening") {
      handle?.drop();
      const a = asked.get(m.seq!);
      if (!a) return;
      asked.delete(m.seq!);
      if (m.error) { const e = Object.assign(new Error(m.error.message), m.error); a.server.emit("error", e); return; }
      serving.set(a.key, a.server);
      workerServers.add(a.server);
      a.server._listenShared(m.where as never, () => {
        workerServers.delete(a.server);
        serving.delete(a.key);
        if (p.connected) internal(p, { act: "close", key: a.key });
      });
    } else if (m.act === "disconnect") {
      handle?.drop();
      worker.disconnect();
    } else handle?.drop();
  });
  // (Only while the program listens on the worker: a listener on process holds the channel, and so the worker, open.)
  let forwarding = false;
  worker.on("newListener", (ev: string) => { if (ev === "message" && !forwarding) { forwarding = true; p.on("message", (m: unknown, h: unknown) => worker.emit("message", m, h)); } });
  p.once("disconnect", () => { worker.exitedAfterDisconnect ??= false; worker.emit("disconnect"); });
  clusterHook.listen = (server, o) => {
    if (!p.connected) return false;
    const key = o.path !== undefined ? `path:${o.path}` : `tcp:${o.host ?? ""}:${Number(o.port ?? 0)}`;
    const n = ++seq;
    asked.set(n, { server, key, o });
    internal(p, { act: "listen", seq: n, key, ...(o.path !== undefined ? { path: o.path } : { port: Number(o.port ?? 0), host: o.host }), backlog: o.backlog });
    return true;
  };
  internal(p, { act: "online" });
  return worker;
}

// ---- the module ----

type Cluster = EventEmitter & {
  isPrimary: boolean; isMaster: boolean; isWorker: boolean; worker?: Worker; workers: Record<number, Worker>;
  settings: Record<string, unknown>; schedulingPolicy: number; SCHED_NONE: number; SCHED_RR: number; Worker: typeof Worker;
  fork: typeof fork; setupPrimary: typeof setupPrimary; setupMaster: typeof setupPrimary; disconnect: typeof disconnectAll;
};
// (Made by makeCluster, when the module is first required: nothing of it is made at a program's start.)
let cluster = null as unknown as Cluster;

export function makeCluster(): unknown {
  cluster = new EventEmitter() as Cluster;
  const p = processObject();
  const id = p.env.NODE_UNIQUE_ID;
  Object.assign(cluster, {
    isPrimary: id === undefined, isMaster: id === undefined, isWorker: id !== undefined,
    workers: {}, settings: {}, schedulingPolicy: SCHED_RR, SCHED_NONE, SCHED_RR, Worker,
    fork, setupPrimary, setupMaster: setupPrimary, disconnect: disconnectAll,
  });
  if (id !== undefined) {
    delete p.env.NODE_UNIQUE_ID;
    cluster.worker = setupWorker(Number(id));
    delete (cluster as Partial<typeof cluster>).workers;
    for (const k of ["fork", "setupPrimary", "setupMaster", "disconnect", "settings"] as const) delete (cluster as Partial<typeof cluster>)[k];
  }
  return cluster;
}
