// node:console: Console writes what util.format makes to a stream (stdout, and stderr for warnings and errors), in
// colour on a terminal that has it, as Node's does. The global `console` is one over process.stdout and stderr.
import { nodeError } from "../errors.ts";
import { formatWithOptions, inspect, type InspectOptions } from "./inspect.ts";

interface Out { write(s: string): unknown; isTTY?: boolean; hasColors?(): boolean }
interface ConsoleOptions { stdout: Out; stderr?: Out; ignoreErrors?: boolean; colorMode?: boolean | "auto"; inspectOptions?: InspectOptions; groupIndentation?: number }

export class Console {
  #out: Out;
  #err: Out;
  #colorMode: boolean | "auto";
  #inspect: InspectOptions;
  #indent = "";
  #groupIndentation: number;
  #counts = new Map<string, number>();
  #timers = new Map<string, number>();

  constructor(stdout: Out | ConsoleOptions, stderr?: Out, ignoreErrors?: boolean) {
    const o: ConsoleOptions = stdout && typeof (stdout as Out).write === "function" ? { stdout: stdout as Out, ...(stderr ? { stderr } : {}), ...(ignoreErrors !== undefined ? { ignoreErrors } : {}) } : stdout as ConsoleOptions;
    if (!o?.stdout || typeof o.stdout.write !== "function") throw nodeError("ERR_CONSOLE_WRITABLE_STREAM", "The argument 'stdout' must be a writable stream", TypeError);
    this.#out = o.stdout;
    this.#err = o.stderr ?? o.stdout;
    this.#colorMode = o.colorMode ?? "auto";
    this.#inspect = o.inspectOptions ?? {};
    this.#groupIndentation = o.groupIndentation ?? 2;
    // Methods work unbound (`const { log } = console`), as Node's do.
    for (const name of Object.getOwnPropertyNames(Console.prototype)) {
      const v = (this as unknown as Record<string, unknown>)[name];
      if (name !== "constructor" && typeof v === "function") (this as unknown as Record<string, unknown>)[name] = v.bind(this);
    }
  }

  #colours(stream: Out): boolean {
    if (this.#colorMode !== "auto") return this.#colorMode;
    return !!stream.isTTY && (typeof stream.hasColors === "function" ? stream.hasColors() : false);
  }
  #write(stream: Out, args: unknown[]): void {
    let text = formatWithOptions({ ...this.#inspect, colors: this.#inspect.colors ?? this.#colours(stream) }, ...args);
    if (this.#indent) text = this.#indent + text.replaceAll("\n", `\n${this.#indent}`);
    try { stream.write(`${text}\n`); } catch { /* as ignoreErrors */ }
  }

  log(...args: unknown[]): void { this.#write(this.#out, args); }
  info(...args: unknown[]): void { this.#write(this.#out, args); }
  debug(...args: unknown[]): void { this.#write(this.#out, args); }
  warn(...args: unknown[]): void { this.#write(this.#err, args); }
  error(...args: unknown[]): void { this.#write(this.#err, args); }
  dir(obj: unknown, options?: InspectOptions): void {
    this.#write(this.#out, [inspect(obj, { customInspect: false, ...this.#inspect, colors: this.#colours(this.#out), ...options })]);
  }
  dirxml(...args: unknown[]): void { this.log(...args); }
  trace(...args: unknown[]): void {
    const e = { name: "Trace", message: formatWithOptions(this.#inspect, ...args) } as Error;
    Error.captureStackTrace?.(e, this.trace);
    this.#write(this.#err, [e.stack ?? `Trace: ${e.message}`]);
  }
  assert(ok: unknown, ...args: unknown[]): void {
    if (ok) return;
    if (typeof args[0] === "string") args[0] = `Assertion failed: ${args[0]}`;
    else args.unshift("Assertion failed");
    this.warn(...args);
  }
  count(label = "default"): void {
    const n = (this.#counts.get(String(label)) ?? 0) + 1;
    this.#counts.set(String(label), n);
    this.log(`${label}: ${n}`);
  }
  countReset(label = "default"): void {
    if (!this.#counts.has(String(label))) { this.warn(`Count for '${label}' does not exist`); return; }
    this.#counts.set(String(label), 0);
  }
  group(...label: unknown[]): void { if (label.length) this.log(...label); this.#indent += " ".repeat(this.#groupIndentation); }
  groupCollapsed(...label: unknown[]): void { this.group(...label); }
  groupEnd(): void { this.#indent = this.#indent.slice(0, Math.max(0, this.#indent.length - this.#groupIndentation)); }
  time(label = "default"): void {
    if (this.#timers.has(String(label))) { this.warn(`Warning: Label '${label}' already exists for console.time()`); return; }
    this.#timers.set(String(label), performance.now());
  }
  timeEnd(label = "default"): void { if (this.#timeLog(String(label), [])) this.#timers.delete(String(label)); }
  timeLog(label = "default", ...data: unknown[]): void { this.#timeLog(String(label), data); }
  #timeLog(label: string, data: unknown[]): boolean {
    const start = this.#timers.get(label);
    if (start === undefined) { this.warn(`Warning: No such label '${label}' for console.time${data.length ? "Log" : "End"}()`); return false; }
    this.log(`${label}: ${formatTime(performance.now() - start)}`, ...data);
    return true;
  }
  table(data: unknown, properties?: string[]): void {
    if (data === null || typeof data !== "object") { this.log(data); return; }
    const rows = data instanceof Map ? [...data.entries()].map(([k, v]) => [inspect(k), v] as const) : Object.entries(data as object);
    const columns: string[] = [];
    let values = false;
    for (const [, v] of rows) {
      if (v !== null && typeof v === "object") { for (const k of Object.keys(v)) if (!columns.includes(k) && (!properties || properties.includes(k))) columns.push(k); }
      else values = true;
    }
    const head = ["(index)", ...columns, ...(values ? ["Values"] : [])];
    const show = (v: unknown) => (v === undefined ? "" : inspect(v, { depth: 1, breakLength: Infinity, compact: true }));
    const body = rows.map(([k, v]) => [String(k), ...columns.map((c) => (v !== null && typeof v === "object" && c in (v as object) ? show((v as Record<string, unknown>)[c]) : "")), ...(values ? [v !== null && typeof v === "object" ? "" : show(v)] : [])]);
    const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)) + 2);
    const line = (l: string, m: string, r: string) => l + widths.map((w) => "─".repeat(w)).join(m) + r;
    const row = (cells: string[]) => `│${cells.map((c, i) => { const pad = widths[i]! - c.length; return " ".repeat(Math.floor(pad / 2)) + c + " ".repeat(Math.ceil(pad / 2)); }).join("│")}│`;
    this.log([line("┌", "┬", "┐"), row(head), line("├", "┼", "┤"), ...body.map(row), line("└", "┴", "┘")].join("\n"));
  }
  profile(): void {}
  profileEnd(): void {}
  timeStamp(): void {}
  clear(): void { if (this.#out.isTTY) this.#out.write("\u001b[1;1H\u001b[0J"); }
}

function formatTime(ms: number): string {
  if (ms >= 3600_000) return `${(ms / 3600_000).toFixed(3)}h`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(3)}min`;
  if (ms >= 1000) return `${(ms / 1000).toFixed(3)}s`;
  return `${ms.toFixed(3)}ms`;
}
