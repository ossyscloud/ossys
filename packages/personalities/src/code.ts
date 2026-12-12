// Code a program generates while it runs (packages/c/include/ossys/code.h): a translator, an interpreter's
// compiler, a regular-expression engine. The program hands over a WebAssembly module's bytes; it is compiled and
// instantiated in this worker against the program's own memory and function table, and each function it exports is
// put in the table, where the program calls it through a function pointer as any of its own. Nothing of the host is
// reachable from such a module: it may import only
//   env.memory               the program's memory
//   env.table                the program's function table
//   env.<name>               a global the program exports (__stack_pointer, __asyncify_state, ...)
//   fn.<i>                   the program's function at table index funcs[i] (the program's own code, not loaded code)
// and export only functions. The imports (ossys.code_*):
//   code_load(bytes, len, funcs, n) -> the table index of the first export (the rest follow in export order), or -errno
//   code_unload(first) -> 0, or -errno: the slots are emptied and used again by later loads
//   code_error(buf, len) -> what went wrong with the last load, as text
// Loaded code is the calling thread's: each thread has its own instance of the program and so its own table, and an
// index means nothing in another thread. A forked child has the forking thread's code again, at the same indices;
// exec ends it; a process holding any is not frozen. The program must be linked with a table that can grow
// (`ossys-cc -ossys-jit`).

const ENOMEM = 12, EINVAL = 22, ENOSYS = 38;
/** At most this many modules loaded at once, and this many bytes of them, a thread: a runaway generator stops there. */
export const CODE_LIMITS = { modules: 65536, bytes: 512 << 20 };

interface Run { module: WebAssembly.Module; funcs: number[]; count: number; size: number; seq: number }
/** What a forked child loads again: each module, at its first index, with the table indices it was given, in the order loaded. */
export type SavedCode = [first: number, module: WebAssembly.Module, funcs: number[], size: number][];

export interface CodeHost {
  table(): WebAssembly.Table;
  memory(): WebAssembly.Memory;
  exports(): WebAssembly.Exports;
  bytes(at: number, len: number): Uint8Array;
}

export class LoadedCode {
  readonly #h: CodeHost;
  /** The modules loaded, by the table index of their first function. */
  readonly #runs = new Map<number, Run>();
  /** Every table index loaded code occupies (a module may not import loaded code: a child could not bind it again). */
  readonly #slots = new Set<number>();
  /** Runs of empty slots left by unloads, by length. */
  readonly #free = new Map<number, number[]>();
  #bytes = 0;
  #seq = 0;
  error = "";

  constructor(h: CodeHost) { this.#h = h; }

  /** Whether any code is loaded. */
  get live(): boolean { return this.#runs.size > 0; }

  imports(): Record<string, (...a: number[]) => number> {
    return {
      code_load: (bytes, len, funcs, n) => this.load(this.#h.bytes(bytes >>> 0, len >>> 0).slice(), this.#indices(funcs >>> 0, n >>> 0)),
      code_unload: (first) => this.unload(first >>> 0),
    };
  }

  #indices(at: number, n: number): number[] {
    const v = new DataView(this.#h.memory().buffer, at, n * 4);
    return Array.from({ length: n }, (_, i) => v.getUint32(i * 4, true));
  }

  #fail(errno: number, why: string): number { this.error = why; return -errno; }

  load(code: Uint8Array<ArrayBuffer>, funcs: number[]): number {
    if (this.#runs.size >= CODE_LIMITS.modules) return this.#fail(ENOMEM, `more than ${CODE_LIMITS.modules} modules loaded at once`);
    if (this.#bytes + code.length > CODE_LIMITS.bytes) return this.#fail(ENOMEM, `more than ${CODE_LIMITS.bytes >> 20} MiB of modules loaded at once`);
    let module: WebAssembly.Module;
    try { module = new WebAssembly.Module(code); } catch (e) { return this.#fail(EINVAL, `not a module: ${(e as Error).message}`); }
    const table = this.#h.table();
    for (const i of WebAssembly.Module.imports(module)) {
      const ok = i.module === "fn" ? i.kind === "function" && /^(0|[1-9]\d*)$/.test(i.name) && Number(i.name) < funcs.length
        : i.module === "env" && (i.name === "memory" ? i.kind === "memory" : i.name === "table" ? i.kind === "table" : i.kind === "global" && this.#h.exports()[i.name] instanceof WebAssembly.Global);
      if (!ok) return this.#fail(EINVAL, `it imports ${i.module}.${i.name} (${i.kind}): only env.memory, env.table, the program's exported globals and fn.0 to fn.${funcs.length - 1} may be imported`);
    }
    const exports = WebAssembly.Module.exports(module);
    const bad = exports.find((e) => e.kind !== "function");
    if (bad || !exports.length) return this.#fail(EINVAL, bad ? `it exports ${bad.kind} ${bad.name}: only functions may be` : "it exports no function");
    for (const [i, f] of funcs.entries()) {
      if (this.#slots.has(f)) return this.#fail(EINVAL, `fn.${i}: table index ${f} is loaded code, not the program's own`);
    }
    let first: number;
    try {
      const instance = this.#instantiate(module, funcs);
      const fns = exports.map((e) => instance.exports[e.name]);
      first = this.#place(fns.length);
      fns.forEach((f, k) => { table.set(first + k, f as never); this.#slots.add(first + k); });
    } catch (e) {
      return this.#fail(e instanceof RangeError ? ENOSYS : EINVAL, e instanceof RangeError ? `the function table cannot grow (link with ossys-cc -ossys-jit): ${e.message}` : (e as Error).message);
    }
    this.#runs.set(first, { module, funcs, count: exports.length, size: code.length, seq: this.#seq++ });
    this.#bytes += code.length;
    return first;
  }

  #instantiate(module: WebAssembly.Module, funcs: number[]): WebAssembly.Instance {
    const table = this.#h.table(), x = this.#h.exports();
    const env: Record<string, unknown> = {}, fn: Record<string, unknown> = {};
    for (const i of WebAssembly.Module.imports(module)) {
      if (i.module === "fn") {
        const f = table.get(funcs[Number(i.name)]!);
        if (typeof f !== "function") throw new Error(`fn.${i.name}: no function at table index ${funcs[Number(i.name)]}`);
        fn[i.name] = f;
      } else env[i.name] = i.name === "memory" ? this.#h.memory() : i.name === "table" ? table : x[i.name];
    }
    return new WebAssembly.Instance(module, { env, fn } as WebAssembly.Imports);
  }

  /** `n` free slots in a row: a run an unload left, of that length, or new ones at the table's end. */
  #place(n: number): number {
    const free = this.#free.get(n);
    if (free?.length) return free.pop()!;
    return this.#h.table().grow(n);
  }

  unload(first: number): number {
    const run = this.#runs.get(first);
    if (!run) return this.#fail(EINVAL, `nothing loaded at table index ${first}`);
    const table = this.#h.table();
    for (let k = 0; k < run.count; k++) { table.set(first + k, null as never); this.#slots.delete(first + k); }
    this.#runs.delete(first);
    this.#bytes -= run.size;
    const free = this.#free.get(run.count) ?? [];
    free.push(first);
    this.#free.set(run.count, free);
    return 0;
  }

  save(): SavedCode {
    return [...this.#runs].sort((a, b) => a[1].seq - b[1].seq).map(([first, r]) => [first, r.module, r.funcs, r.size]);
  }

  /** In a forked child, after the libraries: the parent's code again, at the same indices (its memory is the parent's copy). */
  restore(saved: SavedCode): void {
    const table = this.#h.table();
    for (const [first, module, funcs, size] of saved) {
      const fns = WebAssembly.Module.exports(module).map((e) => e.name);
      if (table.length < first + fns.length) table.grow(first + fns.length - table.length);
      const instance = this.#instantiate(module, funcs);
      fns.forEach((name, k) => { table.set(first + k, instance.exports[name] as never); this.#slots.add(first + k); });
      this.#runs.set(first, { module, funcs, count: fns.length, size, seq: this.#seq++ });
      this.#bytes += size;
    }
  }
}
