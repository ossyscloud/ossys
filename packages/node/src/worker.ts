// The body of a Node process's worker: `runNode` is given the kernel's start message, as the POSIX
// personality's worker is, and runs the program to its end. It uses only what a dedicated worker has, so the same code
// runs in the ordinary process worker (Node, for tests and the `ossys` command) and in the sandbox's worker (a browser).
import { startCpuTime } from "../../abi/src/process.ts";
import { installGlobals } from "./globals.ts";
import { forgetKinds, kindOf } from "./loader/resolve.ts";
import { compileFunction, esmHooks, Module, makeRequire, resolveFilename, runMain } from "./loader/cjs.ts";
import { importEntry, importFile, importSource, installEsm, setUrlKind } from "./loader/esm.ts";
import { hooksOn } from "./loader/hooks.ts";
import { hasModuleSyntax } from "./loader/lexer.ts";
import { formatOf, packageScope, parent, readText } from "./loader/resolve.ts";
import { inspect } from "./lib/inspect.ts";
import { makeProcess, NODE_VERSION, sources, parseEnv, type NodeProcess } from "./lib/process.ts";
import { setupChild } from "./lib/child_process.ts";
import { host as threadHost, setupThread, threadStart } from "./lib/worker_threads.ts";
import { loop } from "./loop.ts";
import { surfaceHost } from "./lib/ossys/surfaces.ts";
import { addBuiltinGlobals, builtin } from "./registry.ts";
import { startSys, sys, type StartMessage } from "./sys.ts";
import { isTestOption, lib as testLib, takesValue, testing } from "./test.ts";

interface Options {
  script?: string; eval?: string; print?: boolean; inputType?: "module" | "commonjs"; check?: boolean; stdin?: boolean;
  require: string[]; import: string[]; noWarnings: boolean; noDeprecation: boolean; traceWarnings: boolean; envFiles: string[];
  test?: boolean; version?: boolean; help?: boolean; interactive?: boolean; execArgv: string[]; args: string[]; bad?: string;
}

/** Options that take a value, and those that are accepted and change nothing here (V8's, the experimental switches). */
const WITH_VALUE = new Set(["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "--input-type", "--env-file", "--env-file-if-exists", "-C", "--conditions", "--stack-size", "--max-old-space-size", "--title", "--unhandled-rejections", "--loader", "--experimental-loader", "--inspect-port", "--redirect-warnings", "--disable-warning", "--max-semi-space-size"]);
const IGNORED = /^--(no-)?(experimental-[\w-]+|harmony[\w-]*|enable-source-maps|preserve-symlinks(-main)?|expose[-_]gc|abort-on-uncaught-exception|trace-uncaught|trace-exit|trace-sigint|frozen-intrinsics|pending-deprecation|throw-deprecation|trace-deprecation|use-strict|zero-fill-buffers|stack-trace-limit=\d+|max-old-space-size=\d+|max-semi-space-size=\d+|stack-size=\d+|title=.*|unhandled-rejections=[\w-]+|disable-warning=.*|enable-fips|force-fips|jitless|no-addons|addons|global-search-paths|network-family-autoselection(-attempt-timeout=\d+)?|deprecation|warnings|insecure-http-parser|openssl-legacy-provider|security-revert=.*|strip-types|disable-proto=\w+|allow-[\w-]+|permission|conditions=.*|input-type=\w+|env-file(-if-exists)?=.*|import=.*|require=.*|inspect[\w-]*(=.*)?|prof[\w-]*|cpu-prof[\w-]*|heap-prof[\w-]*|perf-[\w-]+|report[\w-]*(=.*)?|watch[\w-]*(=.*)?)$/;

function parseOptions(args: string[], env: Record<string, string>): Options {
  const o: Options = { require: [], import: [], noWarnings: false, noDeprecation: false, traceWarnings: false, envFiles: [], execArgv: [], args: [] };
  const take = (list: string[], fromEnv: boolean) => {
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      if (!fromEnv && (a === "-" || !a.startsWith("-"))) { if (o.test) { o.args = list.slice(i); return; } if (a === "-") o.stdin = true; else o.script = a; o.args = list.slice(i + 1); return; }
      if (a === "--") { const s = list[i + 1]; if (o.test) o.args = list.slice(i + 1); else if (!fromEnv && s !== undefined) { o.script = s; o.args = list.slice(i + 2); } return; }
      if (!fromEnv) o.execArgv.push(a);
      const eq = a.indexOf("=");
      const name = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
      let value: string | undefined = a.startsWith("--") && eq > 0 ? a.slice(eq + 1) : undefined;
      if ((WITH_VALUE.has(name) || takesValue(name)) && value === undefined) {
        value = list[++i];
        if (!fromEnv && value !== undefined) o.execArgv.push(value);
        if (value === undefined) { o.bad = `${name} requires an argument`; return; }
      }
      switch (name) {
        case "-v": case "--version": o.version = true; break;
        case "-h": case "--help": o.help = true; break;
        case "-i": case "--interactive": o.interactive = true; break;
        case "-e": case "--eval": o.eval = value!; break;
        case "-p": case "--print": o.eval = value!; o.print = true; break;
        case "-pe": o.eval = list[++i] ?? ""; o.print = true; break;
        case "-c": case "--check": o.check = true; break;
        case "-r": case "--require": o.require.push(value!); break;
        case "--import": o.import.push(value!); break;
        case "--input-type": o.inputType = value === "module" ? "module" : "commonjs"; break;
        case "--env-file": case "--env-file-if-exists": o.envFiles.push(value!); break;
        case "--no-warnings": o.noWarnings = true; break;
        case "--no-deprecation": o.noDeprecation = true; break;
        case "--trace-warnings": o.traceWarnings = true; break;
        case "-C": case "--conditions": case "--stack-size": case "--max-old-space-size": case "--title": case "--unhandled-rejections":
        case "--loader": case "--experimental-loader": case "--inspect-port": case "--redirect-warnings": case "--disable-warning": case "--max-semi-space-size": break;
        case "--test": o.test = true; testing.options.push([name, ""]); break;
        default:
          // (What node:test is told: src/test/files.ts reads them, and refuses what it does not know, when it is asked for.)
          if (isTestOption(name) || name.startsWith("--watch")) { testing.options.push([name, value ?? ""]); break; }
          if (!IGNORED.test(a)) { o.bad = `bad option: ${a}`; return; }
      }
    }
  };
  if (env.NODE_OPTIONS) take(env.NODE_OPTIONS.split(/\s+/).filter(Boolean), true);
  take(args, false);
  return o;
}

const HELP = `Usage: node [options] [ script.js | -e "script" | - ] [arguments]
       node --test [options] [ file | directory | pattern ... ]

  -e, --eval script          evaluate script
  -p, --print script         evaluate script and print the result
  -r, --require module       require a module before the program
  --import module            import an ES module before the program
  --input-type=module        evaluate -e, -p and standard input as an ES module
  -c, --check                check the script's syntax without running it
  --test                     run the test files (node:test); with --test-name-pattern=re, --test-only,
                             --test-reporter=spec|tap|dot|junit, --test-concurrency=n, --test-timeout=ms
  --env-file=file            read the environment from a .env file
  --no-warnings              do not print process warnings
  -v, --version              print Node.js's version
  -h, --help                 print this text

This is OSSys's Node (Node.js ${NODE_VERSION}'s built-ins, on the browser's own JavaScript engine).
`;

/** Runs the Node program the start message names. Never returns: the process ends. */
export async function runNode(init: StartMessage): Promise<never> {
  startCpuTime(new Int32Array(init.sab, 0, 8), init.cpu);
  const s = startSys(init);
  // (Kept before the browser's globals go: how a Worker asks for a thread, lib/worker_threads.ts.)
  const scope = (globalThis as { self?: { postMessage?: (m: unknown) => void } }).self ?? (globalThis as { postMessage?: (m: unknown) => void });
  threadHost.post = typeof scope.postMessage === "function" ? scope.postMessage.bind(scope) : null;
  surfaceHost.post = threadHost.post as typeof surfaceHost.post;
  const thread = threadStart(init);
  const hostProcess = (globalThis as { process?: { versions?: { node?: string }; on?(ev: string, fn: (...a: unknown[]) => void): void } }).process;
  const nodeHost = !!hostProcess?.versions?.node;
  // (Under Node the runtime shares the kernel's origin and posts its surfaces itself; in the sandbox the kernel worker makes them.)
  surfaceHost.local = nodeHost;
  const addListener = (globalThis as { addEventListener?: (ev: string, fn: (e: Event) => void) => void }).addEventListener?.bind(globalThis);
  const nativeTimeout = globalThis.setTimeout.bind(globalThis);
  const say = (text: string) => { const d = s.stdio[2]; if (d) d.write(new TextEncoder().encode(text)); };

  const envMap: Record<string, string> = Object.fromEntries(thread?.env ?? init.env);
  const o = parseOptions(thread ? thread.args : init.args.slice(1), thread ? {} : envMap);
  if (thread?.eval !== undefined) { o.eval = thread.eval; o.args = thread.argv; }
  if (o.bad) { say(`node: ${o.bad}\n`); return s.exit(9); }
  if (o.version) { s.stdio[1]?.write(new TextEncoder().encode(`v${NODE_VERSION}\n`)); return s.exit(0); }
  if (o.help) { s.stdio[1]?.write(new TextEncoder().encode(HELP)); return s.exit(0); }
  const env = [...(thread?.env ?? init.env)];
  for (const file of o.envFiles) {
    try { for (const [k, v] of Object.entries(parseEnv(readText(s.abs(file))))) if (!(k in envMap)) env.push([k, v]); } catch {
      if (!o.execArgv.some((a) => a.startsWith("--env-file-if-exists"))) { say(`node: ${file}: not found\n`); return s.exit(9); }
    }
  }
  const script = o.script !== undefined ? s.abs(o.script) : undefined;
  const p = makeProcess({
    argv: ["/usr/bin/node", ...(script !== undefined ? [script] : []), ...o.args], execArgv: o.execArgv, env,
    noWarnings: o.noWarnings || envMap.NODE_NO_WARNINGS === "1", noDeprecation: o.noDeprecation, traceWarnings: o.traceWarnings,
  });
  const fatal = p._fatal as (e: unknown, origin?: "uncaughtException" | "unhandledRejection") => void;

  installGlobals(p);
  setUrlKind(nodeHost);
  installEsm();
  Module._initPaths();
  setupChild(p);
  // (A cluster worker says it is online at its start, as Node's does, whether or not it requires cluster itself.)
  if (p.env.NODE_UNIQUE_ID !== undefined) builtin("cluster");
  await setupThread(p);

  // Promises rejected and never handled, and errors thrown where nothing catches them (a microtask): as Node's.
  const rejected = (reason: unknown, promise: unknown) => {
    if (p.listenerCount("unhandledRejection") > 0) { try { p.emit("unhandledRejection", reason, promise); } catch (e) { fatal(e); } return; }
    fatal(reason, "unhandledRejection");
  };
  if (nodeHost && hostProcess?.on) {
    hostProcess.on("unhandledRejection", (reason, promise) => rejected(reason, promise));
    hostProcess.on("uncaughtException", (e) => fatal(e));
  } else if (addListener) {
    addListener("unhandledrejection", (e) => { e.preventDefault(); rejected((e as PromiseRejectionEvent).reason, (e as PromiseRejectionEvent).promise); });
    addListener("rejectionhandled", (e) => p.emit("rejectionHandled", (e as PromiseRejectionEvent).promise));
    addListener("error", (e) => { e.preventDefault(); fatal((e as ErrorEvent).error ?? (e as ErrorEvent).message); });
  }

  Object.assign(testing, { loading: true, compile: compileFunction, import: esmHooks.dynamicImport });
  const loaded = () => { testing.loading = false; };
  try {
    for (const r of o.require) makeRequire(Object.assign(new Module(`${s.cwd}/[preload]`), { filename: `${s.cwd}/[preload]`, paths: Module._nodeModulePaths(s.cwd) }))(r);
    for (const i of o.import) await loop.hold(importFile(i.startsWith(".") || i.startsWith("/") ? s.abs(i) : resolveBare(i)));
    if (o.test) {
      try { testLib.part("files").main(o.args); } catch (e) {
        // (What is wrong with the command line is said in a line.)
        if (!/^ERR_(OSSYS_NOT_SUPPORTED|INVALID_ARG_VALUE)$/.test(String((e as { code?: string }).code))) throw e;
        say(`node: ${(e as Error).message}\n`);
        return p.exit(9);
      }
    } else if (o.eval !== undefined || o.stdin || (script === undefined && !o.interactive && !isTerminal(0))) {
      const code = o.eval ?? readAllStdin();
      const name = o.eval !== undefined ? "[eval]" : "[stdin]";
      if (o.check) { syntaxCheck(code, name, o.inputType === "module"); return p.exit(0); }
      await runSource(code, name, o.inputType === "module" || (o.inputType === undefined && hasModuleSyntax(code)), o.print ?? false);
      loaded();
    } else if (script === undefined) {
      loaded();
      startRepl(true);
    } else {
      // (As Node finds its main module: `node install/check` runs install/check.js, a directory its main or index.js.)
      let main = script;
      if (kindOf(main) !== "file") { try { main = resolveFilename(script, null); } catch { throw Object.assign(new Error(`Cannot find module '${script}'`), { code: "MODULE_NOT_FOUND", requireStack: [] }); } }
      if (o.check) { syntaxCheck(readText(main), main, isModule(main)); return p.exit(0); }
      // (With module.registerHooks' hooks registered by a preload, as `tsx` registers them, the main file goes through them.)
      if (hooksOn()) void loop.hold(importEntry(main)).finally(loaded).catch((e) => fatal(e));
      else if (isModule(main)) void loop.hold(importFile(main)).finally(loaded).catch((e) => fatal(e));
      else { runMain(main); loaded(); }
    }
    // -i: the prompt after the script or -e has run.
    if (o.interactive && (script !== undefined || o.eval !== undefined || o.stdin)) startRepl(false);
  } catch (e) { fatal(e); }

  // The event loop, until nothing is left; then 'beforeExit', which may give it more.
  for (;;) {
    await loop.run();
    // (A rejection nobody handled is reported by the host a task or two later.)
    await new Promise((r) => nativeTimeout(r, 0));
    await new Promise((r) => nativeTimeout(r, 0));
    if (loop.alive()) continue;
    if (p.listenerCount("beforeExit") === 0) break;
    try { p.emit("beforeExit", p.exitCode ?? 0); } catch (e) { fatal(e); }
    loop.runTicks();
    await new Promise((r) => nativeTimeout(r, 0));
    if (!loop.alive()) break;
  }
  return p.exit();
}

/** The interactive prompt (lib/repl.ts), on standard input and output; with a welcome where it is the program itself. */
function startRepl(welcome: boolean): void {
  const repl = builtin("repl") as { start(o: object): { on(e: string, f: () => void): unknown } };
  if (welcome && isTerminal(0) && isTerminal(1)) sys().stdio[1]?.write(new TextEncoder().encode(`Welcome to Node.js v${NODE_VERSION}.\nType ".help" for more information.\n`));
  // (As Node's own prompt does, the program ends with the REPL.)
  repl.start({ prompt: "> ", terminal: isTerminal(0) }).on("exit", () => sys().exit(0));
}
function isTerminal(fd: number): boolean {
  try { return !!sys().stdio[fd]?.getTerminal().ok; } catch { return false; }
}
/** Whether the program's main file is an ES module (by its name, its package's "type", or what it is written as). */
function isModule(file: string): boolean {
  const f = formatOf(file);
  if (f === "module") return true;
  if (f !== "commonjs" || file.endsWith(".cjs") || file.endsWith(".cts") || packageScope(parent(file))?.type) return false;
  return hasModuleSyntax(readText(file));
}
function resolveBare(spec: string): string {
  return Module._resolveFilename(spec, Object.assign(new Module(`${sys().cwd}/[import]`), { filename: `${sys().cwd}/[import]`, paths: Module._nodeModulePaths(sys().cwd) }));
}
function readAllStdin(): string {
  const d = sys().stdio[0];
  if (!d) return "";
  const parts: Uint8Array[] = [];
  for (;;) {
    const r = sys().again(() => d.read(1 << 16));
    if (!r.ok || r.value.length === 0) break;
    parts.push(r.value);
  }
  const all = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let at = 0;
  for (const x of parts) { all.set(x, at); at += x.length; }
  return new TextDecoder().decode(all);
}
function syntaxCheck(code: string, name: string, module: boolean): void {
  if (module) { if (code.includes("import") || code.includes("export")) return; }
  compileFunction(code, ["exports", "require", "module", "__filename", "__dirname"], name);
}
/** -e, -p and standard input: run as a module of the working directory (CommonJS, or an ES module), -p printing the result. */
async function runSource(code: string, name: string, module: boolean, print: boolean): Promise<void> {
  const s = sys();
  const file = `${s.cwd === "/" ? "" : s.cwd}/${name}`;
  sources.set(file, code);
  forgetKinds();
  if (module) {
    // Given to the ES loader as if it were a file of the working directory.
    await loop.hold(importSource(code, file));
    return;
  }
  const m = new Module(file);
  m.filename = file;
  m.paths = Module._nodeModulePaths(s.cwd);
  const require = makeRequire(m);
  const g = globalThis as Record<string, unknown>;
  // As Node's -e: module, require, exports, __filename and __dirname are globals too.
  Object.assign(g, { module: m, require, exports: m.exports, __filename: name, __dirname: "." });
  addBuiltinGlobals(g);
  const result = (0, eval)(`${code}\n//# sourceURL=${name}`) as unknown;
  if (print) (globalThis.console as Console).log(typeof result === "string" ? result : inspect(result));
}

export type { NodeProcess };
