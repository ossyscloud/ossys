// Kernel objects and the per-holder handle tables that refer to them.
import type { Caller, Client } from "@ossys/abi";

/**
 * Something a handle can refer to: a module's exported interface (a service) or a resource a
 * module created. Shared by every handle table that holds it, and reference-counted.
 */
export class KObject {
  readonly owner: Principal;
  /** An interface id for a service, or "<interface id>#<resource>". */
  readonly type: string;
  /** The implementation: methods are called on this. */
  readonly rep: object;
  readonly service: boolean;
  refs = 0;
  /** Set when the owning module is killed. Calls then fail with `revoked`. */
  revoked = false;

  constructor(owner: Principal, type: string, rep: object, service = false) {
    this.owner = owner;
    this.type = type;
    this.rep = rep;
    this.service = service;
    owner.objects.add(this);
  }
}

/**
 * An object the kernel holds a reference to (a handle on its way through a socket pair), given
 * in a result: the handle made for the caller takes that reference over instead of adding one.
 */
export class Moved {
  readonly obj: KObject;
  constructor(obj: KObject) { this.obj = obj; }
}

/**
 * A confined personality's reach, as the kernel holds a process to it (the Personalities module's
 * `confinement`): its interfaces and their methods, files (FileSwitch checks those), programs by "dev:ino", *commands.
 * One object for a process started from outside and every process it starts; `facades`, its stand-ins of services.
 */
export interface Confinement { name: string; files: [string, boolean][]; grants: string[]; methods: Map<string, string[]>; starts: Set<string>; commands: Set<string>; facades: WeakMap<KObject, KObject> }

/** A holder of handles: the kernel, a module or a process. */
export class Principal implements Caller {
  readonly id: number;
  readonly kind: "kernel" | "module" | "process";
  readonly name: string;
  /** Interface names this principal may look up, or "all" (a confined process's are its reach's). */
  grants: readonly string[] | "all";
  confined?: Confinement;
  /** A personality's program's process, confined or not, and those it starts: the personality's name, for identity only (ADR 0138). */
  personality?: string;
  /** For a process: the program it runs as the kernel found it when starting it, for one a grant covers (ADR 0115); else absent. */
  program?: string;
  readonly handles = new Map<number, KObject>();
  /** Objects this principal implements. */
  readonly objects = new Set<KObject>();
  /** For the kernel and modules: how they call other modules. */
  client!: Client;
  dead = false;
  /** Milliseconds the kernel has spent carrying out this principal's calls (see Kernel.dispatch). */
  busy = 0;
  #next = 1;
  readonly #onError: (what: string, e: unknown) => void;

  constructor(id: number, kind: Principal["kind"], name: string, grants: Principal["grants"], onError: (what: string, e: unknown) => void) {
    this.id = id;
    this.kind = kind;
    this.name = name;
    this.grants = grants;
    this.#onError = onError;
  }

  readonly #interrupts = new Set<() => void>();
  /**
   * For a process: whether a signal it handles has arrived and not yet been handled. A call that
   * starts to wait then is interrupted at once, as one already waiting would have been: the
   * signal may have come while the call was on its way to the kernel, when nobody was waiting.
   */
  due: (() => boolean) | null = null;
  /** For a process being frozen whose program takes a freeze where an interface call answers "signalled". */
  freezing = false;

  onInterrupt(stop: () => void): () => void {
    this.#interrupts.add(stop);
    // (After the caller has finished setting up its wait: it registers first, then waits.)
    if (this.due?.()) queueMicrotask(() => { if (this.#interrupts.delete(stop)) stop(); });
    return () => { this.#interrupts.delete(stop); };
  }

  /** A signal has arrived: makes every waiting call made by this principal give up. */
  interrupt(): void {
    for (const stop of [...this.#interrupts]) {
      this.#interrupts.delete(stop);
      stop();
    }
  }

  /** Adds a handle to `obj` and returns its number. Handle 0 is reserved for the kernel core. */
  add(obj: KObject): number {
    while (this.handles.has(this.#next)) this.#next++;
    const n = this.#next++;
    this.handles.set(n, obj);
    obj.refs++;
    return n;
  }

  /** Places a handle at a chosen number: how a forked child gets its parent's table. */
  adopt(n: number, obj: KObject): void {
    this.handles.set(n, obj);
    obj.refs++;
  }

  /** Closes a handle. The object is finalised when its last handle goes. */
  remove(n: number): boolean {
    const obj = this.handles.get(n);
    if (!obj || n === 0) return false;
    this.handles.delete(n);
    if (n < this.#next) this.#next = n;
    void this.release(obj);
    return true;
  }

  /**
   * Closes a handle for its holder's own `close` call, which is answered only when the object
   * has been finalised: at once for an object in the kernel's worker, and when the module has
   * dropped it for one of a module in a worker of its own (a program that closes a listening
   * socket and then looks must find it closed, as it always did).
   */
  close(n: number): Promise<void> | void {
    const obj = this.handles.get(n);
    if (!obj || n === 0) return;
    this.handles.delete(n);
    if (n < this.#next) this.#next = n;
    return this.release(obj);
  }

  release(obj: KObject): Promise<void> | void {
    if (--obj.refs > 0 || obj.service) return;
    obj.owner.objects.delete(obj);
    if (obj.revoked) return;
    const drop = (obj.rep as { drop?: () => unknown }).drop;
    if (typeof drop !== "function") return;
    try {
      const r = drop.call(obj.rep);
      if (!(r instanceof Promise)) return;
      const done = r.then(() => {}, (e) => this.#onError(`drop of ${obj.type}`, e));
      // Only a stand-in for a worker module's object is waited for (`awaited` in remote.ts): an object here that finishes its dropping later is as it was.
      if ((obj.rep as { awaited?: boolean }).awaited) return done;
    } catch (e) {
      this.#onError(`drop of ${obj.type}`, e);
    }
  }

  /** Closes every handle: what happens when a process exits or a module is killed. */
  closeAll(): void {
    for (const n of [...this.handles.keys()]) if (n !== 0) this.remove(n);
  }

  /** Revokes every object this principal implements. */
  revokeAll(): void {
    for (const obj of this.objects) obj.revoked = true;
    this.objects.clear();
  }
}
