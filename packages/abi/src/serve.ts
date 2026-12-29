// A module in a worker of its own: what the
// kernel and the module's worker agree on, and the module's end of it.
//
// The worker has two call buffers. On `calls` it is the caller, exactly as a process is: its
// lookups and its calls on the handles it holds go to the kernel. On `served` the kernel is the
// caller: it passes on the calls made on the objects the module implements.
//
//   On `calls`, method 0 (which is no interface's) is the module speaking of itself:
//     handle 0             it has started (or could not): JSON, see `serveModule`
//     handle 1, 2, 3       lookup grants, which only a module may make (ASKED): a grant made or
//                          taken away ([program, interface] in JSON; answers true or false), or
//                          the list of them
//     handle 4             the stored options as the host has them now ([name, value] pairs in JSON)
//     handle n (an object) it offers the object n, of the type in the arguments (UTF-8), and
//                          gets back a u32: a handle to it in its own table, to pass on
//   On `served`, the handle is the number of one of the module's objects (bit 31 set), and the
//   method is its place in the list of methods of the object's type (`methodsOf`), or DROP. The
//   arguments are the call's number and the caller (`writeCaller`), then the method's own. In a
//   result, a number with bit 31 set is a new object of the module's, and any other a handle it
//   is giving away. INTERRUPT, with a call's number where the handle goes, says that the wait
//   that call is in should end (a signal for its caller, or the caller has given it up): what
//   the method registered with `caller.onInterrupt` is called.
//   Object 0 is the module itself: FINAL, COMMAND, AREAS and EVENT, in JSON, and PING, which is
//   answered at once: how the kernel tells a module that is waiting from one that has hung.
//   OPTION ({name, value}) is a stored option the Wimp has changed, for a module that listens for
//   them (the hook "options": it added to `display.optionListeners` while it was initialised).
//   Word 6 of `served`'s header (CPU_WORD, as in a process's call buffer) is the processor time the
//   worker has spent answering calls, in microseconds (the low 32 bits): each call from its arrival
//   to where its method first waits, and from the method's answer to the reply, which is how the
//   kernel times a module in its own worker. What the module does on its own events is not in it.
import { interfaces } from "../generated/abi-runtime.ts";
import { CallError, Client, RingConn, Stub, type Reply } from "./client.ts";
import { CodecError, decode, encode, Reader, Writer, type HandleSink, type HandleSource } from "./codec.ts";
import type { Caller, FuncDesc, MaybePromise } from "./desc.ts";
import { Endpoint } from "./endpoint.ts";
import { CPU_WORD, type Status } from "./ring.ts";

/** What the kernel's host posts to a module's worker, once. */
export interface ModuleStart {
  /** The name the module was loaded by: the worker finds its code by it. */
  name: string;
  args: string;
  calls: SharedArrayBuffer;
  served: SharedArrayBuffer;
  /** How many processors the browser says it has, if it says. */
  cpus?: number;
}

export const SERVED = { OBJECT: 0x80000000, DROP: 0xffffffff, INTERRUPT: 0xfffffffe, FINAL: 0, COMMAND: 1, AREAS: 2, EVENT: 3, PING: 4, OPTION: 5 } as const;
/** What a module asks of the kernel for itself, on `calls` with method 0: the handle says which. */
export const ASKED = { GRANT: 1, UNGRANT: 2, GRANTS: 3, OPTIONS: 4 } as const;

const KINDS = ["kernel", "module", "process"] as const;
const utf8 = new TextEncoder();
const text = new TextDecoder();
const NOTHING = new Uint8Array();

/** The methods of an interface (by its id) or of a resource ("<interface id>#<resource>"), in the order both ends number them. */
export function methodsOf(type: string): readonly FuncDesc[] | undefined {
  const [iface, resource] = type.split("#") as [string, string | undefined];
  return resource === undefined ? interfaces[iface]?.funcs : interfaces[iface]?.resources[resource]?.methods;
}

export function writeCaller(w: Writer, call: number, caller: Caller): void {
  w.u32(call);
  w.u32(caller.id);
  // (The top bit of the kind: the program follows the name, as only a process a grant covers has one. The next: the
  // confined personality's name follows, for Net, which keeps its programs' loopback apart, ADR 0169.)
  w.u8(KINDS.indexOf(caller.kind) | (caller.program ? 0x80 : 0) | (caller.confined ? 0x40 : 0));
  w.string(caller.name);
  if (caller.program) w.string(caller.program);
  if (caller.confined) w.string(caller.confined.name);
}

/** The caller as the module is told of it (after the call's number). `onInterrupt` is the module's end's to give: the kernel says when (INTERRUPT). */
export function readCaller(r: Reader, onInterrupt: Caller["onInterrupt"]): Caller {
  const id = r.u32(), kind = r.u8(), name = r.string();
  return {
    id, kind: KINDS[kind & 0x3f] ?? "process", name, onInterrupt,
    ...(kind & 0x80 ? { program: r.string() } : {}), ...(kind & 0x40 ? { confined: { name: r.string(), files: [] } } : {}),
  };
}

/** As much of a module's definition and instance as its worker uses (the kernel's ModuleDefinition fits). */
interface Served {
  exports?: Record<string, object | undefined>;
  final?(): MaybePromise<void>;
  command?(name: string, tail: string, out: { write(text: string): Promise<void> }, confined?: string): MaybePromise<number>;
  areas?(): MaybePromise<{ name: string; bytes: number }[]>;
  event?(topic: string, payload: Uint8Array): MaybePromise<boolean | void>;
}
interface Servable {
  // (The context is the kernel's ModuleContext, less what only the kernel's worker has: the console, the screen, named pipes.)
  init(ctx: never, args: string): MaybePromise<Served>;
}

const fail = (status: Status, e: unknown): Reply => ({ status, payload: utf8.encode(e instanceof Error ? e.message : String(e)) });

/**
 * Runs a module in this worker: initialises it, tells the kernel what it exports, and answers
 * the calls the kernel passes on, until the worker is ended. `def` is null if the worker found
 * no such module. Calls out have both forms here; the blocking one stops the worker's turn, so
 * it is only for a call that is answered at once and cannot come back to this module.
 *
 * `host` is what this worker has of the host's services for the module (the kernel's HostServices):
 * the network, which a worker reaches by itself (`net`: the browser's WebSocket and fetch, or a
 * test's stand-in). The processor count comes with the start message, and the stored options
 * (`display.options`) are asked of the kernel each time they are read, so they are always current.
 */
export async function serveModule(def: Servable | null, start: ModuleStart, log: (message: string) => void, host: Record<string, unknown> = {}): Promise<void> {
  const conn = new RingConn(start.calls);
  // The processor time spent answering calls, where the kernel reads it (see the header).
  const header = new Int32Array(start.served, 0, CPU_WORD + 1);
  let ran = 0;
  const spent = (since: number): void => { ran += performance.now() - since; Atomics.store(header, CPU_WORD, Math.floor(ran * 1000) >>> 0); };
  // (What the worker holds is not reported: no browser tells a dedicated worker the size of its own heap. `areas` is the module's own account, as ever.)
  const client = new Client(conn, interfaces);
  const objects = new Map<number, { type: string; rep: Record<string, unknown> }>();
  let next: number = SERVED.OBJECT;
  const put = (type: string, rep: object): number => {
    do next = next >= SERVED.DROP - 1 ? SERVED.OBJECT + 1 : next + 1; while (objects.has(next));
    objects.set(next, { type, rep: rep as Record<string, unknown> });
    return next;
  };
  // An object of the module's own passed as an argument: the kernel is told of it first, and gives a handle to pass.
  client.exporter = (res, value) => {
    const reply = conn.call(0, put(res, value), utf8.encode(res));
    if (reply.status !== "ok") throw new CallError(reply.status, text.decode(reply.payload));
    return new Reader(reply.payload).u32();
  };
  const source: HandleSource = { own: (res, n) => client.wrap(res, n), borrow: (res, n) => client.wrap(res, n) };
  const sink: HandleSink = {
    own: (res, v) => {
      if (v instanceof Stub) {
        if (v.client !== client || v.gone) throw new CodecError("returned a handle the module does not hold");
        v.gone = true;
        return v.handle;
      }
      if (v === null || typeof v !== "object") throw new CodecError(`expected a ${res} object`);
      return put(res, v);
    },
    borrow: () => { throw new CodecError("a result cannot contain a borrowed handle"); },
  };

  /** The calls being answered, by number: what each has asked to be told by when its wait should end, and whether it has been told. */
  const waits = new Map<number, { stops: Set<() => void>; told: boolean }>();
  let instance: Served = {};
  /** Told of each stored option the Wimp changes, as `display.optionListeners` is in the kernel's worker. */
  const optionListeners = new Set<(name: string, value: string) => void>();
  const itself = async (method: number, a: { name: string; tail: string; confined?: string; topic: string; payload: number[]; value: string }): Promise<unknown> => {
    if (method === SERVED.OPTION) { for (const heard of [...optionListeners]) heard(a.name, a.value); return null; }
    if (method === SERVED.FINAL) return instance.final?.();
    if (method === SERVED.AREAS) return instance.areas?.();
    if (method === SERVED.EVENT) return instance.event?.(a.topic, Uint8Array.from(a.payload));
    let shown = "";
    const code = await instance.command?.(a.name, a.tail, { write: async (t) => { shown += t; } }, a.confined);
    return { code, text: shown };
  };
  new Endpoint(start.served, async (method, object, args) => {
    try {
      if (object === 0 && method === SERVED.PING) return { status: "ok", payload: NOTHING };
      if (method === SERVED.INTERRUPT) {
        const wait = waits.get(object);
        if (wait) wait.told = true;
        for (const stop of [...(wait?.stops ?? [])]) if (wait!.stops.delete(stop)) stop();
        return { status: "ok", payload: NOTHING };
      }
      if (object === 0) return { status: "ok", payload: utf8.encode(JSON.stringify((await itself(method, JSON.parse(text.decode(args)))) ?? null)) };
      const o = objects.get(object);
      if (!o) return fail("bad-handle", `object ${object}`);
      if (method === SERVED.DROP) {
        objects.delete(object);
        if (typeof o.rep.drop === "function") await o.rep.drop();
        return { status: "ok", payload: NOTHING };
      }
      const f = methodsOf(o.type)?.[method];
      const fn = f && o.rep[f.js];
      if (!f || typeof fn !== "function") return fail("no-such-method", `${o.type} does not implement method ${method}`);
      const since = performance.now();
      const r = new Reader(args);
      const call = r.u32();
      const wait = { stops: new Set<() => void>(), told: false };
      waits.set(call, wait);
      // (A wait begun after the kernel said to end it ends at once, as one begun with a signal due does in the kernel's worker.)
      const caller = readCaller(r, (stop) => {
        wait.stops.add(stop);
        if (wait.told) queueMicrotask(() => { if (wait.stops.delete(stop)) stop(); });
        return () => { wait.stops.delete(stop); };
      });
      const values = f.params.map((t) => decode(t, r, source));
      let result: unknown;
      try {
        const answer: unknown = fn.call(o.rep, ...values, caller);
        spent(since);
        result = await answer;
      } finally { waits.delete(call); }
      if (!f.result) return { status: "ok", payload: NOTHING };
      const answered = performance.now();
      const w = new Writer();
      encode(f.result, result, w, sink);
      spent(answered);
      return { status: "ok", payload: w.finish() };
    } catch (e) {
      log(`call failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
      return fail("fault", e);
    }
  });

  let started: unknown;
  try {
    if (!def) throw new Error(`there is no module '${start.name}' to run in a worker`);
    // Lookup grants are the kernel's to keep. It answers at once, so they are asked for in the blocking form and
    // `grant` answers where it stands, as it does for a module in the kernel's worker.
    const ask = (what: number, ...said: string[]): unknown => {
      const reply = conn.call(0, what, utf8.encode(JSON.stringify(said)));
      if (reply.status !== "ok") throw new CallError(reply.status, text.decode(reply.payload));
      return JSON.parse(text.decode(reply.payload));
    };
    const ctx = {
      lookup: (name: string) => client.lookupAsync(name), client, log,
      // (The stored options are the host's to keep, and the Wimp changes them: asked for as grants are, each time they are read.)
      host: { ...host, cpus: start.cpus, display: { get options() { return ask(ASKED.OPTIONS); }, optionListeners } },
      grant: (program: string, iface: string) => ask(ASKED.GRANT, program, iface),
      ungrant: (program: string, iface: string) => ask(ASKED.UNGRANT, program, iface),
      grants: () => ask(ASKED.GRANTS),
    };
    instance = await def.init(ctx as never, start.args);
    started = {
      exports: Object.fromEntries(Object.entries(instance.exports ?? {}).filter(([, impl]) => impl).map(([id, impl]) => [id, put(id, impl!)])),
      hooks: [...(["final", "command", "areas", "event"] as const).filter((h) => typeof instance[h] === "function"), ...(optionListeners.size ? ["options"] : [])],
    };
  } catch (e) {
    started = { error: e instanceof Error ? e.message : String(e) };
  }
  await conn.callAsync(0, 0, utf8.encode(JSON.stringify(started)));
}
