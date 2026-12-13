// The kernel's end of a module in a worker of its own.
// The module's principal is a module's, as any other; what differs is that the objects it
// implements are stand-ins here, whose methods pass the call on over a call buffer of the
// module's own (packages/abi/src/serve.ts has the layout). Dispatch knows nothing of it.
import {
  ASKED, CallError, CPU_WORD, createCallBuffer, decode, encode, Endpoint, methodsOf, Reader, RingConn, SERVED, Stub, Writer, writeCaller,
  type Caller, type HandleSink, type HandleSource, type Reply,
} from "@ossys/abi";
import type { KernelHost, ModuleContext, ModuleInstance } from "./module.ts";
import { KObject, type Principal } from "./objects.ts";

/** How long a module's worker has to start, and how often it is asked to say it is there (milliseconds). */
export interface RemoteLimits { startMs: number; hungMs: number }
/** How many questions in a row, each unanswered for `hungMs`, make a module hung. */
const HUNG_ASKS = 3;

const utf8 = new TextEncoder();
const text = new TextDecoder();
const OK: Reply = { status: "ok", payload: new Uint8Array() };
/** Arguments hold stubs of the module's (dispatch placed the handles in its table): their numbers go across. */
const sink: HandleSink = { own: (_res, v) => (v as Stub).handle, borrow: (_res, v) => (v as Stub).handle };

/** Thrown by a stand-in's method when the module's own answer was not `ok`: dispatch passes that answer on as it is. */
export class Answered extends Error {
  readonly reply: Reply;
  constructor(reply: Reply) { super(reply.status); this.reply = reply; }
}

export class Remote {
  /** The module's instance as the kernel sees it, once it has started; fails if it does not. */
  readonly ready: Promise<ModuleInstance>;
  /** Told once if the worker dies or hangs after it has started, before the calls waiting on it are let go. */
  onDeath: ((why: string) => void) | null = null;
  readonly #principal: Principal;
  readonly #conn: RingConn;
  readonly #endpoint: Endpoint;
  readonly #worker: { terminate(): void };
  readonly #limits: RemoteLimits;
  readonly #waiting = new Set<(gone: null) => void>();
  readonly #classes = new Map<string, new (n: number) => object>();
  readonly #source: HandleSource;
  #refuse!: (e: Error) => void;
  #watch: ReturnType<typeof setTimeout> | undefined;
  #dead = false;
  #calls = 0;
  readonly #header: Int32Array;
  readonly #host: KernelHost;
  /** Takes the module's listener for the stored options away again. */
  #unheard: (() => void) | undefined;
  #cpu = 0;
  #cpuWord = 0;

  constructor(host: KernelHost, name: string, args: string, principal: Principal, dispatch: (method: number, handle: number, args: Uint8Array) => Promise<Reply | null>, limits: RemoteLimits, ctx: ModuleContext) {
    this.#principal = principal;
    this.#limits = limits;
    this.#host = host;
    const calls = createCallBuffer();
    const served = createCallBuffer();
    this.#conn = new RingConn(served);
    this.#header = new Int32Array(served, 0, CPU_WORD + 1);
    // In a result: one of the module's own objects, new, or a handle it holds and gives away.
    const take = (res: string, n: number) => (n >= SERVED.OBJECT ? this.#rep(res, n) : principal.client.wrap(res, n));
    this.#source = { own: take, borrow: take };
    let started!: (instance: ModuleInstance) => void;
    this.ready = new Promise((done, refuse) => { started = done; this.#refuse = refuse; });
    const late = setTimeout(() => this.#fail(`did not start within ${limits.startMs} ms`), limits.startMs);
    void this.ready.catch(() => {}).then(() => clearTimeout(late));
    this.#endpoint = new Endpoint(calls, async (method, handle, a) => {
      if (method !== 0) return dispatch(method, handle, a);
      if (handle !== 0 && handle < SERVED.OBJECT) {
        // Lookup grants, which only a module makes: its context's, asked for from its worker.
        const [program = "", iface = ""] = JSON.parse(text.decode(a)) as string[];
        // (And the stored options, which the host keeps and the Wimp changes: a module's worker has no copy of its own.)
        const said = handle === ASKED.GRANT ? ctx.grant!(program, iface) : handle === ASKED.UNGRANT ? ctx.ungrant!(program, iface) : handle === ASKED.GRANTS ? ctx.grants!() : (host.display?.options ?? []);
        return { status: "ok", payload: utf8.encode(JSON.stringify(said)) };
      }
      if (handle !== 0) {
        // The module offers one of its objects, to pass as an argument: a handle to it in its own table.
        const type = text.decode(a);
        if (!methodsOf(type)) return { status: "wrong-type", payload: utf8.encode(type) };
        const w = new Writer();
        w.u32(principal.add(new KObject(principal, type, this.#rep(type, handle))));
        return { status: "ok", payload: w.finish() };
      }
      const said = JSON.parse(text.decode(a)) as { error?: string; exports?: Record<string, number>; hooks?: string[] };
      if (said.error !== undefined) this.#fail(`init failed: ${said.error}`);
      else { started(this.#instance(said.exports ?? {}, said.hooks ?? [])); this.#watchdog(); }
      return OK;
    });
    this.#worker = host.startModule!({ name, args, calls, served, cpus: host.cpus }, (why) => this.#fail(why), (message) => ctx.log(message));
  }

  #instance(exports: Record<string, number>, hooks: string[]): ModuleInstance {
    const ask = async (method: number, a: unknown): Promise<unknown> => {
      const r = await this.#call(method, 0, utf8.encode(JSON.stringify(a)));
      if (r && r.status !== "ok") throw new CallError(r.status, text.decode(r.payload));
      return r ? JSON.parse(text.decode(r.payload)) : null;
    };
    const instance: ModuleInstance = { exports: Object.fromEntries(Object.entries(exports).map(([id, n]) => [id, this.#rep(id, n)])) };
    if (hooks.includes("final")) instance.final = async () => { await ask(SERVED.FINAL, null); };
    if (hooks.includes("areas")) instance.areas = async () => ((await ask(SERVED.AREAS, null)) as { name: string; bytes: number }[] | null) ?? [];
    // The Wimp tells listeners in this worker of a stored option it has changed: for a module that listens, it is passed on.
    const display = this.#host.display;
    if (hooks.includes("options") && display) {
      const heard = (name: string, value: string) => void this.#call(SERVED.OPTION, 0, utf8.encode(JSON.stringify({ name, value })));
      (display.optionListeners ??= new Set()).add(heard);
      this.#unheard = () => display.optionListeners?.delete(heard);
    }
    if (hooks.includes("event")) instance.event = async (topic, payload) => (await ask(SERVED.EVENT, { topic, payload: [...payload] })) === true;
    // (With the confined personality of the program that ran it, as an in-kernel module is told.)
    if (hooks.includes("command")) instance.command = async (name, tail, out, confined) => {
      const r = (await ask(SERVED.COMMAND, { name, tail, confined })) as { code: number; text: string } | null;
      if (!r) throw new Error("its module has gone");
      await out.write(r.text);
      return r.code;
    };
    return instance;
  }

  /** What stands here for the module's object `n`: each method of its type passes the call on. */
  #rep(type: string, n: number): object {
    let cls = this.#classes.get(type);
    if (!cls) {
      const call = (method: number, object: number, args: Uint8Array) => this.#call(method, object, args);
      const number = () => (this.#calls = (this.#calls + 1) >>> 0);
      const source = this.#source;
      cls = class {
        readonly n: number;
        readonly awaited = true;
        constructor(n: number) { this.n = n; }
        /** The last handle has gone (the convention every implementation follows). Done when the module has dropped it: a close waits for that (`Principal.close`). */
        drop(): Promise<unknown> { return call(SERVED.DROP, this.n, OK.payload); }
      };
      (methodsOf(type) ?? []).forEach((f, index) => {
        Object.defineProperty(cls!.prototype, f.js, {
          async value(this: { n: number }, ...values: unknown[]) {
            const w = new Writer();
            const caller = values.pop() as Caller;
            const n = number();
            writeCaller(w, n, caller);
            f.params.forEach((t, i) => encode(t, values[i], w, sink));
            const answer = call(index, this.n, w.finish());
            // A signal for the caller, or its giving the call up, ends the wait the module's method is in, as in the kernel's worker.
            const forget = caller.onInterrupt(() => void call(SERVED.INTERRUPT, n, OK.payload));
            const reply = await answer;
            forget();
            // (The module has gone: its objects are revoked by now, and dispatch says so.)
            if (!reply) return undefined;
            if (reply.status !== "ok") throw new Answered(reply);
            return f.result ? decode(f.result, new Reader(reply.payload), source) : undefined;
          },
        });
      });
      this.#classes.set(type, cls);
    }
    return new cls(n);
  }

  /** The processor time the worker says it has spent answering calls, in microseconds (serve.ts: a lower bound, as the kernel's own is). */
  cpu(): number {
    const word = Atomics.load(this.#header, CPU_WORD);
    const more = (word - this.#cpuWord) | 0;
    if (more > 0) { this.#cpu += more; this.#cpuWord = word; }
    return this.#cpu;
  }

  /** One call to the module. Null, at once, if it has gone or goes before answering. */
  #call(method: number, object: number, args: Uint8Array): Promise<Reply | null> {
    if (this.#dead) return Promise.resolve(null);
    return new Promise((done) => {
      this.#waiting.add(done);
      void this.#conn.callAsync(method, object, args).then((reply) => { if (this.#waiting.delete(done)) done(reply); });
    });
  }

  /**
   * The module is asked, once in every `hungMs`, to say that it is there: a call it answers as
   * soon as its worker next takes one, however many of its methods are, quite properly, waiting
   * for something. It has hung (its worker is in a loop, or stopped in a blocking call) when
   * HUNG_ASKS questions in a row have each gone a whole period unanswered. A period counts only
   * if this worker's own timer came on time: when the kernel itself was held up, or the whole
   * machine was, nothing has been learnt about the module (and its answer may be lying unread
   * behind the timer), so the count begins again. Being wrong costs every program Services
   * started, so the limit is generous. One timer. It is asked whether or not any call waits on
   * it: a module may hang in work nobody called it for (a service's icon was clicked).
   */
  #watchdog(missed = 0): void {
    if (this.#watch !== undefined || this.#dead) return;
    const period = this.#limits.hungMs;
    const asked = performance.now();
    let there = false;
    void this.#conn.callAsync(SERVED.PING, 0, OK.payload).then(() => { there = true; });
    this.#watch = setTimeout(() => {
      this.#watch = undefined;
      const late = performance.now() - asked - period > period / 2;
      const now = there || late ? 0 : missed + 1;
      if (now >= HUNG_ASKS) this.#fail(`took no call for ${HUNG_ASKS * period} ms`);
      else this.#watchdog(now);
    }, period);
    (this.#watch as { unref?: () => void }).unref?.();
  }

  #fail(why: string): void {
    if (this.#dead) return;
    this.#refuse(new Error(why));
    this.onDeath?.(why);
    this.stop();
  }

  /** Ends the worker and lets go every call waiting on it. */
  stop(): void {
    this.#dead = true;
    this.#unheard?.();
    this.#refuse(new Error("stopped"));
    clearTimeout(this.#watch);
    this.#endpoint.stop();
    this.#worker.terminate();
    for (const done of [...this.#waiting]) done(null);
    this.#waiting.clear();
    this.#principal.dead = true;
  }
}
