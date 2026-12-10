// node:util: format and inspect (inspect.ts), promisify and callbackify, inherits, deprecate, debuglog, types,
// isDeepStrictEqual, parseArgs, styleText, and the error names.
import { ERRNO, nodeError } from "../errors.ts";
import { isDeepEqual } from "./compare.ts";
import { colors, format, formatWithOptions, inspect, stripVTControlCharacters } from "./inspect.ts";

/** Set by the process module: the environment, the arguments and the warning channel. */
export const host: { env(): Record<string, string | undefined>; argv(): string[]; warn(w: Error | string, type?: string, code?: string): void; noDeprecation(): boolean } = {
  env: () => ({}), argv: () => [], warn: () => {}, noDeprecation: () => false,
};

export const promisifyCustom = Symbol.for("nodejs.util.promisify.custom");
type Fn = (...a: any[]) => any; // eslint-disable-line @typescript-eslint/no-explicit-any

export function promisify(original: Fn): Fn {
  if (typeof original !== "function") throw nodeError("ERR_INVALID_ARG_TYPE", 'The "original" argument must be of type function', TypeError);
  const own = (original as unknown as Record<symbol, unknown>)[promisifyCustom];
  if (typeof own === "function") return own as Fn;
  const fn = function (this: unknown, ...args: unknown[]) {
    return new Promise((resolve, reject) => {
      original.call(this, ...args, (err: unknown, ...values: unknown[]) => {
        if (err) reject(err);
        else resolve(values.length > 1 ? values : values[0]);
      });
    });
  };
  Object.setPrototypeOf(fn, Object.getPrototypeOf(original));
  Object.defineProperty(fn, promisifyCustom, { value: fn, enumerable: false, writable: false, configurable: true });
  return Object.defineProperties(fn, Object.getOwnPropertyDescriptors(original));
}
promisify.custom = promisifyCustom;

export function callbackify(original: Fn): Fn {
  if (typeof original !== "function") throw nodeError("ERR_INVALID_ARG_TYPE", 'The "original" argument must be of type function', TypeError);
  return function (this: unknown, ...args: unknown[]) {
    const cb = args.pop();
    if (typeof cb !== "function") throw nodeError("ERR_INVALID_ARG_TYPE", 'The last argument must be of type function', TypeError);
    (original.apply(this, args) as Promise<unknown>).then(
      (v) => queueMicrotask(() => (cb as Fn)(null, v)),
      (e) => queueMicrotask(() => {
        if (!e) { const wrapped = nodeError("ERR_FALSY_VALUE_REJECTION", "Promise was rejected with falsy value"); (wrapped as unknown as { reason: unknown }).reason = e; e = wrapped; }
        (cb as Fn)(e);
      }),
    );
  };
}

export function inherits(ctor: Fn, superCtor: Fn): void {
  if (typeof ctor !== "function") throw nodeError("ERR_INVALID_ARG_TYPE", 'The "ctor" argument must be of type function', TypeError);
  if (typeof superCtor !== "function") throw nodeError("ERR_INVALID_ARG_TYPE", 'The "superCtor" argument must be of type function', TypeError);
  if (superCtor.prototype === undefined) throw nodeError("ERR_INVALID_ARG_TYPE", 'The "superCtor.prototype" property must be of type object', TypeError);
  Object.defineProperty(ctor, "super_", { value: superCtor, writable: true, configurable: true });
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
}

const deprecationsWarned = new Set<string>();
export function deprecate<T extends Fn>(fn: T, msg: string, code?: string): T {
  let warned = false;
  return function (this: unknown, ...args: unknown[]) {
    if (!warned && !host.noDeprecation()) {
      warned = true;
      if (!code || !deprecationsWarned.has(code)) { if (code) deprecationsWarned.add(code); host.warn(msg, "DeprecationWarning", code); }
    }
    return new.target ? Reflect.construct(fn, args, new.target) : fn.apply(this, args);
  } as T;
}

const debugs = new Map<string, Fn>();
export function debuglog(section: string, cb?: (fn: Fn) => void): Fn & { enabled: boolean } {
  const upper = section.toUpperCase();
  let fn = debugs.get(upper);
  if (!fn) {
    const env = host.env().NODE_DEBUG ?? "";
    const re = new RegExp(`^(${env.replace(/[|\\{}()[\]^$+?.]/g, "\\$&").replace(/\*/g, ".*").replace(/,/g, "$|^")})$`, "i");
    const enabled = env !== "" && re.test(upper);
    fn = enabled ? (...args: unknown[]) => host.warn(`${upper} ${(globalThis as { process?: { pid?: number } }).process?.pid ?? 0}: ${format(...args)}`, "debug") : () => {};
    (fn as Fn & { enabled: boolean }).enabled = enabled;
    debugs.set(upper, fn);
    cb?.(fn);
  }
  return fn as Fn & { enabled: boolean };
}

const tagOf = (v: unknown) => Object.prototype.toString.call(v).slice(8, -1);
const TYPED = Object.getPrototypeOf(Uint8Array) as Fn;
export const types = {
  isPromise: (v: unknown) => v instanceof Promise,
  isDate: (v: unknown) => v instanceof Date,
  isRegExp: (v: unknown) => v instanceof RegExp,
  isMap: (v: unknown) => v instanceof Map,
  isSet: (v: unknown) => v instanceof Set,
  isWeakMap: (v: unknown) => v instanceof WeakMap,
  isWeakSet: (v: unknown) => v instanceof WeakSet,
  isNativeError: (v: unknown) => v instanceof Error,
  isArrayBuffer: (v: unknown) => v instanceof ArrayBuffer,
  isSharedArrayBuffer: (v: unknown) => typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer,
  isAnyArrayBuffer: (v: unknown) => v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer),
  isArrayBufferView: (v: unknown) => ArrayBuffer.isView(v),
  isTypedArray: (v: unknown) => v instanceof TYPED,
  isUint8Array: (v: unknown) => v instanceof Uint8Array,
  isUint8ClampedArray: (v: unknown) => v instanceof Uint8ClampedArray,
  isUint16Array: (v: unknown) => v instanceof Uint16Array,
  isUint32Array: (v: unknown) => v instanceof Uint32Array,
  isInt8Array: (v: unknown) => v instanceof Int8Array,
  isInt16Array: (v: unknown) => v instanceof Int16Array,
  isInt32Array: (v: unknown) => v instanceof Int32Array,
  isFloat32Array: (v: unknown) => v instanceof Float32Array,
  isFloat64Array: (v: unknown) => v instanceof Float64Array,
  isBigInt64Array: (v: unknown) => v instanceof BigInt64Array,
  isBigUint64Array: (v: unknown) => v instanceof BigUint64Array,
  isDataView: (v: unknown) => v instanceof DataView,
  isAsyncFunction: (v: unknown) => typeof v === "function" && (tagOf(v) === "AsyncFunction" || tagOf(v) === "AsyncGeneratorFunction"),
  isGeneratorFunction: (v: unknown) => typeof v === "function" && (tagOf(v) === "GeneratorFunction" || tagOf(v) === "AsyncGeneratorFunction"),
  isGeneratorObject: (v: unknown) => tagOf(v) === "Generator",
  isMapIterator: (v: unknown) => tagOf(v) === "Map Iterator",
  isSetIterator: (v: unknown) => tagOf(v) === "Set Iterator",
  isBoxedPrimitive: (v: unknown) => v instanceof Number || v instanceof String || v instanceof Boolean || v instanceof BigInt || v instanceof Symbol,
  isNumberObject: (v: unknown) => v instanceof Number,
  isStringObject: (v: unknown) => v instanceof String,
  isBooleanObject: (v: unknown) => v instanceof Boolean,
  isBigIntObject: (v: unknown) => v instanceof BigInt,
  isSymbolObject: (v: unknown) => v instanceof Symbol,
  isArgumentsObject: (v: unknown) => tagOf(v) === "Arguments",
  isModuleNamespaceObject: (v: unknown) => v !== null && typeof v === "object" && Object.getPrototypeOf(v) === null && (v as Record<symbol, unknown>)[Symbol.toStringTag] === "Module",
  isProxy: () => false,
  isExternal: () => false,
  isKeyObject: () => false,
  isCryptoKey: (v: unknown) => typeof CryptoKey !== "undefined" && v instanceof CryptoKey,
  isWeakRef: (v: unknown) => v instanceof WeakRef,
};

export function isDeepStrictEqual(a: unknown, b: unknown): boolean { return isDeepEqual(a, b, true); }

export function getSystemErrorName(errno: number): string {
  for (const [name, [n]] of Object.entries(ERRNO)) if (n === -errno) return name;
  return `Unknown system error ${errno}`;
}
export function getSystemErrorMap(): Map<number, [string, string]> {
  return new Map(Object.entries(ERRNO).map(([name, [n, text]]) => [-n, [name, text]]));
}
export function getSystemErrorMessage(errno: number): string {
  for (const [, [n, text]] of Object.entries(ERRNO)) if (n === -errno) return text;
  return `Unknown system error ${errno}`;
}

export function styleText(format: string | string[], text: string, opts: { validateStream?: boolean; stream?: { isTTY?: boolean } } = {}): string {
  const formats = Array.isArray(format) ? format : [format];
  if (opts.validateStream !== false) {
    const stream = opts.stream ?? (globalThis as { process?: { stdout?: { isTTY?: boolean; hasColors?(): boolean } } }).process?.stdout;
    const env = host.env();
    const coloured = env.FORCE_COLOR !== undefined ? env.FORCE_COLOR !== "0" : !("NO_COLOR" in env) && !("NODE_DISABLE_COLORS" in env) && !!stream?.isTTY && env.TERM !== "dumb";
    if (!coloured) return text;
  }
  let left = "", right = "";
  for (const f of formats) {
    if (f === "none") continue;
    const c = colors[f];
    if (!c) throw nodeError("ERR_INVALID_ARG_VALUE", `The argument 'format' must be one of: ${Object.keys(colors).join(", ")}. Received '${f}'`, TypeError);
    left += `\u001b[${c[0]}m`;
    right = `\u001b[${c[1]}m${right}`;
  }
  return `${left}${text}${right}`;
}

export function toUSVString(s: string): string { return String(s).toWellFormed(); }
export function aborted(signal: AbortSignal, resource: unknown): Promise<void> {
  void resource;
  return new Promise((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), { once: true }); });
}

interface ArgOption { type: "string" | "boolean"; short?: string; multiple?: boolean; default?: unknown }
interface ParseArgsConfig { args?: string[]; options?: Record<string, ArgOption>; strict?: boolean; allowPositionals?: boolean; allowNegative?: boolean; tokens?: boolean }
/** util.parseArgs: long and short options, `--name=value`, grouped short flags, `--` and positionals, as Node parses them. */
export function parseArgs(config: ParseArgsConfig = {}): { values: Record<string, unknown>; positionals: string[]; tokens?: unknown[] } {
  const args = config.args ?? host.argv().slice(2);
  const options = config.options ?? {};
  const strict = config.strict ?? true;
  const allowPositionals = config.allowPositionals ?? !strict;
  const values: Record<string, unknown> = Object.create(null);
  const positionals: string[] = [];
  const tokens: unknown[] = [];
  const byShort = new Map(Object.entries(options).filter(([, o]) => o.short).map(([name, o]) => [o.short!, name]));
  const store = (name: string, value: unknown) => {
    const o = options[name];
    if (o?.multiple) ((values[name] ??= []) as unknown[]).push(value);
    else values[name] = value;
  };
  const unknown = (raw: string) => {
    if (strict) throw nodeError("ERR_PARSE_ARGS_UNKNOWN_OPTION", `Unknown option '${raw}'${allowPositionals ? `. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- "${raw}"` : ""}`, TypeError);
  };
  const take = (name: string, raw: string, inline: string | undefined, index: number, i: { v: number }) => {
    const o = options[name];
    if (!o) {
      unknown(raw);
      if (config.allowNegative && name.startsWith("no-") && options[name.slice(3)]?.type === "boolean") { store(name.slice(3), false); return; }
      store(name, inline ?? true);
      tokens.push({ kind: "option", name, rawName: raw, index, value: inline, inlineValue: inline === undefined ? undefined : true });
      return;
    }
    if (o.type === "string") {
      let value = inline;
      if (value === undefined) {
        const next = args[i.v + 1];
        if (next === undefined || (strict && next.startsWith("-") && next !== "-")) {
          if (strict) throw nodeError("ERR_PARSE_ARGS_INVALID_OPTION_VALUE", `Option '${o.short ? `-${o.short}, ` : ""}--${name} <value>' argument missing`, TypeError);
        } else { value = next; i.v++; }
      }
      store(name, value);
      tokens.push({ kind: "option", name, rawName: raw, index, value, inlineValue: inline !== undefined });
    } else {
      if (inline !== undefined && strict) throw nodeError("ERR_PARSE_ARGS_INVALID_OPTION_VALUE", `Option '${o.short ? `-${o.short}, ` : ""}--${name}' does not take an argument`, TypeError);
      store(name, true);
      tokens.push({ kind: "option", name, rawName: raw, index, value: undefined, inlineValue: undefined });
    }
  };
  const i = { v: 0 };
  for (; i.v < args.length; i.v++) {
    const arg = args[i.v]!;
    const index = i.v;
    if (arg === "--") {
      tokens.push({ kind: "option-terminator", index });
      for (const rest of args.slice(i.v + 1)) {
        if (!allowPositionals && strict) throw nodeError("ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL", `Unexpected argument '${rest}'. This command does not take positional arguments`, TypeError);
        positionals.push(rest);
        tokens.push({ kind: "positional", index: ++i.v, value: rest });
      }
      break;
    }
    if (arg.startsWith("--") && arg.length > 2) {
      const eq = arg.indexOf("=");
      const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
      if (config.allowNegative && name.startsWith("no-") && options[name.slice(3)]?.type === "boolean" && eq < 0) { store(name.slice(3), false); continue; }
      take(name, eq < 0 ? arg : arg.slice(0, eq), eq < 0 ? undefined : arg.slice(eq + 1), index, i);
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let j = 1; j < arg.length; j++) {
        const c = arg[j]!;
        const name = byShort.get(c) ?? c;
        if (options[name]?.type === "string") {
          const rest = arg.slice(j + 1);
          take(name, `-${c}`, rest === "" ? undefined : rest, index, i);
          break;
        }
        take(name, `-${c}`, undefined, index, i);
      }
    } else {
      if (!allowPositionals && strict) throw nodeError("ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL", `Unexpected argument '${arg}'. This command does not take positional arguments`, TypeError);
      positionals.push(arg);
      tokens.push({ kind: "positional", index, value: arg });
    }
  }
  for (const [name, o] of Object.entries(options)) if (o.default !== undefined && values[name] === undefined) values[name] = o.default;
  return config.tokens ? { values, positionals, tokens } : { values, positionals };
}

export function makeUtil(): Record<string, unknown> {
  return {
    format, formatWithOptions, inspect, promisify, callbackify, inherits, deprecate, debuglog, debug: debuglog, types, isDeepStrictEqual,
    getSystemErrorName, getSystemErrorMap, getSystemErrorMessage, styleText, stripVTControlCharacters, toUSVString, aborted, parseArgs,
    TextEncoder, TextDecoder, isArray: Array.isArray,
    getCallSite: () => [], getCallSites: () => [],
    transferableAbortController: () => new AbortController(), transferableAbortSignal: (s: AbortSignal) => s,
    MIMEType: undefined, MIMEParams: undefined,
  };
}
