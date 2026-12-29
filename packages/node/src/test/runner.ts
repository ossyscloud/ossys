// node:test: tests, suites, subtests and hooks, and the tree they make. Node's own (lib/internal/test_runner/test.js,
// harness.js, tests_stream.js) is followed closely in structure and logic, rewritten in TypeScript (packages/node/NOTICE).
//
// This directory is not in the runtime's bundle: the image has each file as /usr/lib/node/test/<name>.js, its types taken
// out, and src/test.ts reads and compiles it the first time a program asks for node:test. So a file here imports only types,
// takes everything else from `lib`, and exports one function, `make`.
//
// What differs from Node: there is no async context in a browser, so which test a call of the global test(), a hook or an
// uncaught error belongs to is known at once only in the part of a test before its first await. After it, `owner` finds the
// running test whose function the caller's stack is in, by its place in the file.
import type { Lib } from "../test.ts";
import type { MockTracker } from "./mock.ts";

export type Fn = (...a: unknown[]) => unknown;
export interface Location { line: number; column: number; file: string }
export interface TestOptions {
  name?: string; concurrency?: number | boolean | null; only?: boolean; skip?: boolean | string; todo?: boolean | string; timeout?: number | null;
  signal?: AbortSignal; plan?: number; expectFailure?: unknown;
}
export interface Counters { tests: number; failed: number; passed: number; cancelled: number; skipped: number; todo: number; topLevel: number; suites: number }
/** What the command line, or run(), chose. */
export interface Config {
  runner: boolean; only: boolean; timeout: number; names: RegExp[] | null; skips: RegExp[] | null; forceExit: boolean; isolation?: string;
  cwd: string; globalSetup?: string;
}
export interface Harness {
  config: Config; counters: Counters; success: boolean; byName: boolean; byOnly: boolean;
  /** The wait for the file's suites to have been read, before the first test starts; and for reporters and a global setup. */
  build: Promise<void> | null; bootstrap: Promise<unknown> | null; suites: Promise<void>[]; waiting: boolean;
  teardown(kill?: boolean): Promise<void>; globalTeardown?: Fn | null;
  /** Settled when every reporter has written all it was given. */
  reported: Promise<unknown>;
}
interface Details { duration_ms: number; type?: string; error?: unknown; passed?: boolean }
export interface TestFailure extends Error { code: string; failureType: string; cause: unknown }
interface Deferred { promise: Promise<void>; resolve(v?: unknown): void; reject(e: unknown): void }

export function make(lib: Lib) {
  const { Readable } = lib.builtin("stream") as typeof import("../lib/stream.ts");
  const { inspect } = lib.builtin("util") as { inspect(v: unknown, o?: object): string };
  const assert = lib.builtin("assert") as Record<string, Fn>;
  // (Taken now: a test may put mocks in their place.)
  const { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate } = lib.builtin("timers") as {
    setTimeout(f: () => void, ms?: number): { unref(): void }; clearTimeout(t: unknown): void;
    setInterval(f: () => void, ms?: number): unknown; clearInterval(t: unknown): void; setImmediate(f: () => void): unknown;
  };
  const process = lib.builtin("process") as import("../lib/process.ts").NodeProcess & { hrtime: { bigint(): bigint } };
  const hrtime = () => process.hrtime.bigint();
  const TIMEOUT_MAX = 2 ** 31 - 1;
  const noop: Fn = () => {};
  const deferred = (): Deferred => Promise.withResolvers<unknown>() as unknown as Deferred;

  // ---- errors and checks of arguments ----

  function failure(error: unknown, failureType: string): TestFailure {
    const said = (error as Error | undefined)?.message ?? error;
    const e = lib.nodeError("ERR_TEST_FAILURE", typeof said === "string" ? said : inspect(said)) as TestFailure;
    // (Its own frames would be the runner's: the program's are its cause's.)
    Object.defineProperty(e, "stack", { value: `Error [ERR_TEST_FAILURE]: ${e.message}`, configurable: true, writable: true, enumerable: false });
    e.failureType = (error as TestFailure | undefined)?.failureType ?? failureType;
    e.cause = error;
    return e;
  }
  const isFailure = (e: unknown): e is TestFailure => (e as TestFailure | undefined)?.code === "ERR_TEST_FAILURE" && e instanceof Error;
  const { outOfRange } = lib;
  function number(v: unknown, name: string, min = 0, max = TIMEOUT_MAX, whole = false): number {
    if (typeof v !== "number") throw lib.argType(name, "of type number", v);
    if (whole && !Number.isInteger(v)) throw outOfRange(name, "an integer", v);
    if (!(v >= min && v <= max)) throw outOfRange(name, `>= ${min} && <= ${max}`, v);
    return v;
  }
  function func(v: unknown, name: string): Fn {
    if (typeof v !== "function") throw lib.argType(name, "of type function", v);
    return v as Fn;
  }
  function object(v: unknown, name: string): void { if (v === null || typeof v !== "object" || Array.isArray(v)) throw lib.argType(name, "of type object", v); }
  function pattern(text: string, name: string): RegExp {
    const m = /^\/(.*)\/([a-z]*)$/.exec(text);
    try { return new RegExp(m?.[1] ?? text, m?.[2] || ""); } catch (e) { throw lib.argValue(name, text, `is an invalid regular expression. ${(e as Error).message}`); }
  }
  const refuse = (what: string) => lib.nodeError("ERR_OSSYS_NOT_SUPPORTED", `${what} not available in OSSys's Node`);

  // ---- which test a call belongs to ----

  let globalRoot: Test | null = null;
  /** The test, suite or hook whose function is running now, up to its first await. */
  let current: Test | null = null;
  function within<T>(test: Test, fn: () => T): T {
    const was = current;
    current = test;
    // (Queued before anything the function may queue: until then all that runs is this same turn, where `current` is right.)
    queueMicrotask(() => { test.left = true; });
    try { return fn(); } finally { current = was; }
  }

  /** The places in the program a stack names, nearest first. */
  function places(stack: string | undefined): Location[] {
    const out: Location[] = [];
    // (V8 writes "at f (/file:1:2)" or "at /file:1:2"; Firefox "f@/file:1:2".)
    for (const line of (stack ?? "").split("\n")) {
      const m = /(?:^at |\(|@|^at async )((?:file:\/\/)?\/[^():]*|\[eval\]):(\d+):(\d+)\)?$/.exec(line.trim());
      if (m && !lib.ownFrame(line)) out.push({ file: m[1]!.startsWith("file://") ? decodeURIComponent(m[1]!.slice(7)) : m[1]!, line: Number(m[2]), column: Number(m[3]) });
    }
    return out;
  }
  const here = () => places(new Error().stack);

  /** The running test, or the suite being read, that `stack` is in: by the lines of its function; else the only one there is, once the program's own top level has run. */
  function owner(stack: Location[]): Test | null {
    if (!globalRoot) return null;
    const live: Test[] = [];
    const walk = (t: Test) => {
      for (const s of t.subtests) {
        if (s.finished) continue;
        walk(s);
        if (s.left && (s instanceof Suite ? s.building : s.startTime !== null && s.endTime === null)) live.push(s);
      }
    };
    walk(globalRoot);
    if (live.length === 0) return null;
    for (const p of stack) {
      // (`live` has a test's subtests before it, so the innermost is found first.)
      const t = live.find((x) => x.loc && x.loc.file === p.file && p.line <= x.loc.line + x.lines && (p.line > x.loc.line || (p.line === x.loc.line && p.column > x.loc.column)));
      if (t) return t;
    }
    if (lib.loading()) return null;
    const leaves = live.filter((t) => !live.some((x) => x.parent === t));
    return leaves.length === 1 ? leaves[0]! : null;
  }

  // ---- the events ----

  /** The stream of events that run() gives and the reporters read. */
  class TestsStream extends Readable {
    /** Set where each event goes elsewhere at once (a file's own process, which writes it to its parent). */
    sink: ((type: string, data: Record<string, unknown>) => void) | null = null;
    constructor() { super({ objectMode: true, highWaterMark: Number.MAX_SAFE_INTEGER }); }
    override _read(): void {}
    message(type: string, data: Record<string, unknown>): void {
      this.emit(type, data);
      if (this.sink) this.sink(type, data); else this.push({ type, data });
    }
    diagnostic(nesting: number, loc: Location | undefined, message: string, level = "info"): void { this.message("test:diagnostic", { nesting, message, level, ...loc }); }
    end(): void { this.push(null); }
  }

  // ---- plans, and the time a test may take ----

  class TestPlan {
    readonly expected: number;
    actual = 0;
    readonly #wait: boolean | number | undefined;
    #pending: Deferred | null = null;
    #timer: unknown = null;
    constructor(count: number, o: { wait?: boolean | number } = {}) {
      this.expected = number(count, "count", 0, 2 ** 32 - 1, true);
      object(o, "options");
      if (typeof o.wait === "number") number(o.wait, "options.wait");
      else if (o.wait !== undefined && typeof o.wait !== "boolean") throw lib.argType("options.wait", "one of type boolean or number", o.wait);
      this.#wait = o.wait;
    }
    /** Nothing if the plan is met, a promise if it is to be waited for; else it throws. */
    check(): Promise<void> | undefined {
      if (this.actual === this.expected) {
        clearTimeout(this.#timer);
        this.#pending?.resolve();
        this.#pending = null;
        return;
      }
      if (this.#wait === undefined || this.#wait === false) throw failure(`plan expected ${this.expected} assertions but received ${this.actual}`, "testCodeFailure");
      if (!this.#pending) {
        const p = (this.#pending = deferred());
        if (typeof this.#wait === "number") {
          this.#timer = setTimeout(() => p.reject(failure(`plan timed out after ${this.#wait}ms with ${this.actual} assertions when expecting ${this.expected}`, "testTimeoutFailure")), this.#wait);
        }
      }
      return this.#pending.promise;
    }
    count(): void { this.actual++; if (this.#pending) this.check(); }
  }

  /** A promise that a test's end is raced with: it rejects at the timeout, and resolves when the test is aborted. */
  function stopper(timeout: number | null, signal: AbortSignal): { promise: Promise<void>; done(): void } {
    const d = deferred();
    signal.addEventListener("abort", d.resolve, { once: true });
    let timer: { unref(): void } | null = null;
    if (timeout !== null && timeout !== Infinity) {
      timer = setTimeout(() => d.reject(failure(`test timed out after ${timeout}ms`, "testTimeoutFailure")), timeout);
      timer.unref();
    }
    return { promise: d.promise, done() { signal.removeEventListener("abort", d.resolve); if (timer) clearTimeout(timer); } };
  }

  // ---- assertions of a test's own: t.assert ----

  const ASSERTIONS = ["deepEqual", "deepStrictEqual", "doesNotMatch", "doesNotReject", "doesNotThrow", "equal", "fail", "ifError", "match", "notDeepEqual",
    "notDeepStrictEqual", "notEqual", "notStrictEqual", "partialDeepStrictEqual", "rejects", "strictEqual", "throws", "ok"];
  let assertions: Map<string, Fn> | null = null;
  function assertionMap(): Map<string, Fn> {
    if (!assertions) {
      assertions = new Map(ASSERTIONS.filter((n) => typeof assert[n] === "function").map((n) => [n, assert[n]!]));
      for (const n of ["snapshot", "fileSnapshot"]) assertions.set(n, () => { throw refuse(`Snapshot tests (t.assert.${n}()) are`); });
    }
    return assertions;
  }
  function register(name: string, fn: Fn): void {
    if (typeof name !== "string") throw lib.argType("name", "of type string", name);
    assertionMap().set(name, func(fn, "fn"));
  }

  // ---- what a test's function is given ----

  class TestContext {
    readonly #test: Test;
    #assert: Record<string, Fn> | undefined;
    constructor(test: Test) { this.#test = test; }
    get signal(): AbortSignal { return this.#test.signal; }
    get name(): string { return this.#test.name; }
    get filePath(): string | undefined { return this.#test.entryFile; }
    get fullName(): string { return this.#test.fullName(); }
    get error(): unknown { return this.#test.error; }
    get passed(): boolean { return this.#test.passed; }
    get attempt(): number { return 0; }
    get workerId(): number | undefined { return Number(process.env.NODE_TEST_WORKER_ID) || undefined; }
    diagnostic(message: string): void { this.#test.diagnostics.push(message); }
    plan(count: number, o?: { wait?: boolean | number }): void {
      if (this.#test.plan !== null) throw failure("cannot set plan more than once", "testCodeFailure");
      this.#test.plan = new TestPlan(count, o);
    }
    get assert(): Record<string, Fn> {
      if (!this.#assert) {
        const { plan } = this.#test;
        const own: Record<string, Fn> = (this.#assert = Object.create(null));
        for (const [name, method] of assertionMap()) own[name] = (...args) => { plan?.count(); return method.apply(this, args); };
      }
      return this.#assert!;
    }
    get mock(): MockTracker { return (this.#test.mock ??= lib.part("mock").tracker()); }
    runOnly(value: unknown): void { this.#test.runOnlySubtests = !!value; }
    skip(message?: string): void { this.#test.skipped = true; this.#test.message = message; }
    todo(message?: string): void { this.#test.isTodo = true; this.#test.message = message; }
    test(name?: unknown, options?: unknown, fn?: unknown): Promise<void> {
      this.#test.plan?.count();
      return this.#test.createSubtest(Test, name, options, fn, { loc: here()[0] }).start();
    }
    before(fn: Fn, o?: TestOptions): void { this.#test.createHook("before", fn, o, here()[0]); }
    after(fn: Fn, o?: TestOptions): void { this.#test.createHook("after", fn, o, here()[0]); }
    beforeEach(fn: Fn, o?: TestOptions): void { this.#test.createHook("beforeEach", fn, o, here()[0]); }
    afterEach(fn: Fn, o?: TestOptions): void { this.#test.createHook("afterEach", fn, o, here()[0]); }
    waitFor(condition: Fn, o: { interval?: number; timeout?: number } = {}): Promise<unknown> {
      func(condition, "condition");
      object(o, "options");
      const interval = number(o.interval ?? 50, "options.interval"), timeout = number(o.timeout ?? 1000, "options.timeout");
      return new Promise((resolve, reject) => {
        let last: { cause?: unknown } = {}, over = false, poll: unknown;
        const limit = setTimeout(() => { over = true; clearTimeout(poll); reject(new Error("waitFor() timed out", last)); }, timeout);
        const attempt = async () => {
          try {
            const r = await condition();
            clearTimeout(limit);
            resolve(r);
          } catch (cause) { last = { cause }; if (!over) poll = setTimeout(() => void attempt(), interval); }
        };
        void attempt();
      });
    }
  }
  class SuiteContext {
    readonly #suite: Suite;
    constructor(suite: Suite) { this.#suite = suite; }
    get signal(): AbortSignal { return this.#suite.signal; }
    get name(): string { return this.#suite.name; }
    get filePath(): string | undefined { return this.#suite.entryFile; }
    get fullName(): string { return this.#suite.fullName(); }
    get passed(): boolean { return this.#suite.passed; }
    get attempt(): number { return 0; }
    diagnostic(message: string): void { this.#suite.diagnostics.push(message); }
  }

  // ---- tests ----

  type HookName = "before" | "after" | "beforeEach" | "afterEach";
  type Made = TestOptions & { fn?: unknown; parent?: Test | null; loc?: Location; harness?: Harness; entryFile?: string };
  interface RunArgs { ctx: TestContext | SuiteContext }
  type Directive = { skip?: unknown; todo?: unknown; expectFailure?: unknown } | undefined;

  function expected(v: unknown): false | { label?: string; match?: unknown } {
    if (v === undefined || v === false) return false;
    if (typeof v === "string") return { label: v };
    if (typeof v === "function" || v instanceof RegExp) return { match: v };
    if (v === null || typeof v !== "object") return {};
    const keys = Object.keys(v);
    if (keys.length === 0) throw lib.argValue("options.expectFailure", v, "must not be an empty object");
    return keys.every((k) => k === "match" || k === "label") ? { ...(v as object) } : { match: v };
  }

  class Test {
    readonly reportedType: string = "test";
    readonly name: string;
    readonly parent: Test | null;
    readonly root: Test;
    readonly nesting: number;
    readonly childNumber: number;
    readonly loc: Location | undefined;
    /** How many lines its function has after the first (see `owner`). */
    readonly lines: number;
    readonly only: boolean | undefined;
    readonly testId: number;
    readonly outerSignal: AbortSignal | undefined;
    harness: Harness;
    reporter: TestsStream;
    concurrency: number;
    timeout: number | null;
    entryFile: string | undefined;
    fn: Fn;
    ids = 1;
    testNumber = 0;
    reportedSubtests = 0;
    diagnostics: string[] = [];
    filtered = false;
    filteredByName = false;
    hasOnlyTests = false;
    runOnlySubtests = false;
    controller = new AbortController();
    signal: AbortSignal = this.controller.signal;
    mock: MockTracker | null = null;
    plan: TestPlan | null = null;
    readonly planned: number | undefined;
    cancelled = false;
    readonly expectFailure: false | { label?: string; match?: unknown };
    skipped: boolean;
    isTodo: boolean;
    message: string | undefined;
    startTime: bigint | null = null;
    endTime: bigint | null = null;
    passed = false;
    error: unknown = null;
    active = 0;
    pending: { test: Test; done: Deferred }[] = [];
    ready = new Map<number, Test>();
    unfinished = new Set<Test>();
    subtestsDone: Deferred | null = null;
    subtests: Test[] = [];
    order = 0;
    nextOrder = 1;
    waitingOn = 0;
    finished = false;
    reported = false;
    over = false;
    /** Its function has had its first turn: what of it runs from now on, `current` does not know. */
    left = false;
    started = false;
    built = false;
    hookType: HookName | undefined;
    hooks: Record<HookName, TestHook[]> & { own: number } = { before: [], after: [], beforeEach: [], afterEach: [], own: 0 };
    #ctx: TestContext | undefined;

    constructor(o: Made) {
      let fn = typeof o.fn === "function" ? (o.fn as Fn) : noop;
      this.name = typeof o.name === "string" && o.name !== "" ? o.name : fn.name || "<anonymous>";
      this.lines = fn === noop ? 0 : (String(fn).match(/\n/g)?.length ?? 0);
      this.loc = o.loc;
      this.only = o.only;
      const parent = (this.parent = o.parent ?? null);
      if (parent === null) {
        this.root = this;
        this.harness = o.harness!;
        this.concurrency = 1;
        this.nesting = this.childNumber = this.testId = 0;
        this.only = this.runOnlySubtests = this.harness.config.only;
        this.reporter = new TestsStream();
        this.timeout = null;
        this.entryFile = o.entryFile;
      } else {
        this.root = parent.root;
        this.harness = parent.harness;
        this.concurrency = parent.concurrency;
        this.nesting = parent.parent === null ? parent.nesting : parent.nesting + 1;
        this.reporter = parent.reporter;
        this.childNumber = parent.subtests.length + 1;
        this.timeout = parent.timeout;
        this.entryFile = parent.entryFile;
        this.testId = this.root.ids++;
        if (this.harness.byName) {
          this.filteredByName = this.nameLeftOut();
          if (!this.filteredByName) for (let t: Test | null = parent; t?.filteredByName; t = t.parent) t.filteredByName = false;
        }
        if (this.harness.byOnly) {
          if (this.only) {
            // (A suite some of whose tests are "only" runs those; one with none runs them all.)
            parent.runOnlySubtests = true;
            if (parent === this.root || parent.startTime === null) for (let t: Test | null = parent; t && !t.hasOnlyTests; t = t.parent) t.hasOnlyTests = true;
          } else if (this.only === false) fn = noop;
        } else if (this.only || parent.runOnlySubtests) this.diagnostics.push("'only' and 'runOnly' require the --test-only command-line option.");
      }
      if (typeof o.concurrency === "number") this.concurrency = number(o.concurrency, "options.concurrency", 1, 2 ** 32 - 1, true);
      else if (typeof o.concurrency === "boolean") this.concurrency = !o.concurrency ? 1 : parent === null ? Math.max(lib.cpus() - 1, 1) : Infinity;
      else if (o.concurrency != null) throw lib.argType("options.concurrency", "one of type boolean or number", o.concurrency);
      if (o.timeout != null && o.timeout !== Infinity) this.timeout = number(o.timeout, "options.timeout");
      else if (o.timeout == null && this.harness.config.timeout !== Infinity) this.timeout = this.harness.config.timeout;
      if (o.signal !== undefined && !(o.signal instanceof AbortSignal)) throw lib.argType("options.signal", "an instance of AbortSignal", o.signal);
      this.outerSignal = o.signal;
      o.signal?.addEventListener("abort", this.#aborted);
      this.planned = o.plan;
      this.fn = o.skip ? noop : fn;
      this.expectFailure = expected(o.expectFailure) || (parent?.expectFailure ?? false);
      this.skipped = o.skip !== undefined && o.skip !== false;
      this.isTodo = (o.todo !== undefined && o.todo !== false) || !!parent?.isTodo;
      this.message = typeof o.skip === "string" ? o.skip : typeof o.todo === "string" ? o.todo : undefined;
    }

    // Which tests run.

    /** The names of the tests this one is in, and its own, with spaces between. */
    path(): string { return this.parent ? `${this.parent.path()} ${this.name}` : ""; }
    fullName(): string { return this.parent?.parent ? `${this.parent.fullName()} > ${this.name}` : this.name; }
    #matches(res: RegExp[]): boolean {
      if (res.some((re) => this.name.search(re) >= 0) || (this.parent && this.parent.#matches(res))) return true;
      const all = this.path().trim();
      return res.some((re) => all.search(re) >= 0);
    }
    nameLeftOut(): boolean {
      const { names, skips } = this.harness.config;
      return (!!names && !this.#matches(names)) || (!!skips && this.#matches(skips));
    }
    #filter(): void {
      if (this.error) return; // an error is never left out
      const p = this.parent!;
      this.filtered = this.filteredByName || (this.harness.byOnly && !this.only && !this.hasOnlyTests && (p.runOnlySubtests || p.hasOnlyTests || this.only === false));
    }

    // Subtests, run as concurrency allows and reported in the order they were made.

    createSubtest<T extends Test>(Kind: new (o: Made) => T, name: unknown, options: unknown, fn: unknown, more: Made = {}): T {
      if (typeof name === "function") fn = name;
      else if (name !== null && typeof name === "object") { fn = options; options = name; }
      else if (typeof options === "function") fn = options;
      if (options === null || typeof options !== "object") options = {};
      // (After this test has ended, on the root, so that the error is seen.)
      const late = this.finished || this.built;
      const parent = late ? this.root : this;
      const test = new Kind({ fn, ...(typeof name === "string" ? { name } : {}), parent, ...(options as TestOptions), ...more });
      if (parent.waitingOn === 0) {
        parent.waitingOn = test.childNumber;
        parent.subtestsDone = deferred();
      }
      if (late) test.fail(failure("test could not be started because its parent finished", "parentAlreadyFinished"));
      parent.subtests.push(test);
      return test;
    }
    async runPending(): Promise<void> {
      while (this.pending.length > 0 && this.concurrency > this.active) {
        const { test, done } = this.pending.shift()!;
        this.#order(test);
        test.#say("test:dequeue", { type: test.reportedType });
        await test.run();
        done.resolve();
      }
    }
    #order(test: Test): void { if (test.order === 0) test.order = this.nextOrder++; }
    #say(type: string, more: object): void {
      this.reporter.message(type, { nesting: this.nesting, name: this.name, testId: this.testId, parentId: this.parent?.testId, ...more, ...this.loc });
    }
    #setReady(test: Test): void {
      this.#order(test);
      this.ready.set(test.order, test);
      if (this.unfinished.delete(test) && this.unfinished.size === 0) this.subtestsDone!.resolve();
    }
    #reportReady(canSend: boolean): void {
      for (let i = this.waitingOn, end = i + this.ready.size; i < end; i++) {
        const test = this.ready.get(i);
        if (!test || !(canSend ||= this.clearToSend())) return;
        test.#finalize();
        this.ready.delete(i);
      }
    }
    clearToSend(): boolean { return this.parent === null || (this.parent.waitingOn === this.order && this.parent.clearToSend()); }
    start(): Promise<void> {
      const parent = this.parent!;
      this.#filter();
      if (this.filtered) {
        this.reporter = new TestsStream();
        this.reporter.sink = noop;
        this.run = this.runFiltered;
      } else this.testNumber = ++parent.reportedSubtests;
      parent.unfinished.add(this);
      this.#say("test:enqueue", { type: this.reportedType });
      if (this.harness.build || parent.concurrency <= parent.active) {
        const done = deferred();
        parent.pending.push({ test: this, done });
        return done.promise;
      }
      parent.#order(this);
      this.#say("test:dequeue", { type: this.reportedType });
      return this.run();
    }

    // How it went.

    fail(err: unknown): void {
      if (this.error !== null) return;
      this.passed = false;
      if (this.expectFailure) {
        if (this.expectFailure.match !== undefined) {
          const seen = isFailure(err) && err.failureType === "testCodeFailure" && err.cause ? err.cause : err;
          try { assert.throws!(() => { throw seen; }, this.expectFailure.match); } catch (e) {
            this.error = failure("The test failed, but the error did not match the expected validation", "testCodeFailure");
            (this.error as TestFailure).cause = e;
            return;
          }
        }
        this.passed = true;
      }
      this.error = err;
    }
    pass(): void {
      if (this.error !== null) return;
      if (this.expectFailure && !this.skipped) { this.error = failure("test was expected to fail but passed", "expectedFailure"); return; }
      this.passed = true;
    }
    #cancel(error?: unknown): void {
      if (this.endTime !== null || this.error !== null) return;
      this.fail(error || failure("test did not finish before its parent and was cancelled", "cancelledByParent"));
      this.cancelled = true;
      this.controller.abort();
    }
    #aborted = (): void => {
      const reason = (this.outerSignal?.reason as unknown) || Object.assign(new Error("The test was aborted"), { name: "AbortError", code: "ABORT_ERR" });
      try { (reason as { failureType?: string }).failureType = "testAborted"; } catch { /* a reason that is not an object, or is frozen */ }
      this.#cancel(reason);
    };
    shouldStop(): boolean {
      if (!this.signal.aborted && !this.outerSignal?.aborted) return false;
      this.#aborted();
      return true;
    }

    // Hooks.

    createHook(name: HookName, fn: unknown, o: TestOptions = {}, loc?: Location): void {
      const hook = new TestHook(func(fn, "fn"), { ...o, loc }, name, this);
      // (A before() made while the test runs is run there and then.)
      if (name === "before" && this.startTime !== null) void hook.call(this.args()).then(() => { if (hook.error != null) this.fail(hook.error); });
      // (Its own afterEach hooks run in the order made, and before those of the tests it is in.)
      if (name === "afterEach") this.hooks.afterEach.splice(this.hooks.own++, 0, hook);
      else this.hooks[name].push(hook);
    }
    inheritHooks(): void {
      this.hooks.beforeEach.unshift(...this.parent!.hooks.beforeEach);
      this.hooks.afterEach.push(...this.parent!.hooks.afterEach);
    }
    async runHooks(name: HookName, args: RunArgs): Promise<void> {
      try {
        for (const hook of this.hooks[name].slice()) {
          await hook.call(args);
          if (hook.error) throw hook.error;
        }
      } catch (err) {
        const e = failure(`failed running ${name} hook`, "hookFailed");
        e.cause = isFailure(err) ? err.cause : err;
        throw e;
      }
    }

    // Running.

    context(): TestContext { return (this.#ctx ??= new TestContext(this)); }
    args(): RunArgs { return { ctx: this.context() }; }
    async runFiltered(): Promise<void> {
      this.pass();
      this.subtests = [];
      this.report = noop;
      queueMicrotask(() => this.postRun());
    }
    run(): Promise<void> { return this.runTest(this.args()); }
    async runTest(args: RunArgs): Promise<void> {
      const { parent } = this;
      if (parent) {
        parent.active++;
        this.inheritHooks();
      }
      this.startTime ??= hrtime();
      if (this.shouldStop()) { this.postRun(); return; }
      if (this.plan === null && this.planned) (args.ctx as TestContext).plan(this.planned);
      const wasSkipped = this.skipped;
      const after = async () => { if (this.hooks.after.length > 0) await this.runHooks("after", args); };
      let cleaned = false;
      const afterEach = async () => {
        if (cleaned || !parent || wasSkipped) return;
        cleaned = true;
        await parent.runHooks("afterEach", args);
      };
      let stop: ReturnType<typeof stopper> | undefined;
      try {
        // (It has usually run already; this waits for its end.)
        if (parent && parent.hooks.before.length > 0) await parent.runHooks("before", parent.args());
        if (parent && !this.skipped) await parent.runHooks("beforeEach", args);
        stop = stopper(this.timeout, this.signal);
        stop.promise.catch(noop);
        const { fn } = this, { ctx } = args;
        let result: unknown;
        // (A function of two parameters, one for a hook given none, is one that takes a callback.)
        if (fn.length === 2) {
          const d = deferred();
          let calls = 0;
          const cb = (err?: unknown) => {
            if (++calls === 2) throw failure("callback invoked multiple times", "multipleCallbackInvocations");
            if (calls > 1) return;
            if (err) d.reject(err); else d.resolve();
          };
          const r = within(this, () => fn.call(ctx, ctx, cb));
          if (r instanceof Promise) { this.fail(failure("passed a callback but also returned a Promise", "callbackAndPromisePresent")); result = r; } else result = d.promise;
        } else result = within(this, () => fn.call(ctx, ctx));
        await Promise.race([result, stop.promise]);
        this.shouldStop();
        if (this.subtestsDone) await Promise.race([this.subtestsDone.promise, stop.promise]);
        const planned = this.plan?.check();
        if (planned) await Promise.race([planned, stop.promise]);
        this.pass();
        await afterEach();
        await after();
      } catch (err) {
        if (!isFailure(err)) this.fail(failure(err, "testCodeFailure"));
        else if (err.failureType === "testTimeoutFailure") this.#cancel(err);
        else this.fail(err);
        try { await afterEach(); } catch { /* it has failed already */ }
        try { await after(); } catch { /* it has failed already */ }
      } finally {
        stop?.done();
        // (Not a hook's, which is shared between tests, nor the root's.)
        if (parent) this.controller.abort();
      }
      if (parent || this.hookType) this.postRun();
      else if (this.harness.config.forceExit) {
        await this.harness.teardown();
        process.exit();
      }
    }

    /** The test is over: what is left of its subtests is cancelled, its result is reported when its turn comes, and the next is started. */
    postRun(pendingError?: unknown): void {
      // (One cancelled by its parent still comes here when its function lets go.)
      if (this.over && this.parent) return;
      this.over = true;
      this.endTime ??= hrtime();
      this.startTime ??= this.endTime;
      this.pending = [];
      let failed = 0;
      for (const t of this.subtests) {
        if (!t.finished) {
          t.#cancel(pendingError);
          t.postRun(pendingError);
        }
        if (!t.passed && !t.isTodo) failed++;
      }
      if ((this.passed || !this.parent) && failed > 0) this.fail(failure(`${failed} subtest${failed > 1 ? "s" : ""} failed`, "subtestsFailed"));
      this.outerSignal?.removeEventListener("abort", this.#aborted);
      this.mock?.reset();
      const { parent } = this;
      if (parent) {
        if (!this.filtered) {
          const { details, directive } = this.#result();
          this.testNumber ||= ++parent.reportedSubtests;
          this.#say("test:complete", { testNumber: this.testNumber, details: { ...details, passed: this.passed }, ...directive });
          parent.active--;
        }
        parent.#setReady(this);
        parent.#reportReady(false);
        void parent.runPending();
      } else if (!this.reported) {
        this.reported = true;
        const { reporter: r, loc, harness: { counters: c } } = this;
        r.message("test:plan", { nesting: 0, count: c.topLevel, ...loc });
        for (const d of this.diagnostics) r.diagnostic(0, loc, d);
        const ms = this.duration();
        for (const [k, v] of [["tests", c.tests], ["suites", c.suites], ["pass", c.passed], ["fail", c.failed], ["cancelled", c.cancelled], ["skipped", c.skipped], ["todo", c.todo], ["duration_ms", ms]]) r.diagnostic(0, loc, `${k} ${v}`);
        r.message("test:summary", { success: this.harness.success, counts: c, duration_ms: ms, file: loc?.file });
        r.end();
      }
    }
    #finalize(): void {
      // (All its subtests are over, so all may be sent.)
      this.#reportReady(true);
      this.report();
      this.parent!.waitingOn++;
      this.finished = true;
      // (All tests have run, though something may still keep the program going: the file's after() hooks get their chance to end it.)
      if (this.parent === this.root && this.root.waitingOn > this.root.subtests.length) void this.root.run();
    }

    // Reporting.

    duration(): number { return Number(this.endTime! - this.startTime!) / 1e6; }
    #result(): { details: Details; directive: Directive } {
      const details: Details = { duration_ms: this.duration(), type: this.reportedType };
      if (!this.passed) details.error = this.error;
      const directive = this.skipped ? { skip: this.message ?? true } : this.isTodo ? { todo: this.message ?? true } : this.expectFailure ? { expectFailure: this.expectFailure.label ?? true } : undefined;
      return { details, directive };
    }
    report(): void {
      count(this, this.harness);
      if (this.reportedSubtests > 0) this.reporter.message("test:plan", { nesting: this.subtests[0]!.nesting, count: this.reportedSubtests, ...this.loc });
      else this.reportStarted();
      const { details, directive } = this.#result();
      const suites: string[] = [];
      for (let t = this.parent; t?.parent; t = t.parent) suites.unshift(t.name);
      this.#say(this.passed ? "test:pass" : "test:fail", { testNumber: this.testNumber, details, ...(suites.length ? { classname: suites.join(".") } : {}), ...directive });
      for (const d of this.diagnostics) this.reporter.diagnostic(this.nesting, this.loc, d);
    }
    reportStarted(): void {
      if (this.started || !this.parent) return;
      this.started = true;
      this.parent.reportStarted();
      this.#say("test:start", {});
    }
  }

  class TestHook extends Test {
    override readonly reportedType = "hook";
    readonly of: Test;
    #args: RunArgs | null = null;
    #once: Promise<void> | null = null;
    constructor(fn: Fn, o: Made, type: HookName, of: Test) {
      super({ fn, loc: o.loc, timeout: o.timeout, signal: o.signal, harness: of.harness });
      this.hookType = type;
      this.of = of;
    }
    /** Runs it for a test; a before() or after() runs once. */
    call(args: RunArgs): Promise<void> {
      if (this.hookType === "before" || this.hookType === "after") return (this.#once ??= this.#go(args));
      return this.#go(args);
    }
    #go(args: RunArgs): Promise<void> {
      if (this.error && !this.outerSignal?.aborted) {
        this.passed = false;
        this.error = null;
        this.controller = new AbortController();
        this.signal = this.controller.signal;
      }
      this.endTime = null;
      this.#args = args;
      return this.runTest(args);
    }
    override args(): RunArgs { return this.#args!; }
    override postRun(): void {
      this.endTime = hrtime();
      const { error, loc, of } = this;
      // The root's after() hooks have no test to fail.
      if (error && of === of.root && this.hookType === "after") {
        if (isFailure(error)) error.failureType = "hookFailed";
        of.harness.success = false;
        of.reporter.message("test:fail", { nesting: 0, testNumber: of.subtests.length + 1, name: loc?.file ?? "<root>", details: { duration_ms: this.duration(), error }, ...loc });
      }
    }
  }

  class Suite extends Test {
    override readonly reportedType = "suite";
    /** Its function is being run, to find its tests. */
    building = true;
    readonly read: Promise<void>;
    constructor(o: Made) {
      super(o);
      if (o.timeout == null) this.timeout = null;
      this.read = this.#build();
      this.fn = noop;
    }
    async #build(): Promise<void> {
      const ctx = new SuiteContext(this), { fn } = this;
      try { await within(this, () => fn.call(ctx, ctx)); } catch (e) { this.fail(failure(e, "testCodeFailure")); }
      this.building = false;
      this.built = true;
    }
    override args(): RunArgs { return { ctx: new SuiteContext(this) }; }
    override async runFiltered(): Promise<void> { await this.read; return super.runFiltered(); }
    override async run(): Promise<void> {
      const parent = this.parent!;
      this.inheritHooks();
      const args = this.args();
      let stop: ReturnType<typeof stopper> | undefined, ended = false;
      const after = async () => { if (!ended) { ended = true; await this.runHooks("after", args); } };
      try {
        parent.active++;
        await this.read;
        this.startTime = hrtime();
        if (this.shouldStop()) { this.subtests = []; this.postRun(); return; }
        await parent.runHooks("before", parent.args());
        await this.runHooks("before", args);
        stop = stopper(this.timeout, this.signal);
        stop.promise.catch(noop);
        const tests = this.skipped || this.error ? [] : this.subtests;
        await Promise.race([Promise.all(tests.map((t) => t.start())), stop.promise]);
        await after();
        this.pass();
      } catch (err) {
        try { await after(); } catch { /* it has failed already */ }
        this.fail(isFailure(err) ? err : failure(err, "testCodeFailure"));
      } finally { stop?.done(); }
      this.postRun();
    }
  }

  /** What `count` needs to know of a test that has ended, in this process or in a file's own. */
  interface Ended { nesting: number; reportedType?: string; passed: boolean; isTodo: boolean; skipped: boolean; cancelled: boolean }
  function count(t: Ended, h: Harness): void {
    const c = h.counters;
    if (t.nesting === 0) c.topLevel++;
    if (t.reportedType === "suite") {
      c.suites++;
      if (!t.passed && !t.isTodo) h.success = false;
      return;
    }
    c.tests++;
    if (t.skipped) c.skipped++;
    else if (t.isTodo) c.todo++;
    else if (t.cancelled || !t.passed) { c[t.cancelled ? "cancelled" : "failed"]++; h.success = false; }
    else c.passed++;
  }

  // ---- the tree of a program's tests ----

  function createRoot(options: Made, config: Config): Test {
    const build = deferred();
    const harness: Harness = {
      config, success: true, byName: !!(config.names || config.skips),
      byOnly: config.isolation === "process" || process.env.NODE_TEST_CONTEXT ? config.only : true,
      counters: { tests: 0, failed: 0, passed: 0, cancelled: 0, skipped: 0, todo: 0, topLevel: 0, suites: 0 },
      build: build.promise, bootstrap: null, suites: [], waiting: false, teardown: async () => {}, reported: Promise.resolve(),
    };
    const root = (globalRoot = new Test({ ...options, harness, name: "<root>" }));
    harness.bootstrap = (async () => {
      if (!config.globalSetup) return;
      const m = (await lib.import(config.globalSetup, `${config.cwd}/[test]`)) as { globalSetup?: Fn; globalTeardown?: Fn };
      harness.globalTeardown = m.globalTeardown;
      await m.globalSetup?.();
    })();
    resolveBuild = () => build.resolve();
    root.startTime = hrtime();

    const uncaught = (event: string) => (err: unknown) => {
      if (harness.bootstrap) throw err;
      // (Of two or more running tests, the one the error came from.)
      const test = current ?? owner(places((err as Error | undefined)?.stack));
      if (!test || test.hookType || test.finished) {
        root.diagnostics.push(`Error: A resource generated asynchronous activity after the test ended. This activity created the error "${String(err)}" which triggered an ${event} event, caught by the test runner.`);
        harness.success = false;
        process.exitCode = 1;
        return;
      }
      test.fail(failure(err, event));
      test.controller.abort();
    };
    const onException = uncaught("uncaughtException"), onRejection = uncaught("unhandledRejection");
    const teardown = async (kill?: unknown) => {
      // (The process is kept for as long as this takes: nothing else may be holding it.)
      const alive = keepAlive();
      process.removeListener("beforeExit", teardown);
      try {
        if (root.subtests.length === 0 && (root.hooks.before.length > 0 || root.hooks.after.length > 0)) await root.run();
        if (kill !== true && root.subtestsDone) {
          let over = false;
          const all = root.subtestsDone.promise.then(() => { over = true; });
          await Promise.race([all, stuck(root, () => over)]);
        }
        root.postRun(failure("Promise resolution is still pending but the event loop has already resolved", "cancelledByParent"));
        await harness.globalTeardown?.();
        harness.globalTeardown = null;
        await harness.reported;
      } finally { alive(); }
      process.removeListener("uncaughtException", onException);
      process.removeListener("unhandledRejection", onRejection);
      process.removeListener("SIGINT", interrupted);
      process.removeListener("SIGTERM", interrupted);
    };
    const interrupted = async () => {
      const running: object[] = [];
      const walk = (t: Test) => {
        if (t.startTime === null || t.finished) return;
        t.subtests.forEach(walk);
        if (t.active === 0 && t !== root) running.push({ name: t.name, nesting: t.nesting, ...t.loc });
      };
      walk(root);
      if (running.length) root.reporter.message("test:interrupted", { tests: running });
      await new Promise<void>((r) => setImmediate(r));
      await teardown(true);
      process.exit();
    };
    harness.teardown = (kill) => teardown(kill);
    process.on("uncaughtException", onException);
    process.on("unhandledRejection", onRejection);
    process.on("beforeExit", teardown);
    if (config.runner) {
      process.on("SIGINT", interrupted);
      process.on("SIGTERM", interrupted);
    }
    return root;
  }
  /** Keeps the process until what it returns is called. */
  function keepAlive(): () => void {
    const t = setInterval(noop as () => void, TIMEOUT_MAX);
    return () => clearInterval(t);
  }
  let resolveBuild: () => void = noop as () => void;

  /** Settles when the tests that remain wait for something that can no longer come: nothing is left in the event loop and they do not move. */
  function stuck(root: Test, over: () => boolean): Promise<void> {
    return new Promise((resolve) => {
      let last = "", still = 0;
      const look = () => {
        const now = `${root.ids}:${root.harness.counters.tests}:${root.harness.suites.length}`;
        still = now === last && lib.idle() ? still + 1 : 0;
        last = now;
        if (still > 3 || over()) resolve(); else setImmediate(look);
      };
      look();
    });
  }

  /** The root of a program that uses node:test by itself, made at its first test. */
  function root(): Test {
    if (globalRoot) return globalRoot;
    const file = process.argv[1], config = lib.part("files").config();
    const r = createRoot({ entryFile: file, ...(file ? { loc: { line: 1, column: 1, file } } : {}) }, config);
    r.reporter.on("test:summary", (d: unknown) => { if (!(d as { success: boolean }).success) process.exitCode = 1; });
    r.harness.bootstrap = Promise.all([r.harness.bootstrap, lib.part("files").report(r)]);
    return r;
  }

  /** Starts a test of the root's once the suites of the file have been read, and the reporters are ready. */
  async function startTop(test: Test): Promise<void> {
    const h = test.harness;
    if (h.build) {
      if (h.bootstrap) { await h.bootstrap; h.bootstrap = null; }
      if (test instanceof Suite) h.suites.push(test.read);
      if (!h.waiting) {
        h.waiting = true;
        queueMicrotask(() => void Promise.all(h.suites).then(resolveBuild));
      }
      await h.build;
      h.build = null;
    }
    await test.start();
  }

  function api(Kind: new (o: Made) => Test) {
    const run = (name: unknown, options: unknown, fn: unknown, more: Made): Promise<void> => {
      const stack = here();
      const parent = current?.hookType ? (current as TestHook).of : (current ?? owner(stack) ?? root());
      const test = parent.createSubtest(Kind, name, options, fn, { ...more, loc: stack[0] });
      return parent instanceof Suite ? Promise.resolve() : startTop(test);
    };
    const test = (name?: unknown, options?: unknown, fn?: unknown) => run(name, options, fn, {});
    return Object.assign(test, Object.fromEntries((["expectFailure", "skip", "todo", "only"] as const).map((k) => [k, (name?: unknown, options?: unknown, fn?: unknown) => run(name, options, fn, { [k]: true })])));
  }
  const hook = (name: HookName) => (fn: Fn, o?: TestOptions): void => {
    const stack = here();
    (current ?? owner(stack) ?? root()).createHook(name, fn, o, stack[0]);
  };

  const test = api(Test), suite = api(Suite);
  let mock: MockTracker | null = null;
  const snapshots = () => { throw refuse("Snapshot tests are"); };
  const module = Object.assign(test, {
    after: hook("after"), afterEach: hook("afterEach"), before: hook("before"), beforeEach: hook("beforeEach"), describe: suite, it: test,
    run: (o?: object) => lib.part("files").run(o), suite, test,
    snapshot: { setDefaultSnapshotSerializers: snapshots, setResolveSnapshotPath: snapshots }, assert: { register },
  });
  Object.defineProperty(module, "mock", { configurable: true, enumerable: true, get: () => (mock ??= lib.part("mock").tracker()) });

  return { module, Test, createRoot, root, startTop, count, failure, isFailure, pattern, refuse, number, func, object, deferred, keepAlive };
}
