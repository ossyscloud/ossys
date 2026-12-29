// node:assert and node:assert/strict: the assertions and AssertionError. Messages name the values as Node does;
// differences between objects are shown as both values (Node's line diff is not drawn).
import { nodeError } from "../errors.ts";
import { isDeepEqual } from "./compare.ts";
import { inspect } from "./inspect.ts";

const show = (v: unknown) => inspect(v, { depth: 1000, compact: false, sorted: true, getters: true, customInspect: false });

export class AssertionError extends Error {
  // (In the order Node shows them.)
  generatedMessage: boolean; code = "ERR_ASSERTION"; actual: unknown; expected: unknown; operator: string;
  constructor(o: { message?: string | Error; actual?: unknown; expected?: unknown; operator?: string; stackStartFn?: (...a: never[]) => unknown }) {
    super(typeof o.message === "string" ? o.message : describe(o.actual, o.expected, o.operator ?? "fail"));
    // (The stack's first line has the code, as Node's: the name is with it while the stack is taken.)
    const name = (value: string) => Object.defineProperty(this, "name", { value, configurable: true, writable: true, enumerable: false });
    name("AssertionError [ERR_ASSERTION]");
    Error.captureStackTrace?.(this, o.stackStartFn);
    void this.stack; // (V8 writes it when it is first read.)
    name("AssertionError");
    this.generatedMessage = o.message === undefined;
    this.actual = o.actual;
    this.expected = o.expected;
    this.operator = o.operator ?? "fail";
  }
  toString(): string { return `${this.name} [${this.code}]: ${this.message}`; }
}
function describe(actual: unknown, expected: unknown, op: string): string {
  const one = (v: unknown) => inspect(v);
  switch (op) {
    case "strictEqual":
      if (typeof actual === "object" && actual !== null || typeof expected === "object" && expected !== null) return `Expected values to be strictly equal:\n\n${show(actual)}\n\nshould equal\n\n${show(expected)}\n`;
      return `Expected values to be strictly equal:\n\n${one(actual)} !== ${one(expected)}\n`;
    case "deepStrictEqual": return `Expected values to be strictly deep-equal:\n+ actual - expected\n\n${diffLines(show(actual), show(expected))}`;
    case "deepEqual": return `Expected values to be loosely deep-equal:\n\n${show(actual)}\n\nshould loosely deep-equal\n\n${show(expected)}`;
    case "notStrictEqual": return `Expected "actual" to be strictly unequal to: ${one(expected)}`;
    case "notDeepStrictEqual": return `Expected "actual" not to be strictly deep-equal to: ${show(expected)}`;
    case "notDeepEqual": return `Expected "actual" not to be loosely deep-equal to:\n\n${show(expected)}`;
    case "==": return `${one(actual)} == ${one(expected)}`;
    case "!=": return `${one(actual)} != ${one(expected)}`;
    default: return "Failed";
  }
}
function diffLines(a: string, b: string): string {
  const x = a.split("\n"), y = b.split("\n");
  if (x.length === 1 && y.length === 1) return `+ ${a}\n- ${b}\n`;
  const out: string[] = [];
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) {
    if (x[i] === y[i]) out.push(`  ${x[i]}`);
    else { if (x[i] !== undefined) out.push(`+ ${x[i]}`); if (y[i] !== undefined) out.push(`- ${y[i]}`); }
  }
  return `${out.join("\n")}\n`;
}

type Msg = string | Error | undefined;
function fail(message: Msg, o: ConstructorParameters<typeof AssertionError>[0]): never {
  if (message instanceof Error) throw message;
  throw new AssertionError({ ...o, ...(message !== undefined ? { message } : {}) });
}
function matches(err: unknown, expected: unknown, message: Msg, fn: (...a: never[]) => unknown): void {
  if (expected === undefined) return;
  if (typeof expected === "function") {
    if ((expected as { prototype?: unknown }).prototype !== undefined && err instanceof (expected as new () => unknown)) return;
    if (Object.prototype.isPrototypeOf.call(Error, expected as object)) fail(message, { actual: err, expected, operator: fn.name, message: `The error is expected to be an instance of "${(expected as { name: string }).name}". Received "${(err as Error)?.constructor?.name}"`, stackStartFn: fn });
    if ((expected as (e: unknown) => unknown)(err) === true) return;
    fail(message, { actual: err, expected, operator: fn.name, message: `The ${fn.name === "rejects" ? "rejection" : "error"} validation function is expected to return "true". Received ${inspect((expected as (e: unknown) => unknown)(err))}`, stackStartFn: fn });
  }
  if (expected instanceof RegExp) {
    if (expected.test(String(err))) return;
    fail(message, { actual: err, expected, operator: fn.name, message: `The input did not match the regular expression ${String(expected)}. Input:\n\n${inspect(String(err))}\n`, stackStartFn: fn });
  }
  if (typeof expected === "object" && expected !== null) {
    for (const [k, v] of Object.entries(expected)) {
      const actual = (err as Record<string, unknown>)?.[k];
      const ok = v instanceof RegExp && typeof actual === "string" ? v.test(actual) : isDeepEqual(actual, v, true);
      if (!ok) fail(message, { actual: err, expected, operator: fn.name, message: `Expected values to be strictly deep-equal:\n+ actual - expected\n\n  Comparison {\n+   ${k}: ${inspect(actual)}\n-   ${k}: ${inspect(v)}\n  }\n`, stackStartFn: fn });
    }
  }
}

export function makeAssert(strict: boolean): Record<string, unknown> {
  function ok(value: unknown, message?: Msg): void {
    if (!value) fail(message, { actual: value, expected: true, operator: "==", message: typeof message === "string" ? message : "The expression evaluated to a falsy value:\n\n  assert.ok(" + inspect(value) + ")\n", stackStartFn: ok });
  }
  const a = function assert(value: unknown, message?: Msg) { ok(value, message); } as ((value: unknown, message?: Msg) => void) & Record<string, unknown>;
  function equal(actual: unknown, expected: unknown, message?: Msg) {
    if (strict) { strictEqual(actual, expected, message); return; }
    if (!(actual == expected || (Number.isNaN(actual) && Number.isNaN(expected)))) fail(message, { actual, expected, operator: "==", stackStartFn: equal });
  }
  function notEqual(actual: unknown, expected: unknown, message?: Msg) {
    if (strict) { notStrictEqual(actual, expected, message); return; }
    if (actual == expected || (Number.isNaN(actual) && Number.isNaN(expected))) fail(message, { actual, expected, operator: "!=", stackStartFn: notEqual });
  }
  function strictEqual(actual: unknown, expected: unknown, message?: Msg) { if (!Object.is(actual, expected)) fail(message, { actual, expected, operator: "strictEqual", stackStartFn: strictEqual }); }
  function notStrictEqual(actual: unknown, expected: unknown, message?: Msg) { if (Object.is(actual, expected)) fail(message, { actual, expected, operator: "notStrictEqual", stackStartFn: notStrictEqual }); }
  function deepEqual(actual: unknown, expected: unknown, message?: Msg) {
    if (strict) { deepStrictEqual(actual, expected, message); return; }
    if (!isDeepEqual(actual, expected, false)) fail(message, { actual, expected, operator: "deepEqual", stackStartFn: deepEqual });
  }
  function notDeepEqual(actual: unknown, expected: unknown, message?: Msg) {
    if (strict) { notDeepStrictEqual(actual, expected, message); return; }
    if (isDeepEqual(actual, expected, false)) fail(message, { actual, expected, operator: "notDeepEqual", stackStartFn: notDeepEqual });
  }
  function deepStrictEqual(actual: unknown, expected: unknown, message?: Msg) { if (!isDeepEqual(actual, expected, true)) fail(message, { actual, expected, operator: "deepStrictEqual", stackStartFn: deepStrictEqual }); }
  function notDeepStrictEqual(actual: unknown, expected: unknown, message?: Msg) { if (isDeepEqual(actual, expected, true)) fail(message, { actual, expected, operator: "notDeepStrictEqual", stackStartFn: notDeepStrictEqual }); }
  function throws(fn: () => unknown, expected?: unknown, message?: Msg) {
    if (typeof expected === "string") { message = expected; expected = undefined; }
    try { fn(); } catch (e) { matches(e, expected, message, throws); return; }
    fail(message, { actual: undefined, expected, operator: "throws", message: typeof message === "string" ? `Missing expected exception: ${message}` : `Missing expected exception${expected && (expected as { name?: string }).name ? ` (${(expected as { name: string }).name})` : ""}.`, stackStartFn: throws });
  }
  function doesNotThrow(fn: () => unknown, expected?: unknown, message?: Msg) {
    if (typeof expected === "string") message = expected;
    try { fn(); } catch (e) { fail(undefined, { actual: e, expected, operator: "doesNotThrow", message: `Got unwanted exception${typeof message === "string" ? `: ${message}` : "."}\nActual message: "${(e as Error)?.message}"`, stackStartFn: doesNotThrow }); }
  }
  async function rejects(p: Promise<unknown> | (() => Promise<unknown>), expected?: unknown, message?: Msg) {
    if (typeof expected === "string") { message = expected; expected = undefined; }
    try { await (typeof p === "function" ? p() : p); } catch (e) { matches(e, expected, message, rejects); return; }
    fail(message, { actual: undefined, expected, operator: "rejects", message: `Missing expected rejection${expected && (expected as { name?: string }).name ? ` (${(expected as { name: string }).name})` : ""}.`, stackStartFn: rejects });
  }
  async function doesNotReject(p: Promise<unknown> | (() => Promise<unknown>), expected?: unknown, message?: Msg) {
    if (typeof expected === "string") message = expected;
    try { await (typeof p === "function" ? p() : p); } catch (e) { fail(undefined, { actual: e, expected, operator: "doesNotReject", message: `Got unwanted rejection${typeof message === "string" ? `: ${message}` : "."}\nActual message: "${(e as Error)?.message}"`, stackStartFn: doesNotReject }); }
  }
  function match(s: string, re: RegExp, message?: Msg) {
    if (!(re instanceof RegExp)) throw nodeError("ERR_INVALID_ARG_TYPE", 'The "regexp" argument must be an instance of RegExp.', TypeError);
    if (typeof s !== "string" || !re.test(s)) fail(message, { actual: s, expected: re, operator: "match", message: typeof message === "string" ? message : `The input did not match the regular expression ${String(re)}. Input:\n\n${inspect(s)}\n`, stackStartFn: match });
  }
  function doesNotMatch(s: string, re: RegExp, message?: Msg) {
    if (typeof s === "string" && re.test(s)) fail(message, { actual: s, expected: re, operator: "doesNotMatch", message: typeof message === "string" ? message : `The input was expected to not match the regular expression ${String(re)}. Input:\n\n${inspect(s)}\n`, stackStartFn: doesNotMatch });
  }
  function ifError(err: unknown) {
    if (err !== null && err !== undefined) {
      const e = new AssertionError({ actual: err, expected: null, operator: "ifError", message: `ifError got unwanted exception: ${(err as Error)?.message ?? inspect(err)}`, stackStartFn: ifError });
      throw e;
    }
  }
  function failFn(message?: Msg) { fail(message ?? "Failed", { operator: "fail", stackStartFn: failFn }); }
  function partialDeepStrictEqual(actual: unknown, expected: unknown, message?: Msg) {
    const sub = (a: unknown, e: unknown): boolean => {
      if (e === null || typeof e !== "object") return Object.is(a, e);
      if (a === null || typeof a !== "object") return false;
      return Object.entries(e).every(([k, v]) => sub((a as Record<string, unknown>)[k], v));
    };
    if (!sub(actual, expected)) fail(message, { actual, expected, operator: "partialDeepStrictEqual", stackStartFn: partialDeepStrictEqual });
  }
  Object.assign(a, {
    ok, equal, notEqual, strictEqual, notStrictEqual, deepEqual, notDeepEqual, deepStrictEqual, notDeepStrictEqual,
    throws, doesNotThrow, rejects, doesNotReject, match, doesNotMatch, ifError, fail: failFn, partialDeepStrictEqual, AssertionError,
    CallTracker: class CallTracker { calls(fn = () => {}) { return fn; } verify() {} report() { return []; } },
  });
  return a;
}
