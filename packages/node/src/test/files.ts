// `node --test` and node:test's run(): the test files are found, each is run as a process of its own, and what they report is
// put together; and what the command line says of tests, for a program that uses node:test by itself as well. Node's own
// (lib/internal/test_runner/runner.js and utils.js) is followed in structure and logic (packages/node/NOTICE).
import type { Lib } from "../test.ts";
import type { Config, Location } from "./runner.ts";
import type { Event } from "./reporters.ts";

type Test = InstanceType<ReturnType<typeof import("./runner.ts").make>["Test"]>;
interface Item { type: string; data: Record<string, unknown> & { nesting?: number; details?: { error?: unknown; type?: string } } }
interface Run {
  concurrency?: number | boolean; cwd?: string; files?: string[]; forceExit?: boolean; globPatterns?: string[]; isolation?: string; only?: boolean; setup?: (r: unknown) => unknown; execArgv?: string[]; argv?: string[];
  signal?: AbortSignal; testNamePatterns?: string | RegExp | (string | RegExp)[]; testSkipPatterns?: string | RegExp | (string | RegExp)[]; timeout?: number; shard?: { index: number; total: number }; globalSetupPath?: string;
  env?: Record<string, string>; watch?: boolean; coverage?: boolean; rerunFailuresFilePath?: string; inspectPort?: unknown;
}

export function make(lib: Lib) {
  const runner = lib.part("runner");
  const { Test, createRoot, startTop, count, failure, isFailure, pattern, refuse, number, func, object } = runner;
  const process = lib.builtin("process") as import("../lib/process.ts").NodeProcess & { cwd(): string };
  const path = lib.builtin("path") as { resolve(...p: string[]): string; basename(p: string): string };
  const fs = lib.builtin("fs") as { globSync(p: string[], o: object): string[]; statSync(p: string, o: object): { isDirectory(): boolean } | undefined; createWriteStream(p: string): Out };
  const { PassThrough, Readable } = lib.builtin("stream") as typeof import("../lib/stream.ts");
  const { Buffer } = lib.builtin("buffer") as { Buffer: typeof globalThis.Buffer };
  const v8 = lib.builtin("v8") as { serialize(v: unknown): Buffer; deserialize(b: Uint8Array): unknown };
  const { inspect } = lib.builtin("util") as { inspect(v: unknown): string };
  interface Out { write(s: unknown): unknown; end(cb?: () => void): void }

  // ---- the command line ----

  const LEFT_OUT: [RegExp, string][] = [
    [/coverage/, "Test coverage (%) is"], [/^--watch/, "Watching test files (%) is"], [/snapshots/, "Snapshot tests (%) are"],
    [/rerun-failures/, "Running only the tests that failed (%) is"], [/module-mocks/, "Mocks of modules (%) are"],
  ];
  const KNOWN = new Set(["--test", "--test-only", "--test-force-exit", "--test-name-pattern", "--test-skip-pattern", "--test-reporter", "--test-reporter-destination",
    "--test-concurrency", "--test-timeout", "--test-shard", "--test-isolation", "--experimental-test-isolation", "--test-global-setup"]);
  const all = (name: string) => lib.options.filter(([n]) => n === name).map(([, v]) => v);
  const last = (...names: string[]) => names.flatMap(all).at(-1);
  const has = (name: string) => all(name).length > 0;
  function config(): Config {
    const running = has("--test"), isolation = running ? (last("--test-isolation", "--experimental-test-isolation") ?? "process") : undefined;
    for (const [name] of lib.options) {
      if (KNOWN.has(name) || (!running && name.startsWith("--watch"))) continue;
      const known = LEFT_OUT.find(([re]) => re.test(name));
      throw known ? refuse(known[1].replace("%", name)) : lib.nodeError("ERR_INVALID_ARG_VALUE", `bad option: ${name}`);
    }
    if (isolation !== undefined && isolation !== "process" && isolation !== "none") throw lib.argValue("--test-isolation", isolation, "must be one of: 'process', 'none'");
    const patterns = (name: string) => { const p = all(name).map((s) => pattern(s, name)); return p.length ? p : null; };
    // (With a process for each file, it is there that they apply.)
    const apart = isolation === "process";
    return {
      runner: running, isolation, only: !apart && has("--test-only"), forceExit: has("--test-force-exit"), cwd: process.cwd(),
      timeout: Number(last("--test-timeout") ?? 0) || Infinity, names: apart ? null : patterns("--test-name-pattern"), skips: apart ? null : patterns("--test-skip-pattern"),
      globalSetup: process.env.NODE_TEST_CONTEXT ? undefined : last("--test-global-setup"),
    };
  }

  // ---- reporters ----

  /** Has what `root` reports written where the command line says; in a test file's own process, to the parent's. */
  async function report(root: Test): Promise<void> {
    const inside = process.env.NODE_TEST_CONTEXT, stdout = process.stdout as unknown as Out;
    if (inside === "child-v8") {
      root.reporter.sink = (type, data) => { stdout.write(frame({ type, data })); };
      return;
    }
    const names = inside === "child" ? ["tap"] : all("--test-reporter"), to = inside === "child" ? ["stdout"] : all("--test-reporter-destination");
    if (names.length === 0 && to.length === 0) names.push("spec");
    if (names.length === 1 && to.length === 0) to.push("stdout");
    if (names.length !== to.length) throw lib.argValue("--test-reporter", names, "must match the number of specified '--test-reporter-destination'");
    const written: Promise<void>[] = [];
    for (const [i, name] of names.entries()) {
      const builtIn = lib.part("reporters"), own = Object.hasOwn(builtIn, name);
      let r: unknown = own ? builtIn[name as "tap"] : await lib.import(name, `${process.cwd()}/[test]`);
      if ((r as { default?: unknown }).default) r = (r as { default: unknown }).default;
      if (typeof r === "function" && r.prototype && Object.hasOwn(r.prototype as object, "constructor")) r = new (r as new () => unknown)();
      if (!r) throw lib.argValue("Reporter", name, "is not a valid reporter");
      const dest = to[i] === "stdout" ? stdout : to[i] === "stderr" ? (process.stderr as unknown as Out) : fs.createWriteStream(path.resolve(to[i]!));
      const events = root.reporter.pipe(new PassThrough({ objectMode: true }));
      const text = typeof r === "function" ? Readable.from((r as (s: AsyncIterable<Event>) => AsyncIterable<unknown>)(events as unknown as AsyncIterable<Event>)) : events.pipe(r as InstanceType<typeof PassThrough>);
      written.push(new Promise((resolve) => {
        text.on("data", (d: unknown) => { dest.write(d); });
        text.on("end", () => { if (to[i] === "stdout" || to[i] === "stderr") resolve(); else dest.end(resolve); });
        text.on("error", (e: unknown) => {
          process.stderr.write(`node: the test reporter '${name}' failed: ${inspect(e)}\n`);
          process.exitCode = 1;
          resolve();
        });
      }));
    }
    root.harness.reported = Promise.all(written);
  }

  // ---- what a file's process says to this one: frames among its own output ----

  // (Two bytes no text in UTF-8 has, the length in four, and what v8.serialize makes of the event. An error goes as
  // its parts: its class is the other process's.)
  const MARK = Buffer.from([0xff, 0x0f]);
  interface Packed { $error: true; name: string; message: string; stack?: string; props: Record<string, unknown>; cause?: unknown }
  function pack(v: unknown, depth = 0): unknown {
    if (v instanceof Error && depth < 8) {
      const props: Record<string, unknown> = {};
      for (const k of Object.keys(v)) if (k !== "cause") props[k] = pack((v as unknown as Record<string, unknown>)[k], depth + 1);
      return { $error: true, name: v.name, message: v.message, stack: v.stack, props, ...("cause" in v ? { cause: pack(v.cause, depth + 1) } : {}) } satisfies Packed;
    }
    try { v8.serialize(v); return v; } catch { return inspect(v); }
  }
  function unpack(v: unknown): unknown {
    const p = v as Packed | null;
    if (p === null || typeof p !== "object" || p.$error !== true) return v;
    const e = new Error(p.message);
    for (const [k, x] of Object.entries({ name: p.name, stack: p.stack, ...("cause" in p ? { cause: unpack(p.cause) } : {}) })) Object.defineProperty(e, k, { value: x, configurable: true, writable: true, enumerable: false });
    for (const [k, x] of Object.entries(p.props)) (e as unknown as Record<string, unknown>)[k] = unpack(x);
    return e;
  }
  function frame(item: Item): Buffer {
    const { details } = item.data;
    const body = v8.serialize(details && "error" in details ? { ...item, data: { ...item.data, details: { ...details, error: pack(details.error) } } } : item);
    const head = Buffer.alloc(6);
    MARK.copy(head);
    head.writeUInt32BE(body.length, 2);
    return Buffer.concat([head, body]);
  }

  // ---- a test file ----

  const CANCELLED = new Set(["cancelledByParent", "testAborted", "testTimeoutFailure"]);
  const OWN_COUNTS = /^(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) \S+$/;
  class FileTest extends Test {
    #held: Item[] = [];
    #raw: Buffer = Buffer.alloc(0);
    #children = 0;
    failedInside = false;
    #quiet(): boolean { return this.#children > 0 && (!this.error || (this.error as { failureType?: string }).failureType === "subtestsFailed"); }
    #pass(item: Item): void {
      const { type, data } = item;
      if (data.nesting === 0) {
        if (type === "test:plan" && this.#quiet()) return;
        if (type === "test:diagnostic" && OWN_COUNTS.test(String(data.message))) return;
      }
      if (data.details?.error) data.details.error = unpack(data.details.error);
      if (type === "test:pass" || type === "test:fail") {
        if (data.nesting === 0) data.testNumber = this.harness.counters.topLevel + 1;
        count({ nesting: data.nesting!, reportedType: data.details?.type, passed: type === "test:pass", isTodo: data.todo !== undefined, skipped: data.skip !== undefined, cancelled: CANCELLED.has((data.details?.error as { failureType?: string } | undefined)?.failureType ?? "") }, this.harness);
      }
      this.reporter.message(type, data);
    }
    add(item: Item): void {
      if (/^test:(enqueue|dequeue|complete)$/.test(item.type)) { this.#pass(item); return; }
      if (item.type === "test:pass" || item.type === "test:fail") {
        this.#children++;
        if (item.data.nesting === 0 && item.type === "test:fail") this.failedInside = true;
      }
      this.#held.push(item);
      if (this.clearToSend()) this.#drain();
    }
    #drain(): void { for (const item of this.#held.splice(0)) this.#pass(item); }
    /** Its standard output: the frames taken out, and the rest passed on. */
    output(data: Buffer | null): void {
      if (data) this.#raw = this.#raw.length ? Buffer.concat([this.#raw, data]) : data;
      for (;;) {
        const raw = this.#raw;
        if (raw.length === 0) return;
        let at = raw.indexOf(MARK);
        if (at < 0) at = data && raw[raw.length - 1] === MARK[0] ? raw.length - 1 : raw.length;
        if (at > 0) {
          this.add({ type: "test:stdout", data: { file: this.name, message: raw.subarray(0, at).toString("utf8") } });
          this.#raw = raw.subarray(at);
          continue;
        }
        const whole = raw.length >= 6 && raw.length >= 6 + raw.readUInt32BE(2);
        let item: Item | null = null;
        if (whole) { try { item = v8.deserialize(raw.subarray(6, 6 + raw.readUInt32BE(2))) as Item; } catch { /* the program's own bytes */ } } else if (data) return;
        if (item) { this.add(item); this.#raw = raw.subarray(6 + raw.readUInt32BE(2)); } else {
          this.add({ type: "test:stdout", data: { file: this.name, message: raw.subarray(0, 1).toString("latin1") } });
          this.#raw = raw.subarray(1);
        }
      }
    }
    override reportStarted(): void {}
    override report(): void {
      this.output(null);
      this.#drain();
      if (this.#quiet()) return;
      super.reportStarted();
      super.report();
    }
  }

  // (What is this process's own, and not the files'.)
  const OWN = new Set(["--test", "--watch", "--test-isolation", "--experimental-test-isolation", "--test-reporter", "--test-reporter-destination", "--test-concurrency", "--test-shard", "--test-global-setup"]);
  function ownLeftOut(args: string[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!, name = a.split("=")[0]!;
      if (!OWN.has(name)) out.push(a);
      else if (lib.takesValue(a)) i++;
    }
    return out;
  }

  async function runFile(root: Test, file: string, o: Run, args: string[], ids: Set<number>): Promise<void> {
    const cwd = o.cwd ?? process.cwd();
    const loc: Location = { line: 1, column: 1, file: path.resolve(cwd, file) };
    const test = root.createSubtest(FileTest, file, { signal: o.signal, timeout: Infinity }, async (t: { signal: AbortSignal }) => {
      let id = 1;
      while (ids.has(id)) id++;
      ids.add(id);
      try {
        const { spawn } = lib.builtin("child_process") as typeof import("node:child_process");
        const env: Record<string, string | undefined> = { ...(o.env ?? process.env), NODE_TEST_CONTEXT: "child-v8", NODE_TEST_WORKER_ID: String(id) };
        if (lib.coloured()) env.FORCE_COLOR = "1";
        const child = spawn(process.execPath as string, [...args, file, ...(o.argv ?? [])], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
        child.stdin.on("error", () => {});
        child.stdin.end();
        child.stdout.on("data", (d: Buffer) => test.output(d));
        // (Whole lines, so that two files' are not mixed.)
        let line = "";
        const said = (text: string) => { if (text) test.add({ type: "test:stderr", data: { file, message: text } }); };
        child.stderr.setEncoding("utf8").on("data", (d: string) => { const end = (line += d).lastIndexOf("\n") + 1; said(line.slice(0, end)); line = line.slice(end); });
        const [code, signal] = await new Promise<[number | null, string | null]>((resolve, reject) => {
          const stop = () => { child.kill(); reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" })); };
          t.signal.addEventListener("abort", stop, { once: true });
          child.on("error", reject);
          child.on("close", (...how: [number | null, string | null]) => { t.signal.removeEventListener("abort", stop); resolve(how); });
        });
        if (line) said(`${line}\n`);
        if (code !== 0 || signal !== null) throw Object.assign(failure("test failed", test.failedInside ? "subtestsFailed" : "testCodeFailure"), { exitCode: code, signal, stack: undefined });
      } finally { ids.delete(id); }
    }, { loc });
    await test.start();
  }

  // ---- finding the files ----

  const NAMES = "**/{test,test/**/*,test-*,*[._-]test}.{js,mjs,cjs,ts,mts,cts}";
  function find(patterns: string[] | undefined, cwd: string): string[] {
    const given = !!patterns?.length;
    const list = given ? patterns.map((p) => (fs.statSync(path.resolve(cwd, p), { throwIfNoEntry: false })?.isDirectory() ? `${p.replace(/\/+$/, "")}/${NAMES}` : p)) : [NAMES];
    const files = fs.globSync(list, { cwd, exclude: (p: string) => path.basename(p) === "node_modules" });
    if (given && files.length === 0 && !list.some((p) => /[*?[{]/.test(p))) {
      process.stderr.write(`Could not find '${list.join(", ")}'\n`);
      process.exit(1);
    }
    return files.sort();
  }

  // ---- run() ----

  function regexps(v: Run["testNamePatterns"], name: string): RegExp[] | null {
    if (v == null) return null;
    return (Array.isArray(v) ? v : [v]).map((p, i) => {
      if (p instanceof RegExp) return p;
      if (typeof p !== "string") throw lib.argType(`${name}[${i}]`, "of type string or an instance of RegExp", p);
      return pattern(p, `${name}[${i}]`);
    });
  }
  /** `fn`, with the process kept until it is done. */
  async function kept(fn: () => Promise<void>): Promise<void> {
    const alive = runner.keepAlive();
    try { await fn(); } finally { alive(); }
  }
  function run(o: Run = {}): Test["reporter"] {
    object(o, "options");
    const { files, globPatterns, isolation = "process", shard, setup, cwd = process.cwd() } = o;
    if (files != null && !Array.isArray(files)) throw lib.argType("options.files", "an instance of Array", files);
    if (globPatterns != null && !Array.isArray(globPatterns)) throw lib.argType("options.globPatterns", "an instance of Array", globPatterns);
    if (globPatterns?.length && files?.length) throw lib.argValue("options.globPatterns", globPatterns, "is not supported when specifying 'options.files'");
    if (o.watch) throw refuse("Watching test files (options.watch) is");
    if (o.coverage) throw refuse("Test coverage (options.coverage) is");
    if (o.rerunFailuresFilePath) throw refuse("Running only the tests that failed (options.rerunFailuresFilePath) is");
    if (isolation !== "process" && isolation !== "none") throw lib.argValue("options.isolation", isolation, "must be one of: 'process', 'none'");
    if (o.env != null && isolation === "none") throw lib.argValue("options.env", o.env, "is not supported with isolation='none'");
    if (shard != null) {
      object(shard, "options.shard");
      number(shard.total, "options.shard.total", 1, Number.MAX_SAFE_INTEGER, true);
      number(shard.index, "options.shard.index", 1, shard.total, true);
    }
    if (setup != null) func(setup, "options.setup");
    const names = regexps(o.testNamePatterns, "options.testNamePatterns"), skips = regexps(o.testSkipPatterns, "options.testSkipPatterns");
    const base = config();
    const root = createRoot({ concurrency: isolation === "none" ? 1 : (o.concurrency ?? true), timeout: o.timeout, signal: o.signal }, {
      ...base, cwd, isolation, globalSetup: o.globalSetupPath, forceExit: base.forceExit,
      ...(isolation === "none" ? { names: names ?? base.names, skips: skips ?? base.skips, only: o.only ?? base.only } : { names: null, skips: null, only: false }),
    });
    const h = root.harness;
    if (isolation === "process" && process.env.NODE_TEST_CONTEXT !== undefined) {
      process.emitWarning("node:test run() is being called recursively within a test file. skipping running files.");
      root.postRun();
      return root.reporter;
    }
    let list = files ?? find(globPatterns, cwd);
    if (shard) list = list.filter((_, i) => i % shard.total === shard.index - 1);
    const ready = async () => { await h.bootstrap; h.bootstrap = null; await setup?.(root.reporter); };
    if (isolation === "process") {
      const args = [...ownLeftOut(process.execArgv as string[]), ...(o.forceExit && !base.forceExit ? ["--test-force-exit"] : []), ...(o.only ? ["--test-only"] : []), ...(names ?? []).map((p) => `--test-name-pattern=${p}`), ...(skips ?? []).map((p) => `--test-skip-pattern=${p}`),
        ...(o.timeout != null && o.timeout !== Infinity ? [`--test-timeout=${o.timeout}`] : []), ...(o.execArgv ?? [])];
      // (One given to `node --test` itself is among execArgv, and is each file's tests', not the file's.)
      root.timeout = null;
      const ids = new Set<number>();
      void kept(async () => {
        await ready();
        h.build = null;
        await Promise.allSettled(list.map((f) => runFile(root, f, { ...o, cwd }, args, ids)));
        root.postRun();
        await h.teardown();
      });
    } else {
      // Every file in this process: their tests start once all have been loaded.
      const loaded = runner.deferred();
      const first = ready();
      h.bootstrap = loaded.promise;
      void kept(async () => {
        await first;
        h.bootstrap = loaded.promise;
        for (const f of list) {
          const before = root.subtests.length, file = path.resolve(cwd, f);
          let error: unknown, threw = false;
          root.entryFile = file;
          try { await lib.import(file, `${cwd}/[test]`); } catch (e) { threw = true; error = e; }
          if (threw || root.subtests.length === before) {
            const t = root.createSubtest(Test, f, {}, undefined, { loc: { line: 1, column: 1, file } });
            if (threw) t.fail(isFailure(error) ? error : failure(error, "testCodeFailure"));
            void startTop(t);
          }
        }
        loaded.resolve();
      });
    }
    return root.reporter;
  }

  /** `node --test [pattern...]`. */
  function main(patterns: string[]): void {
    const c = config(), shard = last("--test-shard"), concurrency = last("--test-concurrency");
    if (shard !== undefined && !/^\d+\/\d+$/.test(shard)) throw lib.argValue("--test-shard", shard, "must be in the form of <index>/<total>");
    const [index, total] = (shard ?? "").split("/").map(Number);
    // (The reporters are given the tests of the run; a test file that fails to load is reported by its process.)
    const events = run({
      isolation: c.isolation, globPatterns: patterns, concurrency: Number(concurrency) || true, globalSetupPath: c.globalSetup, ...(shard ? { shard: { index: index!, total: total! } } : {}),
      setup: () => report(runner.root()),
    });
    events.on("test:summary", (d: unknown) => { if (!(d as { success: boolean }).success) process.exitCode = 1; });
  }
  return { config, report, run, main };
}
