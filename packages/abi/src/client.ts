// The caller's side of an interface call: stubs with a blocking and an async form of every
// method, built at run time from the interface descriptions.
import { decode, encodeAll, Reader, type HandleSink, type HandleSource } from "./codec.ts";
import { compareVersions, satisfies, type FuncDesc, type Handle, type InterfaceDesc } from "./desc.ts";
import { parseReply, requestHeader, Ring, STATUS, type Status } from "./ring.ts";

export interface Reply { status: Status; payload: Uint8Array }

/** How a client reaches the kernel. Process workers use the ring; modules call in directly. */
export interface Conn {
  /** Blocking call. Throws where blocking is impossible (inside the kernel worker). */
  call(methodId: number, handle: number, args: Uint8Array): Reply;
  callAsync(methodId: number, handle: number, args: Uint8Array): Promise<Reply>;
}

/** A call that did not reach its method, or that the method's module failed on. */
export class CallError extends Error {
  readonly status: Status;
  constructor(status: Status, detail: string) {
    super(detail ? `${status}: ${detail}` : status);
    this.name = "CallError";
    this.status = status;
  }
}

/** Fixed method ids of ossys:kernel/core, which is always handle 0. */
export const CORE = { handle: 0, lookup: 1, bind: 2, close: 3, exit: 4 } as const;
export const CORE_ID = "ossys:kernel/core@0.7.0";
/**
 * The kernel's own version (the Kernel module's, `uname -r`), at least that of its interfaces (CORE_ID): it moves on for
 * a change of the kernel that changes none of them. Here so that the kernel, the POSIX personality and node:os share it.
 */
export const KERNEL_RELEASE = "0.7.10";

const utf8 = new TextDecoder();

/** Base of every stub. */
export class Stub implements Handle {
  readonly handle: number;
  readonly client: Client;
  /** Set once the handle has been closed or moved to another holder. */
  gone = false;
  constructor(client: Client, handle: number) {
    this.client = client;
    this.handle = handle;
  }
  drop(): void {
    if (this.gone) return;
    this.gone = true;
    this.client.invoke(CORE.close, CORE.handle, CLOSE, [this.handle]);
  }
  async dropAsync(): Promise<void> {
    if (this.gone) return;
    this.gone = true;
    await this.client.invokeAsync(CORE.close, CORE.handle, CLOSE, [this.handle]);
  }
}

/** Where a stub class keeps its methods' descriptions, by their JavaScript names. */
const FUNCS = Symbol("funcs");

const CLOSE: FuncDesc = { name: "close", js: "close", params: ["u32"], result: null };

export class Client {
  readonly conn: Conn;
  /**
   * Set where the holder can implement resources (modules in the kernel): turns one of its own
   * objects into a handle in its table, so it can be passed as an argument.
   */
  exporter: ((res: string, value: object) => number) | null = null;
  readonly #interfaces: Readonly<Record<string, InterfaceDesc>>;
  readonly #ids = new Map<string, number>();
  readonly #classes = new Map<string, new (client: Client, handle: number) => Stub>();
  readonly #sink: HandleSink;
  readonly #source: HandleSource;

  constructor(conn: Conn, interfaces: Readonly<Record<string, InterfaceDesc>>) {
    this.conn = conn;
    this.#interfaces = interfaces;
    const give = (keep: boolean) => (res: string, value: unknown): number => {
      // A module may pass an object it implements itself: it becomes a handle on the way out.
      if (!(value instanceof Stub) && this.exporter && value !== null && typeof value === "object") return this.exporter(res, value);
      if (!(value instanceof Stub) || value.client !== this) throw new TypeError("expected a handle from this client");
      if (value.gone) throw new TypeError("handle has already been closed or given away");
      if (!keep) value.gone = true;
      return value.handle;
    };
    this.#sink = { own: give(false), borrow: give(true) };
    const take = (res: string, handle: number) => this.wrap(res, handle);
    this.#source = { own: take, borrow: take };
    const core = interfaces[CORE_ID];
    if (!core) throw new Error(`${CORE_ID} is missing from the interface descriptions`);
    core.funcs.forEach((f, i) => this.#ids.set(`${CORE_ID}|${f.name}`, i + 1));
  }

  /** The kernel's core interface, handle 0. */
  core<T = Stub>(): T { return this.wrap(CORE_ID, CORE.handle) as T; }

  /** The newest interface description this client knows that satisfies `name`. */
  describe(name: string): InterfaceDesc {
    const found = Object.keys(this.#interfaces).filter((id) => satisfies(id, name)).sort(compareVersions)[0];
    if (!found) throw new CallError("no-such-method", `no bindings for ${name}`);
    return this.#interfaces[found]!;
  }

  /** Looks up an interface by name and returns a stub for it (blocking form). */
  lookup<T = Stub>(name: string): T {
    const desc = this.describe(name);
    const r = this.invoke(CORE.lookup, CORE.handle, this.#coreFunc("lookup"), [name]) as { ok: boolean; value?: Stub; error?: string };
    if (!r.ok) throw new LookupError(name, r.error!);
    return this.wrap(desc.id, r.value!.handle) as T;
  }
  async lookupAsync<T = Stub>(name: string): Promise<T> {
    const desc = this.describe(name);
    const r = await this.invokeAsync(CORE.lookup, CORE.handle, this.#coreFunc("lookup"), [name]) as { ok: boolean; value?: Stub; error?: string };
    if (!r.ok) throw new LookupError(name, r.error!);
    return this.wrap(desc.id, r.value!.handle) as T;
  }

  /** Makes a stub for a handle this client already holds. `type` is an interface id or a resource key. */
  wrap(type: string, handle: number): Stub {
    let cls = this.#classes.get(type);
    if (!cls) {
      const [iface, resource] = type.split("#") as [string, string | undefined];
      const desc = this.#interfaces[iface];
      const methods = resource === undefined ? desc?.funcs : desc?.resources[resource]?.methods;
      if (!methods) throw new CallError("wrong-type", `no bindings for ${type}`);
      cls = class extends Stub {};
      const funcs = new Map<string, [string, FuncDesc]>();
      Object.defineProperty(cls.prototype, FUNCS, { value: funcs });
      for (const f of methods) {
        const key = `${iface}|${resource === undefined ? f.name : `${resource}.${f.name}`}`;
        funcs.set(f.js, [key, f]);
        Object.defineProperty(cls.prototype, f.js, {
          value(this: Stub, ...args: unknown[]) { return this.client.invoke(this.client.bind(key), this.handle, f, args); },
        });
        Object.defineProperty(cls.prototype, `${f.js}Async`, {
          async value(this: Stub, ...args: unknown[]) { return this.client.invokeAsync(await this.client.bindAsync(key), this.handle, f, args); },
        });
      }
      this.#classes.set(type, cls);
    }
    return new cls(this, handle);
  }

  #coreFunc(name: string): FuncDesc { return this.#interfaces[CORE_ID]!.funcs.find((f) => f.name === name)!; }

  /** Resolves "interface|method" to its ring id, asking the kernel the first time. */
  bind(key: string): number {
    const known = this.#ids.get(key);
    if (known !== undefined) return known;
    return this.#bound(key, this.invoke(CORE.bind, CORE.handle, this.#coreFunc("bind"), key.split("|")));
  }
  async bindAsync(key: string): Promise<number> {
    const known = this.#ids.get(key);
    if (known !== undefined) return known;
    return this.#bound(key, await this.invokeAsync(CORE.bind, CORE.handle, this.#coreFunc("bind"), key.split("|")));
  }
  #bound(key: string, r: unknown): number {
    const res = r as { ok: boolean; value?: number; error?: string };
    if (!res.ok) throw new CallError("no-such-method", `${key.replace("|", " ")} (${res.error})`);
    this.#ids.set(key, res.value!);
    return res.value!;
  }

  /**
   * Encodes a call of `stub`'s method `js` without making it, for `core.first`, which makes
   * several at once: the call as `first` takes it, and how to read its answer.
   */
  prepare(stub: Stub, js: string, args: readonly unknown[]): { call: { method: number; handle: number; args: Uint8Array }; answer(status: number, payload: Uint8Array): unknown } {
    const found = (stub as unknown as Record<symbol, Map<string, [string, FuncDesc]> | undefined>)[FUNCS]?.get(js);
    if (!found || stub.client !== this) throw new TypeError(`no method ${js} on this handle`);
    const [key, f] = found;
    return {
      call: { method: this.bind(key), handle: stub.handle, args: encodeAll(f.params, args, this.#sink) },
      answer: (status, payload) => this.#finish(f, { status: STATUS[status] ?? "fault", payload }),
    };
  }

  invoke(methodId: number, handle: number, f: FuncDesc, args: readonly unknown[]): unknown {
    return this.#finish(f, this.conn.call(methodId, handle, encodeAll(f.params, args, this.#sink)));
  }
  async invokeAsync(methodId: number, handle: number, f: FuncDesc, args: readonly unknown[]): Promise<unknown> {
    return this.#finish(f, await this.conn.callAsync(methodId, handle, encodeAll(f.params, args, this.#sink)));
  }
  #finish(f: FuncDesc, reply: Reply): unknown {
    if (reply.status !== "ok") {
      // (A wait cut short for a freeze: how long it had waited, then the method's own answer, which is taken.)
      if (reply.status === "signalled") return this.#finish(f, { status: "ok", payload: reply.payload.subarray(4) });
      throw new CallError(reply.status, utf8.decode(reply.payload));
    }
    return f.result ? decode(f.result, new Reader(reply.payload), this.#source) : undefined;
  }
}

export class LookupError extends Error {
  readonly reason: string;
  constructor(name: string, reason: string) {
    super(`lookup of ${name} failed: ${reason}`);
    this.name = "LookupError";
    this.reason = reason;
  }
}

/** The process worker's end of the call buffer. */
export class RingConn implements Conn {
  readonly #requests: Ring;
  readonly #replies: Ring;
  #nextId = 1;
  /** Replies read off the ring while waiting for a different call. */
  readonly #stash = new Map<number, Reply>();
  readonly #waiting = new Map<number, (r: Reply) => void>();
  #pumping = false;

  constructor(sab: SharedArrayBuffer) {
    this.#requests = new Ring(sab, "request");
    this.#replies = new Ring(sab, "reply");
  }

  #id(): number {
    const id = this.#nextId;
    this.#nextId = id === 0xffffffff ? 1 : id + 1;
    return id;
  }

  #check(args: Uint8Array): Reply | null {
    return args.length + 12 > this.#requests.maxFrame
      ? { status: "too-large", payload: new TextEncoder().encode("call does not fit in the request ring") }
      : null;
  }

  call(methodId: number, handle: number, args: Uint8Array): Reply {
    const big = this.#check(args);
    if (big) return big;
    const id = this.#id();
    this.#requests.writeBlocking(requestHeader(id, methodId, handle), args);
    for (;;) {
      const early = this.#stash.get(id);
      if (early) { this.#stash.delete(id); return early; }
      const reply = parseReply(this.#replies.readBlocking());
      if (reply.callId === id) return reply;
      this.#deliver(reply.callId, reply);
    }
  }

  async callAsync(methodId: number, handle: number, args: Uint8Array): Promise<Reply> {
    const big = this.#check(args);
    if (big) return big;
    const id = this.#id();
    const header = requestHeader(id, methodId, handle);
    for (;;) {
      const head = this.#requests.sampleHead();
      if (this.#requests.tryWrite(header, args)) break;
      await this.#requests.roomAfter(head);
    }
    const reply = new Promise<Reply>((resolve) => this.#waiting.set(id, resolve));
    void this.#pump();
    return reply;
  }

  #deliver(id: number, reply: Reply): void {
    const waiter = this.#waiting.get(id);
    if (waiter) { this.#waiting.delete(id); waiter(reply); } else this.#stash.set(id, reply);
  }

  async #pump(): Promise<void> {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      while (this.#waiting.size > 0) {
        const tail = this.#replies.sampleTail();
        const frame = this.#replies.tryRead();
        if (frame) { const r = parseReply(frame); this.#deliver(r.callId, r); } else await this.#replies.dataAfter(tail);
      }
    } finally {
      this.#pumping = false;
    }
  }
}
