// node:repl and `node`'s interactive prompt. Built on our readline (its line editor on a terminal),
// indirect eval in the program's realm, and util.inspect for what a line gives. Lines that are not yet a whole statement
// continue under `... `; `_` and `_error`; top-level await (Ctrl-C gives up waiting); `require` and the built-in modules
// as globals; the dot commands with `.editor`; Tab completes commands, names, properties and require()'s modules;
// Ctrl-R searches the history; history in ~/.node_repl_history. Not there: the preview of a result as it is typed.
import { Interface, type Completion, type Key } from "./readline.ts";
import { inspect } from "./inspect.ts";
import { addBuiltinGlobals, builtin, builtinModules } from "../registry.ts";
import { NODE_VERSION } from "./process.ts";
import { sys } from "../sys.ts";

interface Stream { isTTY?: boolean; write(s: string, cb?: () => void): unknown; hasColors?(): boolean; on?(e: string, f: (...a: unknown[]) => void): unknown }
interface Proc { stdin: Stream; stdout: Stream; env: Record<string, string | undefined>; on(e: string, f: (...a: unknown[]) => void): unknown; removeListener(e: string, f: (...a: unknown[]) => void): unknown; exit(code?: number): never; emit(e: string, ...a: unknown[]): boolean }
const proc = (): Proc => (globalThis as unknown as { process: Proc }).process;

interface Command { help: string; action(this: ReplServer, arg: string): void }
export interface ReplOptions {
  prompt?: string; input?: Stream; output?: Stream; terminal?: boolean; useColors?: boolean; ignoreUndefined?: boolean; useGlobal?: boolean;
  writer?: (v: unknown) => string; eval?: (code: string, ctx: object, file: string, cb: (e: Error | null, r?: unknown) => void) => void; replMode?: symbol; preview?: boolean;
}

/** Whether `code` stops in the middle of something (an open bracket, template or comment): more lines are wanted. */
export function isIncomplete(code: string): boolean {
  const st: string[] = [];
  const n = code.length;
  for (let i = 0; i < n;) {
    const c = code[i]!, d = code[i + 1], top = st[st.length - 1];
    if (top === "`") {
      if (c === "\\") i += 2;
      else if (c === "`") { st.pop(); i++; } else if (c === "$" && d === "{") { st.push("${"); i += 2; } else i++;
    } else if (c === "/" && d === "/") { while (i < n && code[i] !== "\n") i++; } else if (c === "/" && d === "*") { const e = code.indexOf("*/", i + 2); if (e < 0) return true; i = e + 2; } else if (c === "'" || c === '"') {
      i++;
      while (i < n && code[i] !== c && code[i] !== "\n") i += code[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "`") { st.push("`"); i++; } else if (c === "{" || c === "(" || c === "[") { st.push(c); i++; } else if (c === "}" && top === "${") { st.pop(); i++; } else if ((c === "}" && top === "{") || (c === ")" && top === "(") || (c === "]" && top === "[")) { st.pop(); i++; } else i++;
  }
  return st.length > 0;
}

export class ReplServer extends Interface {
  context: Record<string, unknown> = globalThis as Record<string, unknown>;
  commands: Record<string, Command> = Object.create(null);
  useColors: boolean;
  ignoreUndefined: boolean;
  #writer: (v: unknown) => string;
  #buffer = "";
  #evalFn: NonNullable<ReplOptions["eval"]> | undefined;
  #basePrompt: string;
  #count = 0;
  #saved: string[] = [];
  #sigints = 0;
  #historyFile: string | null = null;
  #require: (id: string) => unknown;
  #busy = false;
  #queue: string[] = [];
  #typedAhead: [string | undefined, Key][] = [];
  #stopWaiting: ((e: Error) => void) | null = null;
  #editor: string[] | null = null;
  #rsearch: { term: string; index: number; line: string; cursor: number; prompt: string } | null = null;
  readonly #onSigint = () => this.#interrupt();

  constructor(opts: ReplOptions = {}) {
    const p = proc();
    const input = opts.input ?? p.stdin, output = opts.output ?? p.stdout;
    const terminal = opts.terminal ?? !!output.isTTY;
    const env = p.env;
    const self: { repl?: ReplServer } = {};
    const completer = (line: string, cb: (e: Error | null, r?: Completion) => void) => self.repl!.complete(line, cb);
    super({ input, output, terminal, completer, historySize: Number(env.NODE_REPL_HISTORY_SIZE) || 1000 } as never);
    self.repl = this;
    this.#basePrompt = opts.prompt ?? "> ";
    this.setPrompt(this.#basePrompt);
    this.useColors = opts.useColors ?? (env.FORCE_COLOR !== undefined ? env.FORCE_COLOR !== "0" : !("NO_COLOR" in env) && !("NODE_DISABLE_COLORS" in env) && !!output.isTTY && env.TERM !== "dumb");
    this.ignoreUndefined = opts.ignoreUndefined ?? false;
    this.#writer = opts.writer ?? ((v) => inspect(v, { colors: this.useColors, showProxy: true }));
    this.#evalFn = opts.eval;
    const cwd = sys().cwd;
    // (node:module is the loader's own; reached through the registry, as it is not loaded before this file is.)
    const Module = builtin("module") as unknown as { new (id: string): { exports: unknown; filename: string; paths: string[] }; _nodeModulePaths(d: string): string[]; createRequire(f: string): (id: string) => unknown };
    const m = Object.assign(new Module(`${cwd === "/" ? "" : cwd}/repl`), { filename: `${cwd === "/" ? "" : cwd}/repl`, paths: Module._nodeModulePaths(cwd) });
    this.#require = Module.createRequire(m.filename);
    const g = this.context;
    for (const [k, v] of [["module", m], ["require", this.#require], ["exports", m.exports]] as const) Object.defineProperty(g, k, { value: v, configurable: true, writable: true, enumerable: false });
    // The built-in modules are there as globals (lazily), as Node's prompt has them.
    addBuiltinGlobals(g);
    this.#defineCommands();
    this.on("line", (l: string) => this.#enqueue(l));
    this.on("close", () => { p.removeListener("SIGINT", this.#onSigint); this.emit("exit"); });
    p.on("SIGINT", this.#onSigint);
    // (On a terminal in raw mode Ctrl-C is a key, which readline makes this event.)
    this.on("SIGINT", () => this.#keyInterrupt());
    if (terminal || opts.terminal === undefined) this.setupHistory(env.NODE_REPL_HISTORY ?? `${env.HOME ?? "/home"}/.node_repl_history`, () => {});
  }

  #defineCommands(): void {
    this.defineCommand("break", { help: "Sometimes you get stuck, this gets you out", action: () => { this.clearBufferedCommand(); } });
    this.defineCommand("clear", { help: "Alias for .break", action: () => { this.clearBufferedCommand(); } });
    this.defineCommand("editor", { help: "Enter editor mode", action: () => {
      if (!this.terminal) return;
      this.#editor = [];
      this.#out("// Entering editor mode (Ctrl+D to finish, Ctrl+C to cancel)\n");
    } });
    this.defineCommand("exit", { help: "Exit the REPL", action: () => { this.close(); } });
    this.defineCommand("help", { help: "Print this help message", action: () => {
      const names = Object.keys(this.commands).sort();
      const width = Math.max(...names.map((n) => n.length)) + 1;
      for (const n of names) this.#out(`.${n}${" ".repeat(width - n.length)}${this.commands[n]!.help}\n`);
      this.#out("\nPress Ctrl+C to abort current expression, Ctrl+D to exit the REPL\n");
    } });
    this.defineCommand("load", { help: "Load JS from a file into the REPL session", action: (arg) => {
      try {
        const fs = builtin("fs") as { readFileSync(p: string, e: string): string; statSync(p: string): { isFile(): boolean } };
        if (!fs.statSync(arg).isFile()) throw new Error(`Failed to load: ${arg} is not a valid file`);
        for (const line of fs.readFileSync(arg, "utf8").split("\n")) this.#feed(line);
      } catch { this.#out(`Failed to load: ${arg}\n`); }
    } });
    this.defineCommand("save", { help: "Save all evaluated commands in this REPL session to a file", action: (arg) => {
      try { (builtin("fs") as { writeFileSync(p: string, d: string): void }).writeFileSync(arg, `${this.#saved.join("\n")}\n`); this.#out(`Session saved on: ${arg}\n`); } catch { this.#out(`Failed to save: ${arg}\n`); }
    } });
  }
  defineCommand(keyword: string, cmd: Command | ((this: ReplServer, arg: string) => void)): void {
    this.commands[keyword] = typeof cmd === "function" ? { help: "", action: cmd } : cmd;
  }
  #out(s: string): void { this.output?.write(s); }
  displayPrompt(preserveCursor?: boolean): void {
    this.setPrompt(this.#editor ? "" : this.#buffer ? "... " : this.#basePrompt);
    if (!this.closed) this.prompt(preserveCursor);
  }
  clearBufferedCommand(): void { this.#buffer = ""; }
  setupHistory(file: string, cb: (e: Error | null, repl?: ReplServer) => void): void {
    if (!file || file === "0" || file === "") { cb(null, this); return; }
    this.#historyFile = file;
    try {
      const fs = builtin("fs") as { readFileSync(p: string, e: string): string };
      this.history = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).reverse().slice(0, 1000);
    } catch { /* none yet */ }
    cb(null, this);
  }
  #remember(line: string): void {
    if (!this.#historyFile || !line.trim() || line === this.history[1]) return;
    try { (builtin("fs") as { appendFileSync(p: string, d: string): void }).appendFileSync(this.#historyFile, `${line}\n`); } catch { /* no home to keep it in */ }
  }
  /** Ctrl-C as a key: the line given up (or the waiting given up, or editor mode left); twice on an empty line, the end. */
  #keyInterrupt(): void {
    if (this.#busy) { this.#stopWaiting?.(Object.assign(new Error("Script execution was interrupted by `SIGINT`"), { code: "ERR_SCRIPT_EXECUTION_INTERRUPTED" })); return; }
    const empty = this.line.length === 0;
    this.clearLine();
    if (this.#editor) { this.#editor = null; this.#sigints = 0; this.displayPrompt(); return; }
    if (!this.#buffer && empty) {
      if (this.#sigints) { this.close(); return; }
      this.#out("(To exit, press Ctrl+C again or Ctrl+D or type .exit)\n");
      this.#sigints = 1;
    } else this.#sigints = 0;
    this.#buffer = "";
    this.displayPrompt();
  }
  #interrupt(): void {
    if (this.#busy) return;
    if (this.#buffer) { this.#buffer = ""; this.#sigints = 0; this.#out("\n"); this.displayPrompt(); return; }
    if (this.#sigints++ === 0) { this.#out("\n(To exit, press Ctrl+C again or Ctrl+D or type .exit)\n"); this.displayPrompt(); } else { this.#out("\n"); this.close(); }
  }

  #enqueue(line: string): void {
    this.#queue.push(line);
    if (!this.#busy) void this.#drain();
  }
  async #drain(): Promise<void> {
    this.#busy = true;
    while (this.#queue.length) {
      const line = this.#queue.shift()!;
      await this.#line(line);
    }
    this.#busy = false;
    if (this.closed) return;
    this.displayPrompt();
    // What was typed while the last ran, now at the prompt.
    const typed = this.#typedAhead.splice(0);
    for (const [s, key] of typed) { if (this.closed) return; this._ttyWrite(s, key); }
  }
  #feed(line: string): void { this.#queue.push(line); }

  async #line(line: string): Promise<void> {
    this.#sigints = 0;
    if (this.#editor) { this.#editor.push(line); return; }
    if (!this.#buffer) {
      const m = /^\s*\.(\w+)\s*(.*)$/.exec(line);
      if (m && this.commands[m[1]!]) { this.#remember(line); this.commands[m[1]!]!.action.call(this, m[2]!.trim()); return; }
      if (/^\s*\.\w+/.test(line) && !/^\s*\.\d/.test(line)) { this.#out("Invalid REPL keyword\n"); return; }
      if (!line.trim()) return;
    }
    this.#remember(line);
    const code = this.#buffer ? `${this.#buffer}\n${line}` : line;
    if (isIncomplete(code)) { this.#buffer = code; return; }
    this.#buffer = "";
    this.#saved.push(code);
    await this.#run(code);
  }

  async #run(code: string): Promise<void> {
    const file = `REPL${++this.#count}`;
    try {
      const running = this.#evalFn ? new Promise((resolve, reject) => this.#evalFn!(`${code}\n`, this.context, file, (e, r) => (e ? reject(e) : resolve(r)))) : this.#evaluate(code, file);
      // (Ctrl-C while it waits gives up the waiting, as Node's prompt does.)
      const result = await Promise.race([running, new Promise<never>((_, reject) => { this.#stopWaiting = reject; })]).finally(() => { this.#stopWaiting = null; });
      if (result === undefined && this.ignoreUndefined) return;
      if (!this.#evalFn || result !== undefined) { if (result !== undefined) Object.defineProperty(this.context, "_", { value: result, configurable: true, writable: true, enumerable: false }); }
      this.#out(`${this.#writer(result)}\n`);
    } catch (e) {
      Object.defineProperty(this.context, "_error", { value: e, configurable: true, writable: true, enumerable: false });
      this.#out(`${this.#uncaught(e)}\n`);
    }
  }
  /** Keys: type-ahead while a line runs, editor mode's Ctrl-D, Ctrl-R's search; the rest is readline's. */
  override _ttyWrite(s: string | undefined, key: Key): void {
    if (this.#busy && !(key.ctrl && key.name === "c")) { this.#typedAhead.push([s, key]); return; }
    if (this.#rsearch) { this.#searchKey(s, key); return; }
    if (key.ctrl && key.name === "r" && !key.meta) { this.#startSearch(); return; }
    if (key.ctrl && key.name === "d" && this.#editor) {
      const code = [...this.#editor, ...(this.line ? [this.line] : [])].join("\n");
      this.#editor = null;
      this.clearLine();
      if (code.trim()) { this.#saved.push(code); void this.#runEditor(code); } else this.displayPrompt();
      return;
    }
    if (key.ctrl && key.name === "d" && !this.line && !this.#editor) this.#out("\n");
    super._ttyWrite(s, key);
  }
  async #runEditor(code: string): Promise<void> {
    this.#queue.length = 0;
    this.#busy = true;
    await this.#run(code);
    this.#busy = false;
    if (this.closed) return;
    this.displayPrompt();
    const typed = this.#typedAhead.splice(0);
    for (const [s, key] of typed) { if (this.closed) return; this._ttyWrite(s, key); }
  }

  // Ctrl-R: the history searched backwards for what is typed, shown as `(reverse-i-search)`text': match`.
  #startSearch(): void {
    this.#rsearch = { term: "", index: -1, line: this.line, cursor: this.cursor, prompt: this.getPrompt() };
    this.#showSearch(false);
  }
  #findFrom(term: string, from: number): number {
    if (!term) return -1;
    for (let i = from; i < this.history.length; i++) if (this.history[i]!.includes(term)) return i;
    return -2;
  }
  #showSearch(failed: boolean): void {
    const r = this.#rsearch!;
    const match = r.index >= 0 ? this.history[r.index]! : r.index === -1 ? r.line : this.line;
    this.setPrompt(`(${failed ? "failed " : ""}reverse-i-search)\`${r.term}': `);
    this.line = match;
    this.cursor = r.index >= 0 ? Math.max(0, match.indexOf(r.term)) : match.length;
    this._refreshLine();
  }
  #endSearch(keep: boolean): void {
    const r = this.#rsearch!;
    this.#rsearch = null;
    this.setPrompt(r.prompt);
    if (!keep) { this.line = r.line; this.cursor = r.cursor; } else this.cursor = this.line.length;
    this._refreshLine();
  }
  #searchKey(s: string | undefined, key: Key): void {
    const r = this.#rsearch!;
    if (key.ctrl && (key.name === "c" || key.name === "g")) { this.#endSearch(false); return; }
    if (key.ctrl && key.name === "r") {
      const next = this.#findFrom(r.term, r.index + 1);
      if (next >= 0) r.index = next;
      this.#showSearch(next < 0 && !!r.term);
      return;
    }
    if (key.name === "backspace") {
      r.term = r.term.slice(0, -1);
      const at = this.#findFrom(r.term, 0);
      r.index = at >= 0 ? at : -1;
      this.#showSearch(at === -2);
      return;
    }
    if (!key.ctrl && !key.meta && typeof s === "string" && s.length >= 1 && s >= " " && !["return", "enter", "escape", "tab"].includes(key.name ?? "")) {
      r.term += s;
      const at = this.#findFrom(r.term, Math.max(0, r.index));
      if (at >= 0) r.index = at;
      this.#showSearch(at < 0);
      return;
    }
    // Anything else takes the match as the line: Return runs it, Escape only takes it, other keys go on to edit it.
    this.#endSearch(true);
    if (key.name !== "escape") this._ttyWrite(s, key);
  }

  /** What Tab completes `line` to: Node's repl.complete. */
  complete(line: string, cb: (e: Error | null, r?: Completion) => void): void {
    try { cb(null, this.#completions(line)); } catch (e) { cb(e as Error); }
  }
  #completions(line: string): Completion {
    const groups: string[][] = [];
    const finish = (on: string, prefix = ""): Completion => {
      const seen = new Set<string>(), out: string[] = [];
      for (const g of groups) {
        const fresh = [...new Set(g)].filter((n) => n.startsWith(on.slice(prefix.length)) && !seen.has(n)).sort();
        if (!fresh.length) continue;
        if (out.length) out.push("");
        for (const n of fresh) { seen.add(n); out.push(prefix + n); }
      }
      return [out, on];
    };
    let m: RegExpExecArray | null;
    // The dot commands.
    if (!this.#buffer && (m = /^\s*\.(\w*)$/.exec(line))) { groups.push(Object.keys(this.commands)); return finish(m[1]!); }
    // require("..." and import("...": built-in modules, packages and files.
    if ((m = /(?:^|[\s;(=,{])(?:require|import)\s*\(\s*['"`]([^'"`]*)$/.exec(line))) return this.#modules(m[1]!);
    // A property: what the expression before the dot has (an identifier and plain property names only, so nothing is called but getters).
    if ((m = /([A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*|\[\d+\])*)(\??\.)([\w$]*)$/.exec(line))) {
      const [, expr, dot, part] = m as unknown as [string, string, string, string];
      let v: unknown;
      try { v = this.#resolve(expr); } catch { return [[], part]; }
      if (v === null || v === undefined) return [[], part];
      for (let o: object | null = Object(v) as object; o; o = Object.getPrototypeOf(o) as object | null) groups.push(Object.getOwnPropertyNames(o).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n)));
      return finish(`${expr}${dot}${part}`, `${expr}${dot}`);
    }
    // A name: the globals (the session's among them), then the language's words.
    m = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)?$/.exec(line);
    const part = m?.[1] ?? "";
    for (let o: object | null = this.context; o; o = Object.getPrototypeOf(o) as object | null) groups.push(Object.getOwnPropertyNames(o).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n)));
    groups.push(KEYWORDS);
    return finish(part);
  }
  #resolve(expr: string): unknown {
    const parts = expr.match(/[A-Za-z_$][\w$]*|\[\d+\]/g) ?? [];
    const first = parts.shift()!;
    if (!(first in this.context)) throw new Error("unknown");
    let v: unknown = this.context[first];
    for (const p of parts) {
      if (v === null || v === undefined) return v;
      v = (v as Record<string, unknown>)[p.startsWith("[") ? p.slice(1, -1) : p];
    }
    return v;
  }
  #modules(part: string): Completion {
    const fs = builtin("fs") as { readdirSync(p: string, o: { withFileTypes: true }): { name: string; isDirectory(): boolean }[]; existsSync(p: string): boolean };
    const list: string[] = [];
    const cwd = sys().cwd;
    if (/^\.{0,2}\//.test(part)) {
      const slash = part.lastIndexOf("/");
      const dir = part.slice(0, slash + 1), rest = part.slice(slash + 1);
      const real = dir.startsWith("/") ? dir : `${cwd}/${dir}`;
      try {
        for (const e of fs.readdirSync(real, { withFileTypes: true })) {
          if (!e.name.startsWith(rest) || (e.name.startsWith(".") && !rest.startsWith("."))) continue;
          if (e.isDirectory()) list.push(`${dir}${e.name}/`);
          else if (/\.(?:[cm]?js|json|node|[cm]?ts)$/.test(e.name)) list.push(`${dir}${e.name.replace(/\.(?:js|json|node|ts)$/, "")}`);
        }
      } catch { /* not a directory */ }
      return [[...new Set(list)].sort(), part];
    }
    const groups: string[] = [];
    for (const n of builtinModules) if (!n.startsWith("_")) groups.push(n);
    const packages: string[] = [];
    for (let d = cwd; ; d = d.slice(0, d.lastIndexOf("/")) || "/") {
      const nm = `${d === "/" ? "" : d}/node_modules`;
      try {
        for (const e of fs.readdirSync(nm, { withFileTypes: true })) {
          if (e.name.startsWith(".")) continue;
          if (e.name.startsWith("@")) { try { for (const s of fs.readdirSync(`${nm}/${e.name}`, { withFileTypes: true })) packages.push(`${e.name}/${s.name}`); } catch { /* none */ } } else packages.push(e.name);
        }
      } catch { /* none here */ }
      if (d === "/") break;
    }
    const pick = (l: string[]) => [...new Set(l.filter((n) => n.startsWith(part)))].sort();
    const a = pick(groups), b = pick(packages.filter((n) => !groups.includes(n)));
    return [[...a, ...(a.length && b.length ? [""] : []), ...b], part];
  }

  #uncaught(e: unknown): string {
    if (e instanceof Error) {
      const lines = String(e.stack ?? `${e.name}: ${e.message}`).split("\n");
      // The error's own lines and the frames in the session's own code; not the machinery under it.
      const head: string[] = [], frames: string[] = [];
      for (const l of lines) { if (/^\s+at /.test(l)) { if (/\bREPL\d+/.test(l)) frames.push(l); } else head.push(l); }
      return `Uncaught ${[...head, ...frames].join("\n")}`;
    }
    return `Uncaught ${this.#writer(e)}`;
  }

  /** One input's value: an expression if it is one, else statements; await at the top level. */
  async #evaluate(code: string, file: string): Promise<unknown> {
    const sourceUrl = `\n//# sourceURL=${file}`;
    const trimmed = code.trim();
    const g = (src: string): unknown => (0, eval)(src + sourceUrl);
    // `const x = 1` and `class A {}` stay in the session: indirect eval keeps `var` and functions only.
    const persist = (s: string): string => s.replace(/^(\s*)(?:const|let)(\s)/, "$1var$2").replace(/^(\s*)class\s+([A-Za-z_$][\w$]*)/, "$1var $2 = class $2");
    const hasAwait = /\bawait\b/.test(code);
    if (hasAwait) {
      const decl = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([\s\S]*?);?\s*$/.exec(trimmed);
      try {
        if (decl) { const v = await (g(`(async () => (\n${decl[2]}\n))()`) as Promise<unknown>); Object.defineProperty(this.context, decl[1]!, { value: v, configurable: true, writable: true, enumerable: true }); return undefined; }
        return await (g(`(async () => (\n${code}\n))()`) as Promise<unknown>);
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        return await (g(`(async () => {\n${code}\n})()`) as Promise<unknown>);
      }
    }
    // A line that is an object literal is one, not a block.
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) { try { return g(`(${trimmed}\n)`); } catch (e) { if (!(e instanceof SyntaxError)) throw e; } }
    return g(persist(code));
  }
}

const KEYWORDS = ["async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "export", "extends",
  "false", "finally", "for", "function", "if", "import", "in", "instanceof", "let", "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
  "typeof", "undefined", "var", "void", "while", "with", "yield"];

export function start(options?: string | ReplOptions): ReplServer {
  const r = new ReplServer(typeof options === "string" ? { prompt: options } : options ?? {});
  r.displayPrompt();
  return r;
}

export function banner(): string { return `Welcome to Node.js v${NODE_VERSION}.\nType ".help" for more information.\n`; }

export function makeRepl(): Record<string, unknown> {
  return {
    start, REPLServer: ReplServer, REPL_MODE_SLOPPY: Symbol("repl-sloppy"), REPL_MODE_STRICT: Symbol("repl-strict"),
    builtinModules, Recoverable: class Recoverable extends SyntaxError { err: Error; constructor(err: Error) { super(err.message); this.err = err; } },
    writer: (v: unknown) => inspect(v, { colors: false, showProxy: true }),
  };
}
