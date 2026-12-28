// The loader for libraries, shared between personalities, not inside one. A library is a WebAssembly module
// built as position-independent code by `ossys-cc -dynamic -shared`, following the dynamic-linking convention
// clang and wasm-ld keep: a `dylink.0` section says how much memory and how many table slots it
// needs and which libraries it needs first; it imports the program's memory, function table and
// stack pointer, `__memory_base` and `__table_base` (where its data and its functions go), the
// functions it calls by name (`env.*`), and the addresses of data and functions it refers to through
// its global offset table (`GOT.mem.*`, `GOT.func.*`). The program it is loaded into was built with
// `ossys-cc -dynamic`: it exports every symbol it has, and its table can grow.
//
// One Linker per thread: each thread's worker has its own instance of the program, so its own
// table and globals, and its own instances of the libraries, on the one memory. A forked child or a
// new thread is given what the Linker has done (`save`) and does it again (`restore`) at the same
// addresses, without running any library's start-up code a second time. A thread that changes
// what is loaded while other threads run shares it (`share`, with the library's bytes, put in the
// program's memory) and the others do it again (`follow`) before the program can hand them a
// pointer into it; the personality decides when (posix.ts, "Dynamic linking").
import { builtByUs, checkModule, guardCalls } from "./foreign.ts";

/** What a library's `dylink.0` section says. */
export interface DylinkInfo {
  memorySize: number;
  memoryAlign: number;
  tableSize: number;
  tableAlign: number;
  needed: string[];
  /** Directories to look for what it needs in, before the system's (its RUNPATH; `$ORIGIN` is its own directory). */
  runpath: string[];
  /** Imports that may be left unresolved (weak symbols). */
  weak: Set<string>;
}

/** Reads a module's `dylink.0` section, or null if it has none (it is not a library). */
export function dylinkInfo(module: WebAssembly.Module): DylinkInfo | null {
  const section = WebAssembly.Module.customSections(module, "dylink.0")[0];
  if (!section) return null;
  const b = new Uint8Array(section);
  let at = 0;
  const leb = () => {
    let v = 0, shift = 0;
    for (;;) { const x = b[at++]!; v += (x & 0x7f) * 2 ** shift; shift += 7; if (!(x & 0x80)) return v; }
  };
  const str = () => { const n = leb(); const s = new TextDecoder().decode(b.subarray(at, at + n)); at += n; return s; };
  const info: DylinkInfo = { memorySize: 0, memoryAlign: 0, tableSize: 0, tableAlign: 0, needed: [], runpath: [], weak: new Set() };
  while (at < b.length) {
    const kind = b[at++]!, size = leb(), end = at + size;
    if (kind === 1) {
      info.memorySize = leb(); info.memoryAlign = leb(); info.tableSize = leb(); info.tableAlign = leb();
    } else if (kind === 2) {
      for (let n = leb(); n > 0; n--) info.needed.push(str());
    } else if (kind === 4) {
      // Import info: module, field, symbol flags (1: weak binding).
      for (let n = leb(); n > 0; n--) { const m = str(), f = str(), flags = leb(); if (flags & 1) info.weak.add(`${m}.${f}`); }
    } else if (kind === 5) {
      for (let n = leb(); n > 0; n--) info.runpath.push(str());
    }
    at = end;
  }
  return info;
}

/** What a Linker needs from its personality. */
export interface LinkerHost {
  memory: WebAssembly.Memory;
  /** The program's instance in this thread: its functions, data addresses, table, stack pointer and Asyncify globals. */
  program: WebAssembly.Exports;
  /** The import modules a library may name besides env and the GOT (the personality's own, "ossys"). */
  imports: Record<string, Record<string, unknown>>;
  /** `size` bytes of the program's memory, zeroed, aligned to at least `align`; a negative number if there are none. */
  alloc(size: number, align: number): number;
  /** The file a library's name leads to (a path, or a name looked for along the search path, after LD_LIBRARY_PATH in `runpath`), or an error message. */
  find(name: string, runpath: string[]): { path: string } | string;
  /** A library file's contents, or an error message. */
  read(path: string): Uint8Array | string;
  /** The program's own path, for dladdr. */
  programPath(): string;
  /** A fork, setjmp or longjmp is unwinding the stack through a library that cannot be suspended (foreign.ts): end the program, saying so. */
  unwound(path: string): void;
  /** Puts in table slot `index` this thread's function for the libffi closure at `closure` in the program's memory (owner -6); false if it cannot. */
  closure?(index: number, closure: number): boolean;
}

/** A library as fork and a new thread are given it. */
export interface SavedLibrary {
  path: string;
  /** Absent in a frozen process's record (it does not survive the snapshot's JSON): made again at the thaw (`restore`). */
  module?: WebAssembly.Module;
  /** The file's size as it was read, so that a thaw that reads it again knows it for the same. */
  size: number;
  /** Built by Emscripten: the functions it imports that guardCalls made calls to its own (rather than elsewhere's), to guard it again the same at a thaw. */
  direct?: string[];
  memoryBase: number;
  memorySize: number;
  tableBase: number;
  tableSize: number;
  global: boolean;
  /** The libraries it needed (indices), searched after it by dlsym on its handle. */
  deps: number[];
  /** Who gave each function it imports by name (-1: the program), and what its GOT imports were given ("mem.x", "func.x"), so that nothing is looked up again. */
  env: [string, number][];
  got: [string, number][];
  /** Its thread-local storage block in the thread that saved it (fork carries it over). */
  tls?: number;
  /** Built by Emscripten (Pyodide's wheels), not by ossys-cc: its imports are bound to the program's `__ossys_em_` versions where there are. */
  foreign: boolean;
  /** Where its bytes (as compiled) are in the program's memory, and how many, if it was loaded while other threads ran. */
  bytes?: [number, number];
}

export interface SavedLinker {
  libs: SavedLibrary[];
  /** Table slots the Linker filled with a function the program or a library exports: [index, owner (-1: the program; -5: the check of foreign.ts for the library at path `name`; -6: a libffi closure, `name` the address of its record in the program's memory, "0" while it has none), name]. */
  slots: [number, number, string][];
}

/** What `share` gives the other threads: the libraries without their modules (their bytes are in memory), the slots, and the table's length. */
interface SharedLinker {
  table: number;
  libs: Omit<SavedLibrary, "module">[];
  slots: [number, number, string][];
}

interface Library { saved: SavedLibrary; exports: WebAssembly.Exports }

/** The handle dlopen(NULL) gives: the program and every library loaded RTLD_GLOBAL. A library's is its index + 2. */
const PROGRAM = 1;
const RTLD_GLOBAL = 0x100, RTLD_NOLOAD = 4;
/** Names a module exports for the linker's own use, never symbols another module or dlsym may find. */
const INTERNAL = /^(__wasm_(?!setjmp$|setjmp_test$|longjmp$|lpad_context$)|asyncify_|__asyncify_|__tls_|__ossys_dl_|__memory_base$|__table_base$|__stack_pointer$|__heap_base$|__heap_end$|__data_end$|__dso_handle$|__global_base$|__stack_low$|__stack_high$|__indirect_function_table$|memory$|_start$)/;
const i32 = (value: number, mutable = false) => new WebAssembly.Global({ value: "i32", mutable }, value);

export class Linker {
  readonly #h: LinkerHost;
  readonly #libs: Library[] = [];
  readonly #slots: [number, number, string][] = [];
  /** Function to table index, for every function the table holds: made when first needed. */
  #index: Map<unknown, number> | null = null;
  /** How many libraries' slots `#index` has. */
  #indexed = 0;
  /** Thread-local storage for this thread's copies of libraries loaded by another (a new thread's). */
  #tls = { at: 0, left: 0 };
  /** Asyncify's state, when the program has none of its own to share (it was not instrumented). */
  #asyncify: [WebAssembly.Global, WebAssembly.Global] | null = null;
  #checkModule: WebAssembly.Module | null = null;
  /** Libraries loaded since the last `share`, with their bytes, while `#keep` says the bytes are wanted. */
  readonly #pending = new Map<Library, Uint8Array>();
  #keep = false;
  /** Constructors of libraries loaded by the current dlopen: run once the other threads have the libraries. */
  readonly #ctors: (() => void)[] = [];
  /** What went wrong last, for dlerror. */
  error = "";
  /** C++'s exception tag, once a library that throws or catches is loaded (the program's or libc++.so's), for the personality. */
  cppTag: WebAssembly.Tag | null = null;

  constructor(host: LinkerHost) { this.#h = host; }

  get #table(): WebAssembly.Table { return this.#h.program.__indirect_function_table as WebAssembly.Table; }

  /**
   * Whether anything has been loaded, or a function given a table slot by dlsym (so whether fork and a new thread have
   * anything to be given). (SDL looks up pthread_setname_np so, from the program alone, before it starts a thread that
   * calls it through the pointer.)
   */
  get loaded(): boolean { return this.#libs.length > 0 || this.#slots.length > 0; }

  /**
   * dlopen: a handle, or 0 with `error` set. `name` null is the program itself. `publish`, when other threads run:
   * called once whatever was loaded is in place, before any library's constructors run, if anything changed.
   */
  open(name: string | null, mode: number, publish?: () => void): number {
    if (name === null) return PROGRAM;
    const before = publish ? this.#mark() : "";
    this.#keep = publish !== undefined;
    try {
      const lib = this.#load(name, mode, []);
      if (!lib) return 0;
      if (mode & RTLD_GLOBAL) lib.saved.global = true;
      return this.#libs.indexOf(lib) + 2;
    } catch (e) {
      this.error = `${name}: ${e instanceof Error ? e.message : String(e)}`;
      return 0;
    } finally {
      this.#keep = false;
      // (Also after a failure: what it needs may be loaded, and the table may have grown.)
      if (publish && this.#mark() !== before) publish();
      // Constructors last, what a library needs first (ELF's order), so that no other thread can be handed a pointer it lacks.
      for (const ctor of this.#ctors.splice(0)) ctor();
    }
  }

  /** Whether `handle` is one dlopen gave. */
  check(handle: number): boolean {
    return handle === PROGRAM || (handle >= 2 && handle - 2 < this.#libs.length);
  }

  /** dlsym: a function's table index or a datum's address, or 0 with `error` set. RTLD_DEFAULT (0) and RTLD_NEXT (-1) search as the program's handle does. */
  sym(handle: number, name: string, publish?: () => void): number {
    if (handle !== 0 && handle !== -1 && !this.check(handle)) { this.error = `Invalid library handle ${handle}`; return 0; }
    const scope = handle >= 2 ? this.#closure(this.#libs[handle - 2]!) : this.#globalScope();
    const found = INTERNAL.test(name) ? null : this.#lookup(name, scope);
    if (!found) { this.error = `Symbol not found: ${name}`; return 0; }
    if (!found.fn) return found.addr!;
    // (A function not in the table yet is given a slot: other threads are given it too, as `open` does.)
    const before = publish ? this.#mark() : "";
    const index = this.#functionIndex(found.fn, found.owner, name);
    if (publish && this.#mark() !== before) publish();
    return index;
  }

  /**
   * A table slot for a libffi closure (ffi_closure_alloc): one a closure freed, or a new one at the table's end, which
   * the other threads' tables are given too (`publish`), so that what any of them loads next has the same place in each.
   */
  closureSlot(publish?: () => void): number {
    const free = this.#slots.find(([, owner, name]) => owner === -6 && name === "");
    if (free) { free[2] = "0"; return free[0]; }
    const index = this.#table.grow(1);
    this.#slots.push([index, -6, "0"]);
    publish?.();
    return index;
  }

  /**
   * The closure at `closure` is the function of slot `index` (ffi_prep_closure_loc), or with 0 the slot is free again
   * (ffi_closure_free). The other threads are told (`publish`): each makes its own function for it, of its own
   * instance of the program, so that a callback may be called on any thread; a thread made later, and a forked
   * child, are given it as they are given the libraries.
   */
  closureSet(index: number, closure: number, publish?: () => void): boolean {
    const slot = this.#slots.find(([i, owner]) => i === index && owner === -6);
    if (!slot) return false;
    slot[2] = closure ? String(closure) : "";
    let made = true;
    if (closure) made = this.#h.closure?.(index, closure) ?? false;
    else this.#table.set(index, null as never);
    publish?.();
    return made;
  }

  /** Where each library loaded has its memory (its data and bss), for /proc/self/maps. */
  places(): { path: string; base: number; size: number }[] {
    return this.#libs.filter((l) => l.saved.memorySize > 0).map((l) => ({ path: l.saved.path, base: l.saved.memoryBase, size: l.saved.memorySize }));
  }

  /** dladdr: the library (or the program) an address of a function or datum is in, and the symbol at or below it. */
  addr(value: number): { file: string; base: number; name?: string; at?: number } | null {
    for (const lib of this.#libs) {
      const s = lib.saved;
      const inData = s.memorySize > 0 && value >= s.memoryBase && value < s.memoryBase + s.memorySize;
      const inTable = (value >= s.tableBase && value < s.tableBase + s.tableSize) || this.#slots.some(([i, o]) => i === value && o === this.#libs.indexOf(lib));
      if (!inData && !inTable) continue;
      let best: { name: string; at: number } | undefined;
      for (const [name, v] of Object.entries(lib.exports)) {
        if (INTERNAL.test(name)) continue;
        if (inTable && typeof v === "function" && this.#indexOf(v) === value) { best = { name, at: value }; break; }
        if (inData && v instanceof WebAssembly.Global) {
          const at = s.memoryBase + (v.value as number);
          if (at <= value && (!best || at > best.at)) best = { name, at };
        }
      }
      return { file: s.path, base: s.memoryBase, ...(best ?? {}) };
    }
    return value > 0 && value < this.#h.memory.buffer.byteLength ? { file: this.#h.programPath(), base: 0 } : null;
  }

  /** What a forked child or a new thread needs to do again. */
  save(): SavedLinker {
    return {
      libs: this.#libs.map((l) => {
        const tls = l.exports.__tls_base;
        return { ...l.saved, ...(tls instanceof WebAssembly.Global ? { tls: tls.value as number } : {}) };
      }),
      slots: this.#slots.map((s) => [...s] as [number, number, string]),
    };
  }

  /**
   * Does again what another Linker did, at the same places: in a forked child (`fork`: the memory
   * is a copy of the parent's, library data and all) or in a new thread of the same process
   * (`thread`: the same memory). No library's start-up code runs again; each thread has its own
   * thread-local storage, as the library's own __wasm_init_tls makes it.
   */
  restore(saved: SavedLinker, how: "fork" | "thread", tls?: number[]): void {
    this.#replay(saved.libs, saved.slots, how, tls);
  }

  /** Each library's thread-local storage in this thread (-1: none), for a thawed thread to have its own again (`restore`'s `tls`). */
  tlsBases(): number[] {
    return this.#libs.map((l) => { const g = l.exports.__tls_base; return g instanceof WebAssembly.Global ? (g.value as number) : -1; });
  }

  /**
   * What `follow` is given: what this Linker has done, with each library's bytes put in the program's memory by
   * `store` (only those loaded since the last share, while `open` or `sym` was given `publish`).
   */
  share(store: (bytes: Uint8Array) => number): string {
    for (const [lib, bytes] of this.#pending) lib.saved.bytes = [store(bytes), bytes.length];
    this.#pending.clear();
    const libs = this.#libs.map((l) => { const { module, ...rest } = l.saved; void module; return rest; });
    return JSON.stringify({ table: this.#table.length, libs, slots: this.#slots } satisfies SharedLinker);
  }

  /**
   * In a thread of the same process: does what another thread's Linker shared that this one has not done yet, as
   * `restore` does for a new thread (its own instances at the same places, thread-local storage of its own, no
   * constructors). `read` gives a library's bytes from the program's memory.
   */
  follow(record: string, read: (at: number, length: number) => Uint8Array): void {
    const theirs = JSON.parse(record) as SharedLinker;
    const libs = theirs.libs.map((l, i): SavedLibrary => {
      const mine = this.#libs[i];
      if (mine) { mine.saved.global = l.global; return mine.saved; }
      if (!l.bytes) throw new Error(`${l.path}: loaded by another thread, which did not share it`);
      return { ...l, module: new WebAssembly.Module(read(l.bytes[0], l.bytes[1]) as Uint8Array<ArrayBuffer>) };
    });
    const had = this.#slots.length;
    this.#replay(libs, theirs.slots, "thread");
    const table = this.#table;
    if (table.length < theirs.table) table.grow(theirs.table - table.length);
    // Closures given a slot, or freed, since this thread last looked (those of slots it has just been given are made).
    for (let i = 0; i < had; i++) {
      const mine = this.#slots[i]!, [index, owner, name] = theirs.slots[i]!;
      if (owner !== -6 || mine[2] === name) continue;
      mine[2] = name;
      if (Number(name)) this.#h.closure?.(index, Number(name)); else table.set(index, null as never);
    }
  }

  /** What changes when anything is loaded, given a slot or made global: whether another thread is to be told. */
  #mark(): string {
    return `${this.#libs.length} ${this.#slots.length} ${this.#table.length} ${this.#libs.filter((l) => l.saved.global).length}`;
  }

  /** Does again the libraries and slots of `libs` and `slots` beyond those this Linker has. */
  #replay(libs: SavedLibrary[], slots: [number, number, string][], how: "fork" | "thread", tls?: number[]): void {
    const table = this.#table;
    const fromLib = this.#libs.length, fromSlot = this.#slots.length;
    // Libraries and slots were added to the table in order: do them again in the same order.
    const steps: [number, number, number][] = [
      ...libs.slice(fromLib).map((l, i): [number, number, number] => [l.tableBase, 0, fromLib + i]),
      ...slots.slice(fromSlot).map(([index], i): [number, number, number] => [index, 1, fromSlot + i]),
    ].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const shared = this.#h.memory.buffer instanceof SharedArrayBuffer;
    for (const [, kind, i] of steps) {
      if (kind === 1) {
        const [index, owner, name] = slots[i]!;
        if (table.length <= index) table.grow(index + 1 - table.length);
        // (A closure's slot: this thread's own function for it, if it has a closure now.)
        if (owner === -6) {
          this.#slots.push([index, owner, name]);
          if (Number(name)) this.#h.closure?.(index, Number(name));
          continue;
        }
        const fn = owner === -5 ? this.#check(name) : owner < 0 ? this.#h.program[name] : this.#libs[owner]!.exports[name];
        table.set(index, fn as never);
        // (Known to the index of table slots, if it has been made, so that a pointer to it is not given another.)
        if (this.#index && !this.#index.has(fn)) this.#index.set(fn, index);
        this.#slots.push([index, owner, name]);
        continue;
      }
      const s = libs[i]!;
      // (A thaw: the module made again, from its bytes in memory or its file.)
      if (!(s.module instanceof WebAssembly.Module)) s.module = this.#thawed(s, slots);
      if (table.length < s.tableBase + s.tableSize) table.grow(s.tableBase + s.tableSize - table.length);
      const got = new Map(s.got);
      // (Instantiating writes the library's data afresh where it is not shared: the copy is kept.)
      const keep = !shared && s.memorySize ? new Uint8Array(this.#h.memory.buffer, s.memoryBase, s.memorySize).slice() : null;
      const lib: Library = { saved: { ...s, env: [...s.env], got: [...s.got] }, exports: {} };
      delete lib.saved.tls;
      const instance = new WebAssembly.Instance(s.module, this.#imports(s.module, lib, s.deps.map((d) => this.#libs[d]!), (key) => got.get(key) ?? 0));
      if (keep) new Uint8Array(this.#h.memory.buffer, s.memoryBase, s.memorySize).set(keep);
      lib.exports = instance.exports;
      this.#libs.push(lib);
      const x = instance.exports as { __tls_base?: WebAssembly.Global; __tls_size?: WebAssembly.Global; __tls_align?: WebAssembly.Global; __wasm_init_tls?: (at: number) => void };
      if (how === "fork" && s.tls !== undefined && x.__tls_base) { try { x.__tls_base.value = s.tls; } catch { /* (immutable: no TLS) */ } }
      // (A thread thawed: its own block as it was, in the memory that came back with it.)
      const own = tls?.[i];
      if (how === "thread" && own !== undefined && own >= 0 && x.__tls_base) { try { x.__tls_base.value = own; } catch { /* (immutable: no TLS) */ } }
      else if (how === "thread" && x.__wasm_init_tls && x.__tls_size && (x.__tls_size.value as number) > 0) {
        const at = this.#tlsBlock(x.__tls_size.value as number, (x.__tls_align?.value as number | undefined) ?? 16);
        if (at > 0) x.__wasm_init_tls(at);
      }
    }
  }

  // ---- Loading --------------------------------------------------------------------------------

  /** Loads a library and what it needs, or finds it loaded already. Throws with what went wrong. */
  #load(name: string, mode: number, loading: string[], runpath: string[] = []): Library | null {
    const where = this.#h.find(name, runpath);
    if (typeof where === "string") throw new Error(where);
    const known = this.#libs.find((l) => l.saved.path === where.path);
    if (known) return known;
    if (mode & RTLD_NOLOAD) { this.error = `${name}: not loaded`; return null; }
    if (loading.includes(where.path)) throw new Error(`libraries need each other: ${[...loading, where.path].join(" -> ")}`);
    let bytes = this.#h.read(where.path);
    if (typeof bytes === "string") throw new Error(bytes);
    const size = bytes.length;
    let direct: string[] | undefined;
    // One Emscripten built (foreign.ts) calls its own functions through imports that nothing else
    // provides: those calls are made direct. It cannot be suspended by Asyncify: its calls that may reach
    // the program are guarded, if the program can fork.
    if (bytes.length > 8 && !builtByUs(bytes)) {
      let slot: number | null = null;
      if (this.#h.program.__asyncify_state instanceof WebAssembly.Global) {
        const check = this.#check(where.path);
        slot = this.#table.grow(1, check as never);
        // (Known to the index of table slots, so that a pointer to it is not given another.)
        this.#indexOf(check);
        this.#index!.set(check, slot);
        this.#slots.push([slot, -5, where.path]);
      }
      const global = this.#globalScope();
      direct = [];
      const elsewhere = (name: string) => { const found = this.#lookup(name, global) !== null; if (!found) direct!.push(name); return found; };
      try { bytes = guardCalls(bytes, slot, elsewhere).bytes; } catch (e) { throw new Error(`cannot be loaded: ${e instanceof Error ? e.message : String(e)}`, { cause: e }); }
    }
    let module: WebAssembly.Module;
    try { module = new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>); } catch { throw new Error("not a WebAssembly module"); }
    const compiled = bytes;
    const info = dylinkInfo(module);
    if (!info) throw new Error("not a shared library (no dylink.0 section: build it with ossys-cc -dynamic -shared)");
    const origin = where.path.slice(0, where.path.lastIndexOf("/")) || "/";
    const theirs = info.runpath.map((d) => d.replace(/\$(ORIGIN|\{ORIGIN\})/g, origin));
    // (libc++.so, the C++ runtime as a library, is not loaded into a program that has the runtime itself: one copy.)
    const needed = typeof this.#h.program.__cxa_throw === "function" ? info.needed.filter((n) => n !== "libc++.so") : info.needed;
    const deps = needed.map((n) => this.#load(n, mode & ~(RTLD_GLOBAL | RTLD_NOLOAD), [...loading, where.path], theirs)!);
    // Its data, in memory of its own; its functions, after whatever the table holds now.
    let memoryBase = 0;
    if (info.memorySize > 0) {
      memoryBase = this.#h.alloc(info.memorySize, 2 ** info.memoryAlign);
      if (memoryBase < 0) throw new Error("out of memory");
    }
    const table = this.#table;
    const tableAlign = 2 ** info.tableAlign;
    const tableBase = Math.ceil(table.length / tableAlign) * tableAlign;
    if (tableBase + info.tableSize > table.length) table.grow(tableBase + info.tableSize - table.length);
    const lib: Library = {
      saved: { path: where.path, module, size, ...(direct ? { direct } : {}), memoryBase, memorySize: info.memorySize, tableBase, tableSize: info.tableSize, global: false, deps: deps.map((d) => this.#libs.indexOf(d)), env: [], got: [], foreign: !WebAssembly.Module.exports(module).some((e) => e.name === "__ossys_dl_yield") },
      exports: {},
    };
    // GOT entries are looked for in the global scope first; what is not there, once the library is
    // instantiated, in the library itself and then in what it needs (ELF's order).
    const problems: string[] = [];
    const pending: [string, WebAssembly.Global][] = [];
    const resolve = (key: string, global: WebAssembly.Global) => {
      const found = this.#lookup(key.slice(key.indexOf(".") + 1), this.#globalScope());
      if (found) this.#setGot(lib, key, global, found, problems);
      else pending.push([key, global]);
    };
    const imports = this.#imports(module, lib, deps, null, info, (m) => problems.push(m), resolve);
    if (problems.length) throw new Error(problems[0]);
    let instance: WebAssembly.Instance;
    try {
      instance = new WebAssembly.Instance(module, imports);
    } catch (e) {
      const shared = this.#h.memory.buffer instanceof SharedArrayBuffer;
      if (e instanceof WebAssembly.LinkError && /memory/i.test(e.message)) {
        throw new Error(shared ? "built without threads: a program with threads loads only libraries built with ossys-cc -dynamic -shared -pthread" : "built with threads: only a program with threads can load it", { cause: e });
      }
      throw e;
    }
    lib.exports = instance.exports;
    this.#libs.push(lib);
    try {
      const local = this.#closure(lib, deps);
      for (const [key, global] of pending) {
        const found = this.#lookup(key.slice(key.indexOf(".") + 1), local);
        if (found) this.#setGot(lib, key, global, found, problems);
        // (A weak symbol may be marked so on its function import only, not on its GOT entry too.)
        else if (info.weak.has(`GOT.${key}`) || (key.startsWith("func.") && info.weak.has(`env.${key.slice(5)}`))) lib.saved.got.push([key, 0]);
        else problems.push(`undefined symbol: ${key.slice(key.indexOf(".") + 1)}`);
      }
      if (problems.length) throw new Error(problems[0]);
    } catch (e) {
      this.#libs.pop();
      throw e;
    }
    if (this.#keep) this.#pending.set(lib, compiled);
    // Its pointers in data are relocated; its constructors (they may call the program) run at the end of the dlopen.
    (instance.exports.__wasm_apply_data_relocs as (() => void) | undefined)?.();
    const ctors = instance.exports.__wasm_call_ctors as (() => void) | undefined;
    if (ctors) this.#ctors.push(ctors);
    return lib;
  }

  /**
   * A library's module at a thaw, as it was loaded: compiled from its bytes in the program's memory if it was loaded
   * while other threads ran, else from its file, read again (which must be the size it was), guarded again as it was if
   * Emscripten built it. Throws, saying why, if it cannot be.
   */
  #thawed(s: SavedLibrary, slots: [number, number, string][]): WebAssembly.Module {
    if (s.bytes) return new WebAssembly.Module(new Uint8Array(this.#h.memory.buffer, s.bytes[0], s.bytes[1]).slice());
    let bytes = this.#h.read(s.path);
    if (typeof bytes === "string") throw new Error(`${s.path}, loaded before the freeze, cannot be loaded again: ${bytes}`);
    if (bytes.length !== s.size) throw new Error(`${s.path}, loaded before the freeze, has changed since (${s.size} bytes then, ${bytes.length} now)`);
    if (s.foreign) {
      const direct = new Set(s.direct ?? []);
      const slot = slots.find(([, owner, name]) => owner === -5 && name === s.path)?.[0] ?? null;
      bytes = guardCalls(bytes, slot, (name) => !direct.has(name)).bytes;
    }
    return new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>);
  }

  /**
   * The import object for a library. Loading (`got` null): GOT entries are resolved through
   * `resolve`, unresolved functions reported through `fail`. Restoring: GOT entries are given what
   * `got` says, as they were.
   */
  #imports(module: WebAssembly.Module, lib: Library, deps: Library[], got: ((key: string) => number) | null, info?: DylinkInfo, fail?: (m: string) => void, resolve?: (key: string, g: WebAssembly.Global) => void): WebAssembly.Imports {
    const p = this.#h.program;
    const env: Record<string, unknown> = {};
    const out: Record<string, Record<string, unknown>> = { env, "GOT.mem": {}, "GOT.func": {} };
    const scope = [...this.#globalScope(), ...deps.flatMap((d) => this.#closure(d))];
    const own = got ? null : new Set(WebAssembly.Module.exports(module).filter((e) => e.kind === "function").map((e) => e.name));
    // (Restoring, each function is taken from whoever gave it before, -2 being nobody: the scope may have changed since.)
    const given = got ? new Map(lib.saved.env) : null;
    for (const imp of WebAssembly.Module.imports(module)) {
      const { module: m, name } = imp;
      if (m === "env") {
        if (name === "memory") env[name] = this.#h.memory;
        else if (name === "__indirect_function_table") env[name] = this.#table;
        else if (name === "__stack_pointer") env[name] = p.__stack_pointer;
        else if (name === "__memory_base") env[name] = i32(lib.saved.memoryBase);
        else if (name === "__table_base") env[name] = i32(lib.saved.tableBase);
        else if (name === "__asyncify_state" || name === "__asyncify_data") env[name] = this.#asyncifyGlobal(name);
        else if (imp.kind === "tag") {
          // (An exception tag, __cpp_exception or __c_longjmp: the program's, so that what one module throws another catches;
          // in a program without it, that of the library that defines it, libc++.so's.)
          const tag = p[name] instanceof WebAssembly.Tag ? p[name] : scope.map((l) => l?.exports[name]).find((t) => t instanceof WebAssembly.Tag);
          if (tag) { env[name] = tag; if (name === "__cpp_exception") this.cppTag = tag; }
          else fail?.(`the program has no exception tag ${name} (a library with exceptions needs a program built with them, or libc++.so)`);
        } else if (imp.kind === "function") {
          const owner = given?.get(name);
          // (A library Emscripten built is given the program's version of what differs from Emscripten's C library, where it has one.)
          const em = lib.saved.foreign ? `__ossys_em_${name}` : null;
          const found = owner === -2 ? null
            : owner === -3 ? { fn: p[`__ossys_em_${name}`], owner: -3 }
            : owner === -4 ? { fn: this.#late(lib, name), owner: -4 }
            : owner === undefined ? (em && typeof p[em] === "function" ? { fn: p[em], owner: -3 } : this.#lookup(name, scope))
            : { fn: owner < 0 ? p[name] : this.#libs[owner]!.exports[name], owner };
          if (found?.fn) {
            env[name] = found.fn;
            if (!got) lib.saved.env.push([name, found.owner]);
          } else if (own?.has(name)) {
            // (A function it defines and exports, but imports too, so that another module could take its place: nobody
            // has, so it is its own, called through a stub that finds it once the library is instantiated.)
            env[name] = this.#late(lib, name);
            lib.saved.env.push([name, -4]);
          } else if (got || info?.weak.has(`env.${name}`)) {
            // (A weak function nobody defines: calling it is an error, as calling a null pointer would be.)
            env[name] = () => { throw new Error(`undefined symbol called: ${name}`); };
            if (!got) lib.saved.env.push([name, -2]);
          } else fail?.(`undefined symbol: ${name}`);
        } else fail?.(`cannot import env.${name} (${imp.kind})`);
      } else if (m === "GOT.mem" || m === "GOT.func") {
        const key = `${m === "GOT.mem" ? "mem" : "func"}.${name}`;
        const g = i32(got ? got(key) : 0, true);
        out[m]![name] = g;
        if (!got) resolve!(key, g);
      } else if (this.#h.imports[m] && name in this.#h.imports[m]) {
        (out[m] ??= {})[name] = this.#h.imports[m][name];
      } else fail?.(`cannot import ${m}.${name}`);
    }
    return out as WebAssembly.Imports;
  }

  /** The check a guarded library calls after a call that may reach the program (foreign.ts). */
  #check(path: string): unknown {
    this.#checkModule ??= new WebAssembly.Module(checkModule() as Uint8Array<ArrayBuffer>);
    const env = { state: this.#h.program.__asyncify_state as WebAssembly.Global, unwound: () => this.#h.unwound(path) };
    return new WebAssembly.Instance(this.#checkModule, { env }).exports.check;
  }

  /** A function that calls the library's own export `name`, which it does not have until it is instantiated. */
  #late(lib: Library, name: string): (...args: unknown[]) => unknown {
    let fn: ((...args: unknown[]) => unknown) | null = null;
    return (...args: unknown[]) => (fn ??= lib.exports[name] as (...args: unknown[]) => unknown)(...args);
  }

  #asyncifyGlobal(name: string): WebAssembly.Global {
    const own = this.#h.program[name];
    if (own instanceof WebAssembly.Global) return own;
    // (A program without Asyncify never unwinds: the library's instrumentation only ever reads 0.)
    this.#asyncify ??= [i32(0, true), i32(0, true)];
    return this.#asyncify[name === "__asyncify_state" ? 0 : 1];
  }

  /** Gives a GOT entry what it refers to (a function's table index, or a datum's address), as `save` will pass it on. */
  #setGot(lib: Library, key: string, global: WebAssembly.Global, found: { fn?: unknown; owner: number; addr?: number }, problems: string[]): void {
    const name = key.slice(key.indexOf(".") + 1);
    if (key.startsWith("func.") !== !!found.fn) { problems.push(`${name} is not a ${found.fn ? "datum" : "function"}`); return; }
    global.value = found.fn ? this.#functionIndex(found.fn, found.owner, name) : found.addr!;
    lib.saved.got.push([key, global.value as number]);
  }

  // ---- Symbols --------------------------------------------------------------------------------

  /** The global scope: the program, then every library loaded RTLD_GLOBAL, in the order they came. */
  #globalScope(): (Library | null)[] {
    return [null, ...this.#libs.filter((l) => l.saved.global)];
  }

  /** A library and what it needs, breadth first (the order dlsym searches a handle). */
  #closure(lib: Library, deps?: Library[]): Library[] {
    const out = [lib];
    for (let i = 0; i < out.length; i++) {
      const next = out[i] === lib && deps ? deps : out[i]!.saved.deps.map((d) => this.#libs[d]!);
      for (const d of next) if (!out.includes(d)) out.push(d);
    }
    return out;
  }

  /** A symbol in a scope (null: the program): a function, with who exports it, or a datum's address. */
  #lookup(name: string, scope: (Library | null)[]): { fn?: unknown; owner: number; addr?: number } | null {
    if (INTERNAL.test(name)) return null;
    for (const lib of scope) {
      // (A C program's main is __main_argc_argv to the linker, as clang names a main that takes arguments.)
      const v = lib ? lib.exports[name] : this.#h.program[name] ?? (name === "main" ? this.#h.program.__main_argc_argv ?? this.#h.program.__main_void : undefined);
      if (v === undefined) continue;
      const owner = lib ? this.#libs.indexOf(lib) : -1;
      if (typeof v === "function") return { fn: v, owner };
      if (v instanceof WebAssembly.Global) return { addr: (lib ? lib.saved.memoryBase : 0) + (v.value as number), owner };
    }
    return null;
  }

  /** A function's index in the table (what a pointer to it is), given a slot of its own if it has none. */
  #functionIndex(fn: unknown, owner: number, name: string): number {
    const known = this.#indexOf(fn);
    if (known !== undefined) return known;
    const index = this.#table.grow(1, fn as never);
    this.#index!.set(fn, index);
    this.#slots.push([index, owner, name]);
    return index;
  }

  /** Where the table holds a function already, if it does. */
  #indexOf(fn: unknown): number | undefined {
    const table = this.#table;
    if (!this.#index) {
      this.#index = new Map();
      for (let i = table.length - 1; i > 0; i--) { const f = table.get(i); if (f) this.#index.set(f, i); }
      this.#indexed = this.#libs.length;
    }
    // (The slots of libraries loaded since, from their element segments.)
    for (; this.#indexed < this.#libs.length; this.#indexed++) {
      const s = this.#libs[this.#indexed]!.saved;
      for (let i = s.tableBase; i < s.tableBase + s.tableSize; i++) { const f = table.get(i); if (f && !this.#index.has(f)) this.#index.set(f, i); }
    }
    return this.#index.get(fn);
  }

  /** A block for a library's thread-local storage in this thread, from memory kept for that. */
  #tlsBlock(size: number, align: number): number {
    let at = Math.ceil(this.#tls.at / align) * align;
    if (!this.#tls.at || at + size > this.#tls.at + this.#tls.left) {
      const chunk = Math.max(size + align, 65536);
      const base = this.#h.alloc(chunk, align);
      if (base < 0) return 0;
      this.#tls = { at: base, left: chunk };
      at = Math.ceil(base / align) * align;
    }
    this.#tls.left -= at + size - this.#tls.at;
    this.#tls.at = at + size;
    return at;
  }
}
