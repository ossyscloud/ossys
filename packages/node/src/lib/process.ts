// The `process` object: arguments, environment, directory, exit, signals, the standard streams, warnings, times and
// ids. Signals the program listens for are told to the kernel as handled; the rest keep their default action, so
// Ctrl-C ends a Node program as it ends Node.
import { argType, nodeError, sysError } from "../errors.ts";
import { loop } from "../loop.ts";
import { addonError, hintFor } from "../loader/resolve.ts";
import { builtin, builtinName, isBuiltin, isLater } from "../registry.ts";
import { resolvePath, signalName, sys, SIGNALS } from "../sys.ts";
import { EventEmitter, hooks as eventHooks } from "./events.ts";
import { inspect, stackText } from "./inspect.ts";
import { FdReadStream, FdWriteStream, isatty, ReadStream, restoreTerminals, WriteStream } from "./tty.ts";
import { host as utilHost } from "./util.ts";

/** The Node version OSSys's runtime stands for (a Node 24 LTS: the built-ins and their behaviour follow it). */
// (The task manager's System info names it too: PERSONALITIES in packages/apps/Utilities/!Tasks/!RunImage.c.)
export const NODE_VERSION = "24.11.1";
export const VERSIONS: Record<string, string> = {
  node: NODE_VERSION, acorn: "8.15.0", ada: "3.3.0", ares: "1.34.5", brotli: "1.1.0", cjs_module_lexer: "2.1.0", llhttp: "9.3.0",
  modules: "137", napi: "10", nghttp2: "1.64.0", openssl: "3.5.4", simdjson: "4.1.0", simdutf: "6.4.2", undici: "7.16.0",
  unicode: "16.0", uv: "1.51.0", uvwasi: "0.0.23", v8: "13.6.233.10-node.30", zlib: "1.3.1", ossys: "0.1.0",
};
/** Signals whose default action does not end the process. */
const HARMLESS = new Set([SIGNALS.SIGCHLD, SIGNALS.SIGCONT, SIGNALS.SIGURG, SIGNALS.SIGWINCH]);

export interface NodeProcess extends EventEmitter {
  [key: string]: unknown;
  argv: string[];
  env: Record<string, string>;
  exitCode: number | undefined;
  stdout: FdWriteStream;
  stderr: FdWriteStream;
  stdin: FdReadStream;
  pid: number;
  exit(code?: number): never;
  emitWarning(w: string | Error, type?: unknown, code?: string): void;
}

let proc: NodeProcess | null = null;
export function processObject(): NodeProcess {
  if (!proc) throw new Error("process is not made yet");
  return proc;
}

interface Made { argv: string[]; execArgv: string[]; env: [string, string][]; noWarnings: boolean; noDeprecation: boolean; traceWarnings: boolean }

export function makeProcess(m: Made): NodeProcess {
  const s = sys();
  const p = new EventEmitter() as unknown as NodeProcess;
  proc = p;

  // process.env: values are kept as strings, as Node keeps them.
  const envStore: Record<string, string> = Object.create(null);
  for (const [k, v] of m.env) envStore[k] = v;
  const env = new Proxy(envStore, {
    set(t, k, v) { if (typeof k === "symbol") throw nodeError("ERR_INVALID_ARG_TYPE", "Cannot convert a Symbol value to a string", TypeError); t[k] = String(v); return true; },
    defineProperty(t, k, d) { if (typeof k === "string" && "value" in d) { t[k] = String(d.value); return true; } return false; },
  });

  let exiting = false;
  let exitCode: number | undefined;
  let warned = false;
  let captureCallback: ((e: unknown) => void) | null = null;
  const start = performance.now();
  const streams: { stdin?: FdReadStream; stdout?: FdWriteStream; stderr?: FdWriteStream } = {};

  const emitWarning = (w: string | Error, type?: unknown, code?: string, ctor?: unknown): void => {
    void ctor;
    let warning: Error;
    if (typeof type === "object" && type !== null) { const o = type as { type?: string; code?: string; detail?: string }; type = o.type; code = o.code; }
    if (typeof w === "string") {
      warning = new Error(w);
      warning.name = typeof type === "string" ? type : "Warning";
      if (code) (warning as Error & { code: string }).code = code;
    } else if (w instanceof Error) warning = w;
    else throw argType("warning", "of type string or an instance of Error", w);
    if (warning.name === "DeprecationWarning" && (m.noDeprecation || p.noDeprecation)) return;
    loop.nextTick(() => {
      p.emit("warning", warning);
      if (m.noWarnings) return;
      const codeText = (warning as Error & { code?: string }).code ? `[${(warning as Error & { code?: string }).code}] ` : "";
      let text = `(node:${s.pid}) ${codeText}${m.traceWarnings && warning.stack ? warning.stack : `${warning.name}: ${warning.message}`}\n`;
      if (!warned && !m.traceWarnings) { warned = true; text += "(Use `node --trace-warnings ...` to show where the warning was created)\n"; }
      try { p.stderr.write(text); } catch { /* nowhere to say it */ }
    }, []);
  };
  eventHooks.warn = (w) => emitWarning(w);
  utilHost.env = () => envStore;
  utilHost.argv = () => p.argv;
  utilHost.warn = (w, type, code) => emitWarning(w, type, code);
  utilHost.noDeprecation = () => m.noDeprecation || !!p.noDeprecation;

  const hrtime = (prev?: [number, number]): [number, number] => {
    const t = performance.timeOrigin + performance.now() - s.boot;
    let sec = Math.floor(t / 1000), ns = Math.floor((t % 1000) * 1e6);
    if (prev) { sec -= prev[0]; ns -= prev[1]; if (ns < 0) { sec--; ns += 1e9; } }
    return [sec, ns];
  };
  hrtime.bigint = () => BigInt(Math.round((performance.timeOrigin + performance.now() - s.boot) * 1e6));

  const exit = (code?: number | string | null): never => {
    if (code !== undefined && code !== null) p.exitCode = code as number;
    if (!exiting) {
      exiting = true;
      p._exiting = true;
      try { p.emit("exit", exitCode ?? 0); } catch (e) { report(e); exitCode = 7; }
    }
    restoreTerminals();
    return s.exit(exitCode ?? 0);
  };

  /** Prints what Node prints for an error nothing caught. */
  const report = (e: unknown, rejection = false): void => {
    let text: string;
    if (e instanceof Error) {
      text = `${sourceContext(e)}${inspect(cleanStack(e))}\n`;
    } else if (rejection) {
      text = `${inspect(Object.assign(new Error(`This error originated either by throwing inside of an async function without a catch block, or by rejecting a promise which was not handled with .catch(). The promise rejected with the reason "${inspect(e)}".`), { name: "UnhandledPromiseRejection", code: "ERR_UNHANDLED_REJECTION", stack: undefined as unknown as string }))}\n`;
      text = text.replace(/^\[Error: /, "[UnhandledPromiseRejection: ");
    } else text = `Uncaught ${inspect(e)}\n(Use \`node --trace-uncaught ...\` to show where the exception was thrown)\n`;
    try { p.stderr.write(`${text}${hintFor(e)}\nNode.js v${NODE_VERSION}\n`); } catch { /* nowhere to say it */ }
  };
  /** An error nothing caught: to uncaughtException's listeners, else said and the process ended with 1. */
  const fatal = (e: unknown, origin: "uncaughtException" | "unhandledRejection" = "uncaughtException"): void => {
    if (captureCallback) { captureCallback(e); return; }
    if (p.listenerCount("uncaughtException") > 0) {
      try { p.emit("uncaughtException", e, origin); } catch (again) { report(again); exit(7); }
      return;
    }
    // (A worker thread's goes to its Worker, as an 'error' event there: lib/worker_threads.ts.)
    if (typeof p._threadFatal === "function") { (p._threadFatal as (e: unknown) => void)(e); return; }
    p.emit("uncaughtExceptionMonitor", e, origin);
    report(e, origin === "unhandledRejection");
    exitCode = 1;
    exit();
  };
  p._fatal = fatal;

  // Signals: handled while listened for (and SIGWINCH while a terminal is written to); dispatched by the loop.
  const signalOf = (ev: unknown) => (typeof ev === "string" && ev.startsWith("SIG") ? SIGNALS[ev] : undefined);
  p.on("newListener", (ev: string) => { const n = signalOf(ev); if (n !== undefined && n !== SIGNALS.SIGKILL && n !== SIGNALS.SIGSTOP) s.setCaught(n, true); });
  p.on("removeListener", (ev: string) => {
    const n = signalOf(ev);
    if (n !== undefined && p.listenerCount(ev) === 0 && !(n === SIGNALS.SIGWINCH && (isatty(1) || isatty(2)))) s.setCaught(n, false);
  });
  if (isatty(1) || isatty(2)) s.setCaught(SIGNALS.SIGWINCH!, true);
  loop.onSignals = (signals) => {
    for (const n of signals) {
      const name = signalName(n) ?? `SIG${n}`;
      if (n === SIGNALS.SIGWINCH) {
        for (const st of [streams.stdout, streams.stderr]) if (st instanceof WriteStream) st._refreshSize();
      }
      if (p.listenerCount(name) > 0) p.emit(name, name, n);
      else if (!HARMLESS.has(n)) {
        // Nobody listens any more: the default action, as the kernel takes it (the terminal put back first).
        restoreTerminals();
        s.setCaught(n, false);
        s.kernel.kill(s.pid, n);
      }
    }
  };
  loop.onError = (e) => fatal(e);

  const id = (v: number) => () => v;
  const notPermitted = (call: string) => (want: number) => { if (want !== s.uid && want !== (call.includes("gid") ? s.gid : s.uid)) throw sysError("EPERM", call); };

  Object.defineProperties(p, {
    exitCode: {
      get: () => exitCode,
      set: (v: unknown) => {
        if (v === undefined || v === null) { exitCode = undefined; return; }
        const n = typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : v;
        if (typeof n !== "number" || !Number.isInteger(n)) throw argType("code", "of type number", v);
        exitCode = n;
      },
      enumerable: true, configurable: true,
    },
    stdout: { get: () => (streams.stdout ??= stdioWrite(1)), enumerable: true, configurable: true },
    stderr: { get: () => (streams.stderr ??= stdioWrite(2)), enumerable: true, configurable: true },
    stdin: { get: () => (streams.stdin ??= stdioRead()), enumerable: true, configurable: true },
    ppid: { get: () => s.ppid, enumerable: true, configurable: true },
    env: { value: env, writable: true, enumerable: true, configurable: true },
    [Symbol.toStringTag]: { value: "process", enumerable: false, writable: true, configurable: true },
  });

  Object.assign(p, {
    title: "node",
    version: `v${NODE_VERSION}`,
    versions: { ...VERSIONS },
    arch: "wasm32",
    platform: "linux",
    release: { name: "node", lts: "Krypton", sourceUrl: "", headersUrl: "" },
    argv: m.argv,
    argv0: "node",
    execArgv: m.execArgv,
    execPath: "/usr/bin/node",
    pid: s.pid,
    features: { inspector: false, debug: false, uv: true, ipv6: true, tls_alpn: false, tls_sni: false, tls_ocsp: false, tls: false, cached_builtins: true, require_module: true, typescript: false },
    config: { target_defaults: {}, variables: { host_arch: "wasm32", node_shared: false, napi_build_version: "10" } },
    allowedNodeEnvironmentFlags: new Set<string>(),
    noDeprecation: m.noDeprecation,
    throwDeprecation: false,
    traceDeprecation: false,
    debugPort: 9229,
    connected: false,
    sourceMapsEnabled: false,
    report: { getReport: () => ({}), writeReport: () => "", directory: "", filename: "" },
    permission: { has: () => true },
    finalization: { register() {}, registerBeforeExit() {}, unregister() {} },
    cwd: () => s.cwd,
    chdir(dir: unknown) {
      if (typeof dir !== "string") throw argType("directory", "of type string", dir);
      const target = s.abs(dir);
      const r = s.root.statAt(s.walk(dir));
      if (!r.ok) throw Object.assign(sysError(r.error, "chdir", dir), { message: `${sysError(r.error, "chdir").message.split(",")[0]}, chdir ${s.cwd} -> '${dir}'`, dest: dir });
      if (r.value.kind !== "directory") throw sysError("ENOTDIR", "chdir", s.cwd, dir);
      const real = s.root.realPathAt(s.walk(dir));
      s.cwd = real.ok ? (real.value.startsWith("/") ? real.value : `/${real.value}`) : target;
    },
    exit,
    reallyExit: (code?: number) => { restoreTerminals(); s.exit(code ?? 0); },
    abort: () => { restoreTerminals(); s.setCaught(SIGNALS.SIGABRT!, false); s.kernel.kill(s.pid, SIGNALS.SIGABRT!); s.exit(134); },
    kill(pid: number, sig: string | number = "SIGTERM") {
      if (typeof pid !== "number" || !Number.isInteger(pid)) throw argType("pid", "of type number", pid);
      const n = typeof sig === "number" ? sig : SIGNALS[sig];
      if (n === undefined) throw nodeError("ERR_UNKNOWN_SIGNAL", `Unknown signal: ${sig}`, TypeError);
      const r = s.kernel.kill(pid, n);
      if (!r.ok) throw sysError(r.error === "not-found" ? "ESRCH" : r.error === "denied" ? "EPERM" : "EINVAL", "kill");
      return true;
    },
    nextTick(fn: (...a: unknown[]) => void, ...args: unknown[]) {
      if (typeof fn !== "function") throw argType("callback", "of type function", fn);
      loop.nextTick(fn, args);
    },
    emitWarning,
    hrtime,
    uptime: () => (performance.now() - start) / 1000,
    cpuUsage(prev?: { user: number; system: number }) {
      let t = { user: 0, system: 0 };
      try { const c = s.kernel.times(); t = { user: Number(c.user), system: Number(c.system) }; } catch { /* the kernel did not say */ }
      return prev ? { user: t.user - prev.user, system: t.system - prev.system } : t;
    },
    threadCpuUsage(prev?: { user: number; system: number }) { return (p.cpuUsage as (x?: unknown) => unknown)(prev); },
    resourceUsage() {
      const c = (p.cpuUsage as () => { user: number; system: number })();
      return { userCPUTime: c.user, systemCPUTime: c.system, maxRSS: 0, sharedMemorySize: 0, unsharedDataSize: 0, unsharedStackSize: 0, minorPageFault: 0, majorPageFault: 0, swappedOut: 0, fsRead: 0, fsWrite: 0, ipcSent: 0, ipcReceived: 0, signalsCount: 0, voluntaryContextSwitches: 0, involuntaryContextSwitches: 0 };
    },
    memoryUsage: Object.assign(() => {
      const used = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
      return { rss: used?.totalJSHeapSize ?? 0, heapTotal: used?.totalJSHeapSize ?? 0, heapUsed: used?.usedJSHeapSize ?? 0, external: 0, arrayBuffers: 0 };
    }, { rss: () => (performance as unknown as { memory?: { totalJSHeapSize: number } }).memory?.totalJSHeapSize ?? 0 }),
    constrainedMemory: () => 0,
    availableMemory: () => 2 ** 30,
    umask(mask?: number | string) {
      const was = s.umask;
      if (mask !== undefined) s.umask = (typeof mask === "string" ? parseInt(mask, 8) : mask) & 0o777;
      return was;
    },
    getuid: id(s.uid), geteuid: id(s.uid), getgid: id(s.gid), getegid: id(s.gid),
    getgroups: () => [s.gid, ...s.groups],
    setuid: notPermitted("setuid"), seteuid: notPermitted("seteuid"), setgid: notPermitted("setgid"), setegid: notPermitted("setegid"),
    setgroups: () => { throw sysError("EPERM", "setgroups"); },
    initgroups: () => { throw sysError("EPERM", "initgroups"); },
    /** A built-in module by its name, or undefined for one that is not here (those Node has and OSSys has not among them). */
    getBuiltinModule(id: unknown) {
      if (typeof id !== "string") throw argType("id", "of type string", id);
      const name = isBuiltin(id) ? builtinName(id) : null;
      return name === null || isLater(name) ? undefined : builtin(name);
    },
    // (Only 'constants', which Emscripten's file system reads for the open flags: what os, fs, crypto and zlib give.)
    binding: (name: string) => {
      if (name !== "constants") throw nodeError("ERR_INVALID_MODULE", `No such module: ${name}`);
      const c = (m: string) => (builtin(m) as { constants?: Record<string, unknown> }).constants ?? {};
      return { os: c("os"), fs: c("fs"), crypto: c("crypto"), zlib: c("zlib"), trace: {} };
    },
    _linkedBinding: (name: string) => { throw nodeError("ERR_INVALID_MODULE", `No such binding: ${name}`); },
    dlopen: (_module: unknown, filename: unknown) => {
      if (typeof filename !== "string") throw argType("filename", "of type string", filename);
      throw addonError(resolvePath(s.cwd, filename));
    },
    setUncaughtExceptionCaptureCallback(fn: ((e: unknown) => void) | null) {
      if (fn !== null && captureCallback !== null) throw nodeError("ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET", "`process.setupUncaughtExceptionCapture()` was called while a capture callback was already active");
      captureCallback = fn;
    },
    hasUncaughtExceptionCaptureCallback: () => captureCallback !== null,
    setSourceMapsEnabled: () => {},
    loadEnvFile(path = ".env") {
      const s2 = sys();
      const f = s2.root.openAt(s2.walk(path), 1, 0);
      if (!f.ok) throw sysError(f.error, "open", path);
      let text = "";
      try { const r = f.value.read(1 << 20); if (r.ok) text = new TextDecoder().decode(r.value); } finally { f.value.drop(); }
      for (const [k, v] of Object.entries(parseEnv(text))) if (!(k in envStore)) envStore[k] = v;
    },
    openStdin: () => { p.stdin.resume(); return p.stdin; },
    _getActiveHandles: () => [],
    _getActiveRequests: () => [],
    getActiveResourcesInfo: () => [],
    _rawDebug: (...a: unknown[]) => p.stderr.write(`${a.map(String).join(" ")}\n`),
    _exiting: false,
    mainModule: undefined,
  });
  void exiting;
  return p;
}

function stdioWrite(fd: number): FdWriteStream {
  const st = isatty(fd) ? new WriteStream(fd) : new FdWriteStream(fd);
  (st as unknown as Record<string, unknown>)._isStdio = true;
  (st as unknown as Record<string, unknown>)._handle = { setBlocking() {}, fd };
  (st as unknown as Record<string, unknown>).destroySoon = st.destroy;
  st._destroy = (err: Error | null, cb: (e?: Error | null) => void) => cb(err);
  return st;
}
function stdioRead(): FdReadStream {
  const st = isatty(0) ? new ReadStream(0) : new FdReadStream(0);
  (st as unknown as Record<string, unknown>)._handle = { fd: 0 };
  return st;
}

/** The lines of a .env file: NAME=value, quotes taken off, `export ` and comments allowed. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([\w.-]+)\s*=\s*(.*)?\s*$/.exec(line);
    if (!m) continue;
    let v = (m[2] ?? "").trim();
    if (/^(["'`]).*\1$/s.test(v)) { const q = v[0]; v = v.slice(1, -1); if (q === '"') v = v.replace(/\\n/g, "\n"); }
    else v = v.replace(/\s+#.*$/, "");
    out[m[1]!] = v;
  }
  return out;
}

/** Where the error was thrown, as Node shows it above the stack: the line of the program, and a caret under the place. */
export const sources = new Map<string, string>();
function sourceContext(e: Error): string {
  const stack = stackText(e);
  const m = /\n\s+at (?:.*?\()?((?:file:\/\/)?\/[^:()]+):(\d+):(\d+)\)?/.exec(stack);
  if (!m) return "";
  const file = m[1]!.replace(/^file:\/\//, "");
  const text = sources.get(file);
  if (text === undefined) return "";
  const line = text.split("\n")[Number(m[2]) - 1];
  if (line === undefined) return "";
  // Node puts the caret at the statement that threw; the stack says where the error was made, so a `throw` before it is taken.
  let col = Number(m[3]) - 1;
  const thrown = line.lastIndexOf("throw", col);
  if (thrown >= 0) col = thrown;
  return `${file}:${m[2]}\n${line}\n${" ".repeat(Math.max(0, col))}^\n\n`;
}
/** The error with the runtime's own frames left out of its stack (Node's are `node:internal`, which it shows; ours would only confuse). */
export function cleanStack(e: Error): Error {
  const stack = stackText(e);
  const lines = stack.split("\n");
  const kept = lines.filter((l, i) => i === 0 || !/^\s+at /.test(l) || !RUNTIME_FRAME.test(l));
  if (kept.length === lines.length && stack === e.stack) return e;
  const copy = Object.create(Object.getPrototypeOf(e) as object) as Error;
  for (const k of Reflect.ownKeys(e)) Object.defineProperty(copy, k, Object.getOwnPropertyDescriptor(e, k)!);
  Object.defineProperty(copy, "stack", { value: kept.join("\n"), configurable: true, writable: true, enumerable: false });
  return copy;
}
/** A frame of the runtime itself (packages/node, or the bundle the sandbox serves it as). */
export const RUNTIME_FRAME = /packages\/(node|personalities)\/src\/|node:internal\/test\/|ossys-node-runtime|\(native\)|<anonymous>\)$/;
