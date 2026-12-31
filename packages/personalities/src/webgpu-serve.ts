// The helper that owns a process's GPU device (webgpu.ts says why it is a worker of its own, and what the ring is).
// It is given the program's memory and a small block once; the program then introduces its ring, and after that the
// helper is driven only by the words in it: it sleeps on BELL (Atomics.waitAsync, so its event loop runs and WebGPU's
// promises settle), does what is asked in order, and answers in words. Here and not in webgpu-worker.ts so that the
// tests can run it in Node on a GPU of their own.
//
// What is checked here: that a command lies in the ring, that what it points at lies in the program's memory, that the
// objects it names are of the kind it needs, and how much memory the program has on the GPU. What the numbers mean
// (sizes, offsets, usages, the shader's text) is the browser's to check, and it does: an error is passed on in its
// words. A ring that makes no sense ends the service; the program is told that there is no helper any more.
import { ABOUT, ANSWER, CTL, DO, EVENT, FEATURES, G, LANGUAGE, LIMITS, OP, TIMES } from "./webgpu.ts";
import type { Times } from "./webgpu-times.ts";

/** The most memory a program may have in buffers on the GPU: more than its own 4 GiB, since what is there need never be in it (ADR 0197). The card, or the computer whose memory it shares, may have less. */
export const MOST_BYTES = 16 * 2 ** 30;
/** Data on its way to the GPU at once (the browser keeps a copy until the GPU has taken it). */
const PACE = 32 * 2 ** 20;
const ADAPTER_MS = 10_000, DEVICE_MS = 30_000;
/** webgpu.h's numbers for how requests end, and for errors. */
const ENDED = { OK: 1, ADAPTER_UNAVAILABLE: 3, FAILED: 3 } as const;
const KIND = { VALIDATION: 2, OUT_OF_MEMORY: 3, INTERNAL: 4, UNKNOWN: 5 } as const;
const LOST = { UNKNOWN: 1, DESTROYED: 2 } as const;

interface Kinds { adapter: GPUAdapter; device: GPUDevice; buffer: GPUBuffer; shader: GPUShaderModule; pipeline: GPUComputePipeline; layout: GPUBindGroupLayout; group: GPUBindGroup }
interface Held { kind: keyof Kinds; it: Kinds[keyof Kinds]; device: number; /** A buffer's bytes, until it is destroyed. */ bytes: number }
/** The program's ring makes no sense. */
class Senseless extends Error {}

export interface Host {
  ctl: SharedArrayBuffer;
  memory: { readonly buffer: ArrayBufferLike };
  gpu: GPU;
  /** Firefox before 164 looks for finished work every 100 ms, Chrome every one or two, but at once at a submission: empty ones are made while something is waited for. */
  poke?: Poke | undefined;
  mostBytes?: number;
}

export async function serve({ ctl, memory, gpu, poke, mostBytes = MOST_BYTES }: Host): Promise<void> {
  const c = new Int32Array(ctl);
  for (let asked = 0; ;) {
    const waited = Atomics.waitAsync(c, CTL.ASKED, asked);
    if (waited.async) await waited.value;
    asked = Atomics.load(c, CTL.ASKED);
    const at = c[CTL.RING]! >>> 0, size = c[CTL.WORDS]! >>> 0;
    // (A ring is taken once: a program has one.)
    const ok = at !== 0 && at % 4 === 0 && size >= 1024 && size <= 1 << 24 && (size & (size - 1)) === 0 && at + (G.RING + size) * 4 <= memory.buffer.byteLength;
    c[CTL.RESULT] = ok ? 0 : -22;
    const server = ok ? new Server(memory, gpu, at, size, poke, mostBytes) : null;
    server?.start();
    Atomics.store(c, CTL.TAKEN, asked);
    Atomics.notify(c, CTL.TAKEN);
    if (!server) continue;
    try { await server.run(); } catch (e) {
      if (!(e instanceof Senseless)) console.warn(`webgpu: ${String(e)}`);
      Atomics.store(c, CTL.ALIVE, -1);
      server.end(`the request made no sense (${e instanceof Error ? e.message : String(e)})`);
    }
    return;
  }
}

/** How the browser is asked whether the card has finished, where it does not say so by itself at once (`#settle`). */
type Poke = "without rest" | "at rest between";
/** How long a wait is asked after (`#settle`), and how much longer than it should a pause may last (milliseconds). */
const ASKS_MS = 64, COARSE_MS = 2;

class Server {
  readonly #memory: Host["memory"];
  readonly #gpu: GPU;
  readonly #poke: Poke | undefined;
  readonly #most: number;
  readonly #size: number;
  /** The ring, from its first word. (A shared memory's words stay where they are when it grows.) */
  readonly #w: Int32Array;
  readonly #held = new Map<number, Held>();
  #u8: Uint8Array;
  #used = 0;
  #written = 0;
  /** Whether the browser reads writeBuffer's data from shared memory itself. */
  #shared = true;
  /** The command being done: its words, and where the reading of them is. */
  #c = new Uint32Array(0);
  #i = 0;
  readonly #pause = new Int32Array(new SharedArrayBuffer(4));
  /** Pauses in a row that lasted much longer than they were to; and whether pausing was given up for that. */
  #slow = 0;
  #coarse = false;
  /** A measurement, where the program asked for one. */
  #times: Times | null = null;

  constructor(memory: Host["memory"], gpu: GPU, at: number, size: number, poke: Poke | undefined, most: number) {
    this.#memory = memory; this.#gpu = gpu; this.#size = size; this.#poke = poke; this.#most = most;
    this.#w = new Int32Array(memory.buffer, at, G.RING + size);
    this.#u8 = new Uint8Array(memory.buffer);
  }

  start(): void {
    let bits = 0;
    const has = this.#gpu.wgslLanguageFeatures as ReadonlySet<string> | undefined;
    LANGUAGE.forEach((name, i) => { if (has?.has(name)) bits |= 1 << i; });
    Atomics.store(this.#w, G.LANGUAGE, bits);
  }

  async run(): Promise<never> {
    const w = this.#w;
    let turned = performance.now();
    for (;;) {
      const bell = Atomics.load(w, G.BELL);
      Atomics.store(w, G.SEEN, bell);
      let head = Atomics.load(w, G.HEAD), told = head;
      for (;;) {
        const waiting = (Atomics.load(w, G.TAIL) - head) >>> 0;
        if (waiting === 0) break;
        const at = head & (this.#size - 1), first = w[G.RING + at]!, length = first >>> 8;
        if (length === 0 || length > waiting || at + length > this.#size) throw new Senseless("a command outside its ring");
        if ((first & 255) !== OP.PAD) {
          // (Copied out first: the program's other threads may write there meanwhile.)
          this.#c = new Uint32Array(w.slice(G.RING + at, G.RING + at + length).buffer);
          const more = this.#times ? this.#timed(this.#times, first & 255) : this.#do(first & 255, 1);
          if (more) await more;
        }
        head = (head + length) | 0;
        Atomics.store(w, G.HEAD, head);
        if (((head - told) >>> 0) > this.#size / 4) { told = head; Atomics.notify(w, G.HEAD); }
        // (A program that never stops asking would otherwise keep WebGPU's answers from this worker's event loop.)
        if (performance.now() - turned > 8) { await turn(); turned = performance.now(); }
      }
      Atomics.notify(w, G.HEAD);
      const waited = Atomics.waitAsync(w, G.BELL, bell);
      if (waited.async) { await waited.value; turned = performance.now(); this.#times?.add(TIMES.WAKES, 1); }
    }
  }
  /** `#do`, timed. */
  #timed(t: Times, op: number): Promise<void> | void {
    const from = performance.now(), length = this.#c.length, more = this.#do(op, 1), took = performance.now() - from;
    if (op === OP.TIMES_READ) return more;
    t.add(TIMES.BUSY, took); t.add(TIMES.COMMANDS, 1); t.add(TIMES.RING_BYTES, length * 4);
    if (op === OP.SUBMIT) t.add(TIMES.REPLAY, took);
    else if (op === OP.BIND_GROUP) { t.add(TIMES.GROUPS, took); t.add(TIMES.GROUPS_MADE, 1); } else if (op === OP.WRITE) { t.add(TIMES.WRITING, took); t.add(TIMES.WRITES, 1); t.add(TIMES.WRITE_BYTES, length * 4 - 24); }
    return more;
  }

  /** The service is over: everything is let go, and whoever waits looks again. */
  end(why: string): void {
    for (const h of this.#held.values()) if (h.kind === "device") (h.it as GPUDevice).destroy();
    this.#held.clear();
    this.#event(G.LOST, 0, LOST.UNKNOWN, why);
    Atomics.notify(this.#w, G.HEAD);
  }

  // ---- The command's words, the program's memory, and its objects ----

  #next(): number {
    if (this.#i >= this.#c.length) throw new Senseless("a command shorter than it should be");
    return this.#c[this.#i++]!;
  }
  #wide(): number { const low = this.#next(); return low + this.#next() * 2 ** 32; }
  /** Bytes in the command itself, padded to a whole word: a length, then they. */
  #bytes(): Uint8Array<ArrayBuffer> {
    const length = this.#next(), words = Math.ceil(length / 4);
    if (this.#i + words > this.#c.length) throw new Senseless("a command shorter than it should be");
    const from = this.#c.byteOffset + this.#i * 4;
    this.#i += words;
    return new Uint8Array(this.#c.buffer as ArrayBuffer, from, length);
  }
  #text(): string { return utf8.decode(this.#bytes()); }
  /** A part of the program's memory, which it must lie in. */
  #part(at: number, length: number): Uint8Array {
    if (at + length > this.#u8.length) this.#u8 = new Uint8Array(this.#memory.buffer);
    if (at === 0 || at + length > this.#u8.length) throw new Senseless("an address outside the program's memory");
    return this.#u8.subarray(at, at + length);
  }
  /** Words of the program's that are written to when an answer comes: looked at when it is asked for. */
  #words(at: number, count: number): Int32Array {
    if (at % 4 !== 0) throw new Senseless("an answer's address that is not a word's");
    const p = this.#part(at, count * 4);
    return new Int32Array(p.buffer, p.byteOffset, count);
  }
  #get<K extends keyof Kinds>(kind: K, id: number): Kinds[K] {
    const h = this.#held.get(id);
    if (h?.kind !== kind) throw new Error(`there is no such ${kind} (it was not made, or it has gone)`);
    return h.it as Kinds[K];
  }
  #keep<K extends keyof Kinds>(id: number, kind: K, device: number, it: Kinds[K], bytes = 0): void {
    if (id === 0 || this.#held.has(id)) throw new Senseless("a new object with another's number");
    this.#held.set(id, { kind, it, device, bytes });
  }
  #letGo(id: number, h: Held): void {
    this.#held.delete(id);
    this.#used -= h.bytes;
    if (h.kind === "buffer") (h.it as GPUBuffer).destroy();
    if (h.kind !== "device") return;
    for (const [i, o] of this.#held) if (o.device === id) this.#letGo(i, o);
    (h.it as GPUDevice).destroy();
  }

  // ---- Answers ----

  #event(at: number, device: number, kind: number, message: string): void {
    const w = this.#w;
    // (The first is the one that says what went wrong: what follows from it is dropped until the program has read it.)
    if (Atomics.load(w, at + EVENT.STATE) === 0) {
      const text = utf8.encode(message).subarray(0, EVENT.MOST);
      new Uint8Array(w.buffer, w.byteOffset + (at + EVENT.TEXT) * 4, EVENT.MOST).set(text);
      w[at + EVENT.DEVICE] = device; w[at + EVENT.KIND] = kind; w[at + EVENT.LENGTH] = text.length;
      Atomics.store(w, at + EVENT.STATE, 1);
    }
    this.#answered();
  }
  #answered(): void { Atomics.add(this.#w, G.EVENTS, 1); Atomics.notify(this.#w, G.EVENTS); }
  #answer(to: Int32Array, status: number, message = "", value = 0): void {
    const text = utf8.encode(message).subarray(0, ANSWER.MOST);
    new Uint8Array(to.buffer, to.byteOffset + ANSWER.TEXT * 4, ANSWER.MOST).set(text);
    to[ANSWER.STATUS] = status; to[ANSWER.VALUE] = value; to[ANSWER.LENGTH] = text.length;
    Atomics.store(to, ANSWER.DONE, 1);
    this.#answered();
  }
  #about(to: Int32Array, limits: GPUSupportedLimits, features: ReadonlySet<string>, info: GPUAdapterInfo | undefined): void {
    LIMITS.forEach((name, i) => {
      const v = Number((limits as unknown as Record<string, number | undefined>)[name] ?? 0);
      to[ABOUT.LIMITS + i * 2] = v % 2 ** 32 | 0; to[ABOUT.LIMITS + i * 2 + 1] = Math.floor(v / 2 ** 32) | 0;
    });
    let bits = 0;
    FEATURES.forEach((name, i) => { if (features.has(name)) bits |= 1 << i; });
    to[ABOUT.FEATURES] = bits;
    to[ABOUT.FLAGS] = info?.isFallbackAdapter ? 1 : 0;
    to[ABOUT.SUBGROUP_MIN] = info?.subgroupMinSize ?? 0; to[ABOUT.SUBGROUP_MAX] = info?.subgroupMaxSize ?? 0;
    [info?.vendor, info?.architecture, info?.device, info?.description, browser()].forEach((said, i) => {
      const at = ABOUT.TEXTS + i * ABOUT.TEXT_WORDS, text = utf8.encode(said ?? "").subarray(0, (ABOUT.TEXT_WORDS - 1) * 4);
      to[at] = text.length;
      new Uint8Array(to.buffer, to.byteOffset + (at + 1) * 4, text.length).set(text);
    });
  }
  /** What the browser promised, for a caller that waits: with empty submissions meanwhile, since that is what makes the browser look
   * whether the card has finished. (Firefox looks ten times a second otherwise. Chrome's GPU process looks every one or two
   * milliseconds, and after every command it is sent: asked a few times a millisecond, at rest between, the answer comes some two
   * milliseconds sooner, which a model that writes word by word waits for several times a word; asked without rest it comes far later.) */
  async #settle<T>(promise: Promise<T>, device: GPUDevice): Promise<T> {
    let done = false;
    const mark = () => { done = true; };
    promise.then(mark, mark);
    if (!this.#poke) return promise;
    if (this.#poke === "at rest between") {
      for (const since = performance.now(); !done && !this.#coarse;) {
        this.#times?.add(TIMES.ASKED, 1);
        device.queue.submit([]);
        await turn();
        // (By the pause: a timer of a worker's is four milliseconds at the least. For a long wait what is saved is nothing.)
        const now = performance.now();
        if (done || now - since > ASKS_MS) break;
        Atomics.wait(this.#pause, 0, 0, Math.max(0.2, (now - since) / 32));
        if (performance.now() - now > (now - since) / 32 + COARSE_MS) this.#slow++; else this.#slow = 0;
        // (A system whose shortest pause is many milliseconds: the answers would wait behind the pauses.)
        if (this.#slow >= 8) this.#coarse = true;
      }
      return promise;
    }
    // (Close together at first, for what takes a millisecond; then by the clock, so that a long wait does not take a processor.)
    for (const since = performance.now(); !done;) {
      device.queue.submit([]);
      if (performance.now() - since < 8) await turn(); else await new Promise((r) => setTimeout(r, 1));
    }
    return promise;
  }

  // ---- The commands ----

  #do(op: number, from: number): Promise<void> | void {
    this.#i = from;
    let device = 0;
    try {
      switch (op) {
        case OP.ADAPTER: { const id = this.#next(), to = this.#words(this.#next(), ANSWER.WORDS), about = this.#words(this.#next(), ABOUT.WORDS); void this.#adapter(id, to, about, this.#next()); return; }
        case OP.DEVICE: return this.#device();
        case OP.BUFFER: {
          device = this.#next();
          const d = this.#get("device", device), id = this.#next(), usage = this.#next(), size = this.#wide(), label = this.#text();
          if (this.#used + size > this.#most) {
            this.#event(G.ERROR, device, KIND.OUT_OF_MEMORY, `a buffer of ${mb(size)} for "${label}": the program has ${mb(this.#used)} on the graphics card already, and OSSys lets a program have ${mb(this.#most)}`);
            return;
          }
          this.#keep(id, "buffer", device, d.createBuffer({ size, usage, label }), size);
          this.#used += size;
          return;
        }
        case OP.WRITE: {
          device = this.#next();
          const d = this.#get("device", device), b = this.#get("buffer", this.#next()), offset = this.#wide();
          d.queue.writeBuffer(b, offset, this.#bytes());
          return;
        }
        case OP.WRITE_FROM: {
          device = this.#next();
          return this.#writeFrom(device, this.#get("device", device), this.#get("buffer", this.#next()), this.#wide(), this.#next(), this.#next());
        }
        case OP.SHADER: {
          device = this.#next();
          const d = this.#get("device", device), id = this.#next(), code = utf8.decode(this.#part(this.#next(), this.#next()).slice());
          this.#keep(id, "shader", device, d.createShaderModule({ code, label: this.#text() }));
          return;
        }
        case OP.PIPELINE: {
          device = this.#next();
          const d = this.#get("device", device), id = this.#next(), module = this.#get("shader", this.#next()), entryPoint = this.#text(), constants: Record<string, number> = {};
          for (let n = this.#next(); n > 0; n--) { const v = new Float64Array(new Uint32Array([this.#next(), this.#next()]).buffer)[0]!; constants[this.#text()] = v; }
          this.#keep(id, "pipeline", device, d.createComputePipeline({ layout: "auto", label: this.#text(), compute: { module, constants, ...(entryPoint ? { entryPoint } : {}) } }));
          return;
        }
        case OP.LAYOUT_OF: {
          const pipeline = this.#next(), index = this.#next(), id = this.#next();
          device = this.#held.get(pipeline)?.device ?? 0;
          this.#keep(id, "layout", device, this.#get("pipeline", pipeline).getBindGroupLayout(index));
          return;
        }
        case OP.BIND_GROUP: {
          device = this.#next();
          const d = this.#get("device", device), id = this.#next(), layout = this.#get("layout", this.#next()), entries: GPUBindGroupEntry[] = [];
          for (let n = this.#next(); n > 0; n--) {
            const binding = this.#next(), buffer = this.#get("buffer", this.#next()), offset = this.#wide(), low = this.#next(), high = this.#next();
            entries.push({ binding, resource: { buffer, offset, ...(low === WHOLE && high === WHOLE ? {} : { size: low + high * 2 ** 32 }) } });
          }
          this.#keep(id, "group", device, d.createBindGroup({ layout, entries }));
          return;
        }
        case OP.SUBMIT: { device = this.#next(); this.#submit(this.#get("device", device)); return; }
        case OP.READ: return this.#read();
        case OP.WORK_DONE: {
          device = this.#next();
          const to = this.#words(this.#next(), ANSWER.WORDS), d = this.#held.get(device);
          if (d?.kind !== "device") { this.#answer(to, ENDED.FAILED, "there is no such device"); return; }
          const from = performance.now();
          this.#settle((d.it as GPUDevice).queue.onSubmittedWorkDone(), d.it as GPUDevice).then(() => { this.#waited(from); this.#answer(to, ENDED.OK); }, (e: unknown) => this.#answer(to, ENDED.FAILED, said(e)));
          return;
        }
        case OP.DESTROY: {
          const h = this.#held.get(this.#next());
          if (h?.kind === "buffer") { (h.it as GPUBuffer).destroy(); this.#used -= h.bytes; h.bytes = 0; } else if (h?.kind === "device") (h.it as GPUDevice).destroy();
          return;
        }
        case OP.RELEASE: { const id = this.#next(), h = this.#held.get(id); if (h) this.#letGo(id, h); return; }
        case OP.INDIRECT: {
          const at = this.#next(), count = this.#next(), words = this.#words(at, count);
          this.#c = new Uint32Array(words.slice().buffer);
          const inner = this.#next() & 255;
          if (inner === OP.INDIRECT) throw new Senseless("a command within a command within a command");
          return this.#do(inner, 1);
        }
        case OP.TIMES: {
          const at = this.#next();
          if (at % 8 !== 0) throw new Senseless("an address that is not a double's");
          this.#part(at, TIMES.HELPER_END * 8);
          return import("./webgpu-times.ts").then((m) => { this.#times = new m.Times(this.#memory.buffer, at); });
        }
        case OP.TIMES_READ: {
          const text = this.#part(this.#next(), this.#next()), apart = this.#next() === 1, device = [...this.#held.values()].find((h) => h.kind === "device");
          return this.#times?.read(device ? device.it as GPUDevice : null, text, apart);
        }
        default: throw new Senseless(`no command has the number ${op}`);
      }
    } catch (e) {
      if (e instanceof Senseless) throw e;
      this.#event(G.ERROR, device, KIND.VALIDATION, said(e));
    }
  }

  async #adapter(id: number, to: Int32Array, about: Int32Array, flags: number): Promise<void> {
    try {
      const adapter = await within(this.#gpu.requestAdapter({ ...(flags & 3 ? { powerPreference: flags & 1 ? "low-power" : "high-performance" } : {}), ...(flags & 8 ? { forceFallbackAdapter: true } : {}) }), ADAPTER_MS);
      if (adapter === undefined) { this.#answer(to, ENDED.ADAPTER_UNAVAILABLE, `the browser did not say within ${ADAPTER_MS / 1000} seconds whether it has a graphics card to offer`); return; }
      if (!adapter) { this.#answer(to, ENDED.ADAPTER_UNAVAILABLE, "the browser offers no graphics card here"); return; }
      const info = adapter.info as GPUAdapterInfo | undefined;
      if (info?.isFallbackAdapter && !(flags & 4)) { this.#answer(to, ENDED.ADAPTER_UNAVAILABLE, "the browser offers only a graphics card imitated in software, which is slower than the processor used directly"); return; }
      this.#keep(id, "adapter", 0, adapter);
      this.#about(about, adapter.limits, adapter.features as ReadonlySet<string>, info);
      this.#answer(to, ENDED.OK);
    } catch (e) { this.#answer(to, ENDED.ADAPTER_UNAVAILABLE, said(e)); }
  }

  #device(): void {
    const from = this.#next(), id = this.#next(), to = this.#words(this.#next(), ANSWER.WORDS), about = this.#words(this.#next(), ABOUT.WORDS), wanted = this.#next(), label = this.#text();
    const requiredLimits: Record<string, number> = {}, requiredFeatures = FEATURES.filter((_, i) => wanted & (1 << i)) as unknown as GPUFeatureName[];
    const held = this.#held.get(from), adapter = held?.kind === "adapter" ? held.it as GPUAdapter : null;
    for (let n = this.#next(); n > 0; n--) {
      const name = LIMITS[this.#next()], value = this.#wide();
      // (A limit this browser does not know yet is not asked for.)
      if (name && adapter && (adapter.limits as unknown as Record<string, unknown>)[name] !== undefined) requiredLimits[name] = value;
    }
    if (!adapter) { this.#answer(to, ENDED.FAILED, "there is no such adapter"); return; }
    if (this.#times && adapter.features.has("timestamp-query")) requiredFeatures.push("timestamp-query");
    void (async () => {
      try {
        const d = await within(adapter.requestDevice({ label, requiredFeatures, requiredLimits }), DEVICE_MS);
        if (!d) { this.#answer(to, ENDED.FAILED, `the browser did not give the graphics card within ${DEVICE_MS / 1000} seconds`); return; }
        this.#keep(id, "device", 0, d);
        d.addEventListener("uncapturederror", (e) => {
          e.preventDefault();
          const what = e.error.constructor.name;
          this.#event(G.ERROR, id, what === "GPUOutOfMemoryError" ? KIND.OUT_OF_MEMORY : what === "GPUInternalError" ? KIND.INTERNAL : what === "GPUValidationError" ? KIND.VALIDATION : KIND.UNKNOWN, e.error.message);
        });
        void d.lost.then((i) => this.#event(G.LOST, id, i.reason === "destroyed" ? LOST.DESTROYED : LOST.UNKNOWN, i.message || "the browser took the graphics card back"));
        this.#about(about, d.limits, d.features as ReadonlySet<string>, undefined);
        this.#answer(to, ENDED.OK);
      } catch (e) { this.#answer(to, ENDED.FAILED, said(e)); }
    })();
  }

  /** Data straight from the program's memory, a part at a time, each waited for when much is on its way. */
  async #writeFrom(id: number, d: GPUDevice, b: GPUBuffer, offset: number, at: number, size: number): Promise<void> {
    const data = this.#part(at, size);
    try {
      for (let done = 0; done < size;) {
        const piece = data.subarray(done, Math.min(size, done + PACE));
        if (this.#shared) { try { d.queue.writeBuffer(b, offset + done, piece as Uint8Array<ArrayBuffer>); } catch (e) { if (!(e instanceof TypeError)) throw e; this.#shared = false; } }
        if (!this.#shared) d.queue.writeBuffer(b, offset + done, piece.slice());
        done += piece.length;
        this.#written += piece.length;
        if (this.#written >= PACE) { this.#written = 0; d.queue.submit([]); await this.#settle(d.queue.onSubmittedWorkDone(), d); }
      }
    } catch (e) { this.#event(G.ERROR, id, KIND.VALIDATION, said(e)); }
  }

  #waited(from: number): void { this.#times?.add(TIMES.WAITS, 1); this.#times?.add(TIMES.WAITED, performance.now() - from); }

  #submit(d: GPUDevice): void {
    const times = this.#times;
    if (times?.apart) { this.#submitApart(d, times); return; }
    const done: GPUCommandBuffer[] = [];
    let encoder: GPUCommandEncoder | null = null, pass: GPUComputePassEncoder | null = null;
    const commands = () => (encoder ??= d.createCommandEncoder());
    const inPass = () => { if (!pass) throw new Error("a compute pass's command outside a pass"); return pass; };
    while (this.#i < this.#c.length) {
      switch (this.#next()) {
        case DO.PASS: pass = commands().beginComputePass(times?.pass(d)); break;
        case DO.PIPELINE: inPass().setPipeline(this.#get("pipeline", this.#next())); break;
        case DO.BIND: {
          const index = this.#next(), group = this.#next(), n = this.#next();
          if (this.#i + n > this.#c.length) throw new Senseless("a command shorter than it should be");
          inPass().setBindGroup(index, group === 0 ? null : this.#get("group", group), Array.from(this.#c.subarray(this.#i, this.#i += n)));
          break;
        }
        case DO.DISPATCH: { const x = this.#next(), y = this.#next(); inPass().dispatchWorkgroups(x, y, this.#next()); times?.add(TIMES.DISPATCHES, 1); break; }
        case DO.END: inPass().end(); pass = null; break;
        case DO.COPY: { const from = this.#get("buffer", this.#next()), at = this.#wide(), to = this.#get("buffer", this.#next()), there = this.#wide(); commands().copyBufferToBuffer(from, at, to, there, this.#wide()); break; }
        case DO.CLEAR: { const b = this.#get("buffer", this.#next()), at = this.#wide(); commands().clearBuffer(b, at, this.#wide()); break; }
        case DO.FINISH: done.push(commands().finish()); encoder = null; pass = null; break;
        default: throw new Senseless("a submission with a command of no known number");
      }
    }
    if (!times) { d.queue.submit(done); return; }
    this.#send(d, times, done);
  }
  #send(d: GPUDevice, times: Times, done: GPUCommandBuffer[]): void {
    const from = performance.now();
    d.queue.submit(done);
    times.add(TIMES.SUBMITTING, performance.now() - from);
    times.add(TIMES.SUBMITS, 1);
    times.submitted(d);
  }
  /** A submission with each dispatch in a pass of its own, timed under its pipeline's name. */
  #submitApart(d: GPUDevice, times: Times): void {
    const done: GPUCommandBuffer[] = [];
    let encoder = d.createCommandEncoder(), pipeline: GPUComputePipeline | null = null;
    const groups = new Map<number, [GPUBindGroup, number[]]>();
    while (this.#i < this.#c.length) {
      switch (this.#next()) {
        case DO.PASS: case DO.END: break;
        case DO.PIPELINE: pipeline = this.#get("pipeline", this.#next()); break;
        case DO.BIND: { const index = this.#next(), group = this.#get("group", this.#next()), n = this.#next(); groups.set(index, [group, Array.from({ length: n }, () => this.#next())]); break; }
        case DO.DISPATCH: {
          const x = this.#next(), y = this.#next(), z = this.#next(), pass = encoder.beginComputePass(times.pass(d, pipeline!.label));
          pass.setPipeline(pipeline!);
          for (const [index, [group, offsets]] of groups) pass.setBindGroup(index, group, offsets);
          pass.dispatchWorkgroups(x, y, z);
          pass.end();
          times.add(TIMES.DISPATCHES, 1);
          break;
        }
        case DO.COPY: { const from = this.#get("buffer", this.#next()), at = this.#wide(), to = this.#get("buffer", this.#next()), there = this.#wide(); encoder.copyBufferToBuffer(from, at, to, there, this.#wide()); break; }
        case DO.CLEAR: { const b = this.#get("buffer", this.#next()), at = this.#wide(); encoder.clearBuffer(b, at, this.#wide()); break; }
        case DO.FINISH: done.push(encoder.finish()); encoder = d.createCommandEncoder(); break;
        default: throw new Senseless("a submission with a command of no known number");
      }
    }
    this.#send(d, times, done);
  }

  /** A buffer mapped, copied to where the program said, and given back to the GPU: the program reads its copy for as long as it likes. */
  #read(): void {
    const id = this.#next(), offset = this.#wide(), size = this.#next(), at = this.#next(), to = this.#words(this.#next(), ANSWER.WORDS), h = this.#held.get(id);
    this.#part(at, size);
    if (h?.kind !== "buffer") { this.#answer(to, ENDED.FAILED, "there is no such buffer"); return; }
    const b = h.it as GPUBuffer, d = this.#held.get(h.device)?.it as GPUDevice;
    const from = performance.now();
    this.#settle(b.mapAsync(1 /* GPUMapMode.READ */, offset, size), d).then(() => {
      this.#waited(from);
      const mapped = this.#times ? performance.now() : 0;
      this.#part(at, size).set(new Uint8Array(b.getMappedRange(offset, size)));
      b.unmap();
      if (this.#times) { this.#times.add(TIMES.COPYING, performance.now() - mapped); this.#times.add(TIMES.READ_BYTES, size); }
      this.#answer(to, ENDED.OK);
    }).catch((e: unknown) => this.#answer(to, ENDED.FAILED, said(e)));
  }
}

/** "Chrome 160", and " on Windows" there (the browser may give the slower of two cards): what a program that keeps what it measured of a card has to know as well. */
const browser = (): string => {
  const agent = (navigator as Partial<WorkerNavigator>).userAgent ?? "";
  const name = /(Firefox|Edg|Chrome|Safari)\/(\d+)/.exec(agent)?.slice(1).join(" ").replace("Edg", "Edge") ?? "";
  return name && agent.includes("Windows NT") ? `${name} on Windows` : name;
};
const WHOLE = 0xffffffff;
const utf8 = { encode: (s: string) => new TextEncoder().encode(s), decode: (b: Uint8Array) => new TextDecoder().decode(b) };
const said = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const mb = (bytes: number): string => `${Math.ceil(bytes / 2 ** 20).toLocaleString("en-GB")} MB`;
/** What was promised, or undefined if it has not come in time. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), ms); })]); } finally { clearTimeout(timer); }
}
/** The event loop's turn: what is waiting there is done first. */
let channel: MessageChannel | undefined;
const turns: (() => void)[] = [];
function turn(): Promise<void> {
  if (!channel) { channel = new MessageChannel(); channel.port1.onmessage = () => turns.shift()?.(); }
  return new Promise((resolve) => { turns.push(resolve); channel!.port2.postMessage(0); });
}
