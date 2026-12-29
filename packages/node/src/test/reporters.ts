// node:test/reporters: spec, tap, dot and junit. What they write is Node's to the character, so its own
// (lib/internal/test_runner/reporter/) are followed closely, rewritten in TypeScript (packages/node/NOTICE).
// Read when a reporter is first wanted (see runner.ts).
import type { Lib } from "../test.ts";

export interface Event {
  type: string;
  data: {
    name: string; nesting: number; testNumber: number; message: string; count: number; level?: string; file?: string; line?: number; column?: number; classname?: string;
    skip?: string | boolean; todo?: string | boolean; expectFailure?: string | boolean; details?: { duration_ms: number; type?: string; error?: unknown };
    tests: { name: string; nesting: number; file?: string; line?: number; column?: number }[];
  };
}
type Source = AsyncIterable<Event>;
type Data = Event["data"];

export function make(lib: Lib) {
  const { Transform } = lib.builtin("stream") as typeof import("../lib/stream.ts");
  const { inspect } = lib.builtin("util") as { inspect(v: unknown, o?: object): string };
  const path = lib.builtin("path") as { relative(a: string, b: string): string };
  const process = lib.builtin("process") as { cwd(): string; stdout: { columns?: number } };
  const on = lib.coloured(), code = (n: number) => (on ? `\x1b[${n}m` : "");
  const red = code(31), green = code(32), yellow = code(33), blue = code(34), white = code(39), gray = code(90), reset = code(0);
  const LINE = /\r?\n/;
  const kind = (e: unknown) => (e as { failureType?: string } | undefined)?.failureType;

  // ---- spec, and what dot shares with it ----

  const SYMBOLS: Record<string, string> = { "test:fail": "\u2716 ", "test:pass": "\u2714 ", "test:diagnostic": "\u2139 " };
  const LEVELS: Record<string, string> = { info: blue, warn: yellow, error: red };
  const indent = (n: number) => "  ".repeat(n);
  function describe(type: string, d: Data, errors = true, prefix = "", pad = ""): string {
    let colour = type === "test:fail" ? red : green, symbol = SYMBOLS[type]!;
    let title = `${d.name}${d.details?.duration_ms ? ` ${gray}(${d.details.duration_ms}ms)${white}` : ""}`;
    const said = (v: unknown, or: string) => (typeof v === "string" && v ? v : or);
    if (d.skip !== undefined) {
      title += ` # ${said(d.skip, "SKIP")}`;
      colour = gray;
      symbol = "\uFE63 ";
    } else if (d.todo !== undefined) {
      title += ` # ${said(d.todo, "TODO")}`;
      if (type === "test:fail") { colour = yellow; symbol = "\u26A0 "; }
    } else if (d.expectFailure !== undefined) title += " # EXPECTED FAILURE";
    let err = "";
    if (errors && d.details?.error) {
      const e = d.details.error as { code?: string; cause?: unknown };
      err = `\n${pad}  ${inspect(lib.shown(e.code === "ERR_TEST_FAILURE" ? e.cause : e), { colors: on, breakLength: Infinity }).split(LINE).join(`\n${pad}  `)}\n`;
    }
    return `${prefix}${pad}${colour}${symbol}${title}${white}${err}`;
  }

  class Spec extends Transform {
    /** The starts not yet written, the innermost first: a suite's line is written before its first result. */
    #started: Data[] = [];
    #failed: Data[] = [];
    constructor() { super({ writableObjectMode: true }); }
    #place(d: { file?: string; line?: number; column?: number }): string { return `${path.relative(process.cwd(), d.file!)}:${d.line}:${d.column}`; }
    #failures(): string {
      if (this.#failed.length === 0) return "";
      const out = [`\n${red}${SYMBOLS["test:fail"]}failing tests:${white}\n`];
      for (const t of this.#failed) {
        if (t.file) out.push(`test at ${this.#place(t)}`);
        out.push(describe("test:fail", t));
      }
      this.#failed = [];
      return out.join("\n");
    }
    #text({ type, data }: Event): string | undefined {
      switch (type) {
        case "test:fail": case "test:pass": {
          if (type === "test:fail" && kind(data.details?.error) !== "subtestsFailed") this.#failed.push(data);
          this.#started.shift();
          const prefix = this.#started.reverse().map((p) => `${indent(p.nesting)}\u25B6 ${p.name}\n`).join("");
          this.#started = [];
          return `${describe(type, data, false, prefix, indent(data.nesting))}\n`;
        }
        case "test:start": this.#started.unshift(data); return;
        case "test:stderr": case "test:stdout": return data.message;
        case "test:diagnostic": return `${LEVELS[data.level ?? "info"] ?? blue}${indent(data.nesting)}${SYMBOLS[type]}${data.message}${white}\n`;
        // (Only the whole run's: a file's own names the file.)
        case "test:summary": return data.file === undefined ? this.#failures() : undefined;
        case "test:interrupted":
          return `\n${yellow}Interrupted while running:${white}\n\n${data.tests.map((t) => `${indent(t.nesting)}\u26A0 ${t.name}${t.file ? ` ${gray}(${this.#place(t)})${white}` : ""}`).join("\n")}\n`;
      }
    }
    override _transform(event: unknown, _enc: string, done: (e?: Error | null, v?: unknown) => void): void { done(null, this.#text(event as Event) || undefined); }
    override _flush(done: (e?: Error | null, v?: unknown) => void): void { done(null, this.#failures() || undefined); }
  }

  // ---- dot ----

  async function* dot(source: Source): AsyncGenerator<string> {
    const width = () => Math.max(process.stdout.columns ?? 20, 20);
    let n = 0, columns = width();
    const failed: Data[] = [], errors: string[] = [];
    for await (const { type, data } of source) {
      if (type === "test:diagnostic" && data.level === "error") errors.push(data.message);
      if (type !== "test:pass" && type !== "test:fail") continue;
      yield type === "test:pass" ? `${green}.${reset}` : `${red}X${reset}`;
      if (type === "test:fail") failed.push(data);
      if (++n === columns) { yield "\n"; columns = width(); n = 0; }
    }
    yield "\n";
    for (const m of errors) yield `${red}${SYMBOLS["test:diagnostic"]}${m}${white}\n`;
    if (failed.length > 0) yield `\n${red}Failed tests:${white}\n\n`;
    for (const t of failed) yield describe("test:fail", t);
  }

  // ---- tap ----

  const quoted = (v: unknown) => inspect(v, { colors: false, breakLength: Infinity });
  const ESCAPES: Record<string, string> = { "\b": "\\b", "\f": "\\f", "\t": "\\t", "\n": "\\n", "\r": "\\r", "\v": "\\v", "#": "\\#", "\\": "\\\\" };
  // (As Node, which doubles the backslashes of its own escapes.)
  const tapEscape = (s: string) => s.replace(/[\b\f\t\n\r\v]/g, (c) => ESCAPES[c]!).replace(/[\\#]/g, (c) => ESCAPES[c]!);
  const pad = (n: number) => "    ".repeat(n);
  async function* tap(source: Source): AsyncGenerator<string> {
    yield "TAP version 13\n";
    for await (const { type, data: d } of source) {
      const by = pad(d.nesting);
      switch (type) {
        case "test:fail": case "test:pass": {
          const note = (word: string, v: unknown) => ` # ${word}${typeof v === "string" && v ? ` ${tapEscape(v)}` : ""}`;
          yield `${by}${type === "test:pass" ? "ok" : "not ok"} ${d.testNumber}${d.name ? ` ${tapEscape(`- ${d.name}`)}` : ""}${d.skip !== undefined ? note("SKIP", d.skip) : d.todo !== undefined ? note("TODO", d.todo) : d.expectFailure !== undefined ? note("EXPECTED FAILURE", d.expectFailure) : ""}\n`;
          yield `${by}  ---\n${yaml(by, "duration_ms", d.details?.duration_ms)}${yaml(by, "type", d.details?.type)}${type === "test:fail" && d.file ? yaml(by, "location", `${d.file}:${d.line}:${d.column}`) : ""}${yaml(by, null, d.details?.error)}${by}  ...\n`;
          break;
        }
        case "test:plan": yield `${by}1..${d.count}\n`; break;
        case "test:start": yield `${by}# Subtest: ${tapEscape(d.name)}\n`; break;
        case "test:stderr": case "test:stdout":
          for (const line of d.message.split(LINE)) if (line) yield `# ${tapEscape(line)}\n`;
          break;
        case "test:diagnostic": yield `${by}# ${tapEscape(d.message)}\n`; break;
        case "test:interrupted": for (const t of d.tests) yield `# ${tapEscape(`Interrupted while running: ${t.name}${t.file ? ` at ${t.file}:${t.line}:${t.column}` : ""}`)}\n`; break;
      }
    }
  }
  const UNWRAPPED = new Set(["testCodeFailure", "hookFailed", "uncaughtException", "unhandledRejection"]);
  const compares = (v: unknown): v is { expected: unknown; actual: unknown; operator?: string } => !!v && typeof v === "object" && "expected" in v && "actual" in v;
  function yaml(by: string, name: string | null, value: unknown, seen = new Set<unknown>()): string {
    if (value === undefined) return "";
    const prefix = `${by}  ${name}:`;
    if (value === null) return `${prefix} ~\n`;
    if (typeof value !== "object") {
      const lines = typeof value === "string" ? value.split(LINE) : [];
      return lines.length < 2 ? `${prefix} ${quoted(value)}\n` : `${prefix} |-\n${lines.map((l) => `${by}    ${l}\n`).join("")}`;
    }
    seen.add(value);
    const isError = value instanceof Error;
    let out = "", inner = by;
    if (name !== null) { out = `${prefix}${value instanceof Date ? ` ${value.toISOString()}` : ""}\n`; inner += "  "; }
    for (const [k, v] of Object.entries(value)) {
      if (isError && (k === "cause" || k === "code")) continue;
      out += seen.has(v) ? `${inner}  ${k}: <Circular>\n` : yaml(inner, k, v, seen);
    }
    if (!isError) return out;
    // A test's own error is the cause of the runner's: it is what is shown.
    type E = Error & { code?: string; failureType?: string };
    const e = value as E, cause = e.code === "ERR_TEST_FAILURE" && UNWRAPPED.has(e.failureType!) ? (e.cause as E | undefined) : undefined;
    const errName = cause?.name ?? e.name, errCode = cause?.code ?? e.code;
    const part = (k: string, v: unknown, s = seen) => { out += yaml(by, k, v, s); };
    part("error", cause?.message ?? e.message ?? "<unknown error>");
    if (errCode) part("code", errCode);
    if (errName && errName !== "Error") part("name", errName);
    const c = compares(cause) ? cause : compares(e) ? e : null;
    if (c) {
      part("expected", c.expected, new Set(seen));
      part("actual", c.actual, new Set(seen));
      if (c.operator) part("operator", c.operator);
    }
    const stack = (lib.shown(cause?.stack ? cause : e) as Error).stack;
    const frames = typeof stack === "string" ? stack.split(LINE).filter((l) => /^ {4}at ./.test(l)).map((l) => l.slice(7)) : [];
    if (frames.length) out += `${by}  stack: |-\n${frames.map((f) => `${by}    ${f}\n`).join("")}`;
    return out;
  }

  // ---- junit ----

  interface Node { tag?: string; attrs: Record<string, unknown>; nesting: number; parent: Node | null; children: (Node | string)[]; comment?: string }
  const content = (s: string) => s.replace(/&(?!#\d{1,7};)/g, "&amp;").replace(/</g, "&lt;");
  function xml(n: Node | string): string {
    if (typeof n === "string") return `${content(n)}\n`;
    const by = "\t".repeat(n.nesting + 1);
    if (n.comment !== undefined) return `${by}<!-- ${n.comment.replace(/--/g, "&#45;&#45;")} -->\n`;
    const attrs = Object.entries(n.attrs).map(([k, v]) => `${k}="${content(String(v)).replace(/\n/g, "&#10;").replace(/"/g, "&quot;")}"`).join(" ");
    return n.children.length ? `${by}<${n.tag} ${attrs}>\n${n.children.map(xml).join("")}${by}</${n.tag}>\n` : `${by}<${n.tag} ${attrs}/>\n`;
  }
  async function* junit(source: Source): AsyncGenerator<string> {
    yield '<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n';
    const { hostname } = lib.builtin("os") as { hostname(): string };
    let suite: Node | null = null;
    const roots: Node[] = [];
    const start = (d: { name: string; nesting: number }): Node => {
      const n: Node = { attrs: { name: d.name }, nesting: d.nesting, parent: suite, children: [] };
      (suite?.children ?? roots).push(n);
      return (suite = n);
    };
    const has = (n: Node, tag: string, attr: string) => n.children.some((c) => typeof c !== "string" && c.tag === tag) || !!n.attrs[attr];
    for await (const { type, data: d } of source) {
      if (type === "test:start") start(d);
      else if (type === "test:diagnostic") (suite?.children ?? roots).push({ attrs: {}, nesting: d.nesting, parent: null, children: [], comment: d.message });
      else if (type === "test:pass" || type === "test:fail") {
        let t: Node = suite ?? start({ name: "root", nesting: 0 });
        if (t.attrs.name !== d.name || t.nesting !== d.nesting) t = start(d);
        suite = t.parent;
        const ms = d.details!.duration_ms, tests = t.children.filter((c): c is Node => typeof c !== "string" && c.comment === undefined);
        t.attrs.time = (ms / 1000).toFixed(6);
        if (tests.length) {
          t.tag = "testsuite";
          Object.assign(t.attrs, { disabled: 0, errors: 0, tests: tests.length, failures: tests.filter((c) => has(c, "failure", "failures")).length, skipped: tests.filter((c) => has(c, "skipped", "skipped")).length,
            timestamp: new Date(Date.now() - ms).toISOString(), hostname: hostname() });
          continue;
        }
        t.tag = "testcase";
        t.attrs.classname = d.classname ?? "test";
        if (d.file) t.attrs.file = d.file;
        const add = (tag: string, attrs: Record<string, unknown>, children: string[] = []) => { t.children.push({ tag, attrs, nesting: d.nesting + 1, parent: t, children }); };
        if (d.skip) add("skipped", { type: "skipped", message: d.skip });
        if (d.todo) add("skipped", { type: "todo", message: d.todo });
        if (type === "test:fail") {
          const e = d.details!.error as (Error & { failureType?: string; code?: string }) | undefined;
          add("failure", { type: e?.failureType || e?.code, message: e?.message.trim() ?? "" }, [quoted(lib.shown(e))]);
          t.attrs.failure = e?.message ?? "";
        }
      }
    }
    for (const n of roots) yield xml(n);
    yield "</testsuites>\n";
  }

  return {
    dot, junit, tap,
    // (With or without `new`, as Node's.)
    spec: function spec() { return new Spec(); } as unknown as new () => Spec,
    lcov: function lcov(): never { throw lib.part("runner").refuse("The lcov reporter, and test coverage, are"); },
  };
}
