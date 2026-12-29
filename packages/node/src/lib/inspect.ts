// util.inspect and util.format, laid out as Node lays them out (the same line breaking, grouping of long arrays into
// columns, quoting, colours, `<ref *1>` for cycles), so that what console.log prints is what Node prints.
// Parts follow Node.js's lib/internal/util/inspect.js, Copyright Node.js contributors, MIT: see ../../NOTICE.
export const custom = Symbol.for("nodejs.util.inspect.custom");

export interface InspectOptions {
  showHidden?: boolean; depth?: number | null; colors?: boolean; customInspect?: boolean; showProxy?: boolean;
  maxArrayLength?: number | null; maxStringLength?: number | null; breakLength?: number; compact?: boolean | number;
  sorted?: boolean | ((a: string, b: string) => number); getters?: boolean | "get" | "set"; numericSeparator?: boolean;
  stylize?: (s: string, style: string) => string;
}
interface Ctx {
  showHidden: boolean; depth: number; colors: boolean; customInspect: boolean; maxArrayLength: number; maxStringLength: number;
  breakLength: number; compact: number | true; sorted: boolean | ((a: string, b: string) => number); getters: boolean | "get" | "set";
  numericSeparator: boolean;
  seen: object[]; circular: Map<object, number>; indentationLvl: number; currentDepth: number; budget: Record<string, number>;
  stylize(s: string, style: string): string;
  userOptions: InspectOptions;
}

export const defaultOptions: Required<Omit<InspectOptions, "stylize">> = {
  showHidden: false, depth: 2, colors: false, customInspect: true, showProxy: false, maxArrayLength: 100, maxStringLength: 10000,
  breakLength: 80, compact: 3, sorted: false, getters: false, numericSeparator: false,
};

export const colors: Record<string, [number, number]> = {
  reset: [0, 0], bold: [1, 22], dim: [2, 22], italic: [3, 23], underline: [4, 24], blink: [5, 25], inverse: [7, 27], hidden: [8, 28],
  strikethrough: [9, 29], doubleunderline: [21, 24], black: [30, 39], red: [31, 39], green: [32, 39], yellow: [33, 39], blue: [34, 39],
  magenta: [35, 39], cyan: [36, 39], white: [37, 39], bgBlack: [40, 49], bgRed: [41, 49], bgGreen: [42, 49], bgYellow: [43, 49],
  bgBlue: [44, 49], bgMagenta: [45, 49], bgCyan: [46, 49], bgWhite: [47, 49], framed: [51, 54], overlined: [53, 55], gray: [90, 39],
  grey: [90, 39], blackBright: [90, 39], redBright: [91, 39], greenBright: [92, 39], yellowBright: [93, 39], blueBright: [94, 39],
  magentaBright: [95, 39], cyanBright: [96, 39], whiteBright: [97, 39], bgGray: [100, 49], bgRedBright: [101, 49],
};
export const styles: Record<string, string> = {
  special: "cyan", number: "yellow", bigint: "yellow", boolean: "yellow", undefined: "grey", null: "bold", string: "green",
  symbol: "green", date: "magenta", regexp: "red", module: "underline",
};

// eslint-disable-next-line no-control-regex -- the control characters are what is escaped
const ESC = /[\x00-\x1f\x27\x5c\x7f-\x9f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const META = ["\\x00", "\\x01", "\\x02", "\\x03", "\\x04", "\\x05", "\\x06", "\\x07", "\\b", "\\t", "\\n", "\\x0B", "\\f", "\\r", "\\x0E", "\\x0F",
  "\\x10", "\\x11", "\\x12", "\\x13", "\\x14", "\\x15", "\\x16", "\\x17", "\\x18", "\\x19", "\\x1A", "\\x1B", "\\x1C", "\\x1D", "\\x1E", "\\x1F"];
const IDENT = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
// eslint-disable-next-line no-control-regex -- terminal escape sequences
const ANSI = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-ntqry=><~]))/g;
export const stripVTControlCharacters = (s: string): string => s.replace(ANSI, "");

/** A string in quotes, escaped: single quotes unless it holds one and no double quote (then double), or both (then backticks). */
export function strEscape(s: string): string {
  let quote = "'";
  if (s.includes("'")) {
    if (!s.includes('"')) quote = '"';
    else if (!s.includes("`") && !s.includes("${")) quote = "`";
  }
  const escaped = s.replace(quote === "'" ? ESC : new RegExp(ESC.source.replace("\\x27", ""), "g"), (c) => {
    const code = c.charCodeAt(0);
    if (c === "'") return "\\'";
    if (c === "\\") return "\\\\";
    if (code < 32) return META[code]!;
    if (code >= 0x7f && code <= 0x9f) return `\\x${code.toString(16).toUpperCase()}`;
    return `\\u${code.toString(16).toUpperCase()}`;
  });
  return `${quote}${escaped}${quote}`;
}

function stylizeWithColor(s: string, style: string): string {
  const colour = styles[style];
  const c = colour ? colors[colour] : undefined;
  return c ? `\u001b[${c[0]}m${s}\u001b[${c[1]}m` : s;
}
const stylizeNoColor = (s: string) => s;

export function inspect(value: unknown, opts?: InspectOptions | boolean, depth?: number, showColors?: boolean): string {
  let o: InspectOptions = {};
  if (typeof opts === "boolean") o = { showHidden: opts, ...(depth !== undefined ? { depth } : {}), ...(showColors !== undefined ? { colors: showColors } : {}) };
  else if (opts) o = opts;
  const d = { ...defaultOptions, ...o };
  const ctx: Ctx = {
    showHidden: !!d.showHidden, depth: d.depth === null ? Infinity : d.depth, colors: !!d.colors, customInspect: d.customInspect !== false,
    maxArrayLength: d.maxArrayLength === null ? Infinity : d.maxArrayLength, maxStringLength: d.maxStringLength === null ? Infinity : d.maxStringLength,
    breakLength: d.breakLength, compact: d.compact === false ? 0 : d.compact, sorted: d.sorted, getters: d.getters, numericSeparator: !!d.numericSeparator,
    seen: [], circular: new Map(), indentationLvl: 0, currentDepth: 0, budget: {},
    stylize: o.stylize ?? (d.colors ? stylizeWithColor : stylizeNoColor), userOptions: o,
  };
  return formatValue(ctx, value, 0, true);
}
inspect.custom = custom;
inspect.defaultOptions = defaultOptions;
inspect.colors = colors;
inspect.styles = styles;

function formatPrimitive(ctx: Ctx, v: unknown, typeofValue: string): string {
  const fn = ctx.stylize;
  switch (typeofValue) {
    case "string": {
      let s = v as string, trailer = "";
      if (s.length > ctx.maxStringLength) {
        const more = s.length - ctx.maxStringLength;
        s = s.slice(0, ctx.maxStringLength);
        trailer = `... ${more} more character${more > 1 ? "s" : ""}`;
      }
      if (ctx.compact !== true && s.length > 16 && s.length > ctx.breakLength - ctx.indentationLvl - 4) {
        return s.split(/(?<=\n)/).map((line) => fn(strEscape(line), "string")).join(` +\n${" ".repeat(ctx.indentationLvl + 2)}`) + trailer;
      }
      return fn(strEscape(s), "string") + trailer;
    }
    case "number": return fn(formatNumber(v as number, ctx.numericSeparator), "number");
    case "bigint": return fn(`${v as bigint}n`, "bigint");
    case "boolean": return fn(String(v), "boolean");
    case "undefined": return fn("undefined", "undefined");
    default: return fn((v as symbol).toString(), "symbol");
  }
}
function formatNumber(n: number, separator: boolean): string {
  if (Object.is(n, -0)) return "-0";
  if (!separator || !Number.isFinite(n)) return String(n);
  const [int, frac] = String(n).split(".");
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, "_");
  return frac ? `${grouped}.${frac.replace(/(\d{3})(?=\d)/g, "$1_")}` : grouped;
}

function formatValue(ctx: Ctx, value: unknown, recurseTimes: number, typedArray?: boolean): string {
  void typedArray;
  if (typeof value !== "object" && typeof value !== "function") return formatPrimitive(ctx, value, typeof value);
  if (value === null) return ctx.stylize("null", "null");
  const obj = value as Record<PropertyKey, unknown>;
  if (ctx.customInspect) {
    let fn: unknown;
    try { fn = obj[custom]; } catch { fn = undefined; }
    if (typeof fn === "function" && fn !== inspect) {
      const depth = ctx.depth - recurseTimes;
      const options = { ...defaultOptions, ...ctx.userOptions, depth, stylize: ctx.stylize, colors: ctx.colors, indentationLvl: ctx.indentationLvl };
      const r = (fn as (d: number, o: unknown, i: typeof inspect) => unknown).call(obj, depth, options, inspect);
      if (r !== obj) {
        if (typeof r !== "string") return formatValue(ctx, r, recurseTimes);
        return r.replaceAll("\n", `\n${" ".repeat(ctx.indentationLvl)}`);
      }
    }
  }
  if (ctx.seen.includes(obj)) {
    let index = ctx.circular.get(obj);
    if (index === undefined) { index = ctx.circular.size + 1; ctx.circular.set(obj, index); }
    return ctx.stylize(`[Circular *${index}]`, "special");
  }
  return formatRaw(ctx, obj, recurseTimes);
}

/** The name of the constructor nearest up the prototype chain (null for an object with no prototype). */
function constructorOf(obj: object): string | null {
  let o: object | null = obj;
  while (o !== null) {
    const d = Object.getOwnPropertyDescriptor(o, "constructor");
    if (d && typeof d.value === "function" && d.value.name !== "") return d.value.name as string;
    o = Object.getPrototypeOf(o);
  }
  return null;
}
function prefix(constructor: string | null, tag: string, fallback: string, size = ""): string {
  if (constructor === null) return tag !== "" && fallback !== tag ? `[${fallback}${size}: null prototype] [${tag}] ` : `[${fallback}${size}: null prototype] `;
  return tag !== "" && constructor !== tag ? `${constructor}${size} [${tag}] ` : `${constructor}${size} `;
}

function keysOf(ctx: Ctx, obj: object, arrayLike: boolean): PropertyKey[] {
  let keys: PropertyKey[];
  if (ctx.showHidden) keys = Reflect.ownKeys(obj);
  else {
    keys = Object.keys(obj);
    for (const s of Object.getOwnPropertySymbols(obj)) if (Object.getOwnPropertyDescriptor(obj, s)?.enumerable) keys.push(s);
  }
  if (arrayLike) keys = keys.filter((k) => typeof k !== "string" || !/^(0|[1-9][0-9]*)$/.test(k) || Number(k) >= 2 ** 32 - 1);
  return keys;
}

const TYPED = Object.getPrototypeOf(Uint8Array) as abstract new () => ArrayLike<number>;

function formatRaw(ctx: Ctx, value: Record<PropertyKey, unknown>, recurseTimes: number): string {
  const constructor = constructorOf(value);
  let tag = "";
  try { tag = (value[Symbol.toStringTag] as string | undefined) ?? ""; } catch { /* a getter that throws */ }
  if (typeof tag !== "string" || (tag !== "" && (ctx.showHidden ? Object.prototype.hasOwnProperty : Object.prototype.propertyIsEnumerable).call(value, Symbol.toStringTag))) tag = "";
  let base = "", braces: [string, string] = ["{", "}"];
  let formatter: (ctx: Ctx, v: never, recurseTimes: number) => string[] = () => [];
  let extras = 0; // 0: properties are "key: value"; 1: an array's elements
  let keys: PropertyKey[];
  let noIterator = true;

  if (Symbol.iterator in value || constructor === null) {
    noIterator = false;
    if (Array.isArray(value)) {
      const p = constructor !== "Array" || tag !== "" ? prefix(constructor, tag, "Array", `(${value.length})`) : "";
      keys = keysOf(ctx, value, true);
      braces = [`${p}[`, "]"];
      if (value.length === 0 && keys.length === 0) return `${braces[0]}]`;
      extras = 1;
      formatter = formatArray as typeof formatter;
    } else if (value instanceof Set) {
      keys = keysOf(ctx, value, false);
      const p = prefix(constructor, tag, "Set", `(${value.size})`);
      formatter = formatSet as typeof formatter;
      if (value.size === 0 && keys.length === 0) return `${p}{}`;
      braces = [`${p}{`, "}"];
    } else if (value instanceof Map) {
      keys = keysOf(ctx, value, false);
      const p = prefix(constructor, tag, "Map", `(${value.size})`);
      formatter = formatMap as typeof formatter;
      if (value.size === 0 && keys.length === 0) return `${p}{}`;
      braces = [`${p}{`, "}"];
    } else if (value instanceof TYPED) {
      const ta = value as unknown as ArrayLike<number> & { length: number };
      keys = keysOf(ctx, value, true);
      const name = constructor ?? (tag || "TypedArray");
      braces = [`${prefix(constructor, tag, name, `(${ta.length})`)}[`, "]"];
      if (ta.length === 0 && keys.length === 0) return `${braces[0]}]`;
      formatter = formatTyped as typeof formatter;
      extras = 1;
    } else noIterator = true;
  }
  if (noIterator) {
    keys = keysOf(ctx, value, false);
    braces = ["{", "}"];
    if (isArguments(value)) {
      braces = ["[Arguments] [", "]"];
      extras = 1;
      keys = keysOf(ctx, value, true);
      formatter = formatArray as typeof formatter;
      if ((value as unknown as unknown[]).length === 0 && keys.length === 0) return "[Arguments] []";
    } else if (constructor === "Object") {
      if (tag !== "") braces[0] = `${prefix(constructor, tag, "Object")}{`;
      if (keys.length === 0) return `${braces[0]}}`;
    } else if (typeof value === "function") {
      base = functionBase(value as unknown as (...a: unknown[]) => unknown, constructor, tag);
      if (keys.length === 0) return ctx.stylize(base, "special");
    } else if (value instanceof RegExp) {
      base = RegExp.prototype.toString.call(value);
      const p = prefix(constructor, tag, "RegExp");
      if (p !== "RegExp ") base = `${p}${base}`;
      if (keys.length === 0 || recurseTimes > ctx.depth) return ctx.stylize(base, "regexp");
    } else if (value instanceof Date) {
      base = Number.isNaN(value.getTime()) ? Date.prototype.toString.call(value) : Date.prototype.toISOString.call(value);
      const p = prefix(constructor, tag, "Date");
      if (p !== "Date ") base = `${p}${base}`;
      if (keys.length === 0) return ctx.stylize(base, "date");
    } else if (value instanceof Error) {
      base = formatError(value, constructor, tag, ctx, keys);
      keys = keys.filter((k) => k !== "stack" && k !== "message");
      if ("cause" in value && !keys.includes("cause") && Object.prototype.hasOwnProperty.call(value, "cause")) keys.push("cause");
      if (keys.length === 0) return base;
    } else if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
      const name = value instanceof ArrayBuffer ? "ArrayBuffer" : "SharedArrayBuffer";
      const p = prefix(constructor, tag, name);
      if (recurseTimes > ctx.depth) return ctx.stylize(`[${name}]`, "special");
      braces[0] = `${p}{`;
      formatter = formatArrayBuffer as typeof formatter;
      if (!keys.includes("byteLength")) keys.unshift("byteLength");
    } else if (value instanceof DataView) {
      braces[0] = `${prefix(constructor, tag, "DataView")}{`;
      keys.unshift("byteLength", "byteOffset", "buffer");
    } else if (value instanceof Promise) {
      braces[0] = `${prefix(constructor, tag, "Promise")}{`;
      formatter = (() => [ctx.stylize("<unknown>", "special")]) as typeof formatter;
    } else if (value instanceof WeakSet || value instanceof WeakMap) {
      braces[0] = `${prefix(constructor, tag, value instanceof WeakSet ? "WeakSet" : "WeakMap")}{`;
      formatter = (() => [ctx.stylize("<items unknown>", "special")]) as typeof formatter;
    } else if (value instanceof Number || value instanceof String || value instanceof Boolean || value instanceof BigInt || value instanceof Symbol) {
      const [type, prim] = value instanceof Number ? ["Number", formatPrimitive(ctx, value.valueOf(), "number")] : value instanceof String ? ["String", formatPrimitive(ctx, value.valueOf(), "string")]
        : value instanceof Boolean ? ["Boolean", formatPrimitive(ctx, value.valueOf(), "boolean")] : value instanceof BigInt ? ["BigInt", formatPrimitive(ctx, value.valueOf(), "bigint")] : ["Symbol", formatPrimitive(ctx, value.valueOf(), "symbol")];
      base = `[${type}${constructor !== type ? constructor === null ? " (null prototype)" : ` (${constructor})` : ""}: ${prim}]`;
      if (value instanceof String) keys = keys.filter((k) => typeof k !== "string" || !/^\d+$/.test(k) || Number(k) >= value.length);
      if (tag !== "" && tag !== constructor) base += ` [${tag}]`;
      if (keys.length === 0) return base;
    } else {
      if (recurseTimes > ctx.depth) return ctx.stylize(`[${constructor ?? (tag || "Object")}]`, "special");
      braces[0] = constructor === null && tag === "Module" ? "[Module: null prototype] {" : `${prefix(constructor, tag, "Object")}{`;
      if (keys.length === 0) return `${braces[0]}}`;
    }
  }

  if (recurseTimes > ctx.depth) {
    const name = (constructor ?? (tag || "Object")).replace(/^\[|\]$/g, "");
    return ctx.stylize(`[${Array.isArray(value) ? "Array" : name}]`, "special");
  }
  recurseTimes++;
  ctx.seen.push(value);
  ctx.currentDepth = recurseTimes;
  let output: string[];
  try {
    output = formatter(ctx, value as never, recurseTimes);
    for (const key of keys!) output.push(formatProperty(ctx, value, recurseTimes, key, 0));
  } finally {
    ctx.seen.pop();
  }
  if (ctx.sorted) {
    const cmp = ctx.sorted === true ? undefined : ctx.sorted;
    if (extras === 0) output.sort(cmp);
  }
  let res = reduceToSingleString(ctx, output, base, braces, extras, recurseTimes, value);
  const ref = ctx.circular.get(value);
  if (ref !== undefined) {
    const reference = ctx.stylize(`<ref *${ref}>`, "special");
    res = ctx.compact !== true ? `${reference} ${res}` : `${reference} ${res}`;
  }
  return res;
}

function isArguments(v: object): boolean { return Object.prototype.toString.call(v) === "[object Arguments]"; }

function functionBase(fn: (...a: unknown[]) => unknown, constructor: string | null, tag: string): string {
  const src = (() => { try { return Function.prototype.toString.call(fn); } catch { return ""; } })();
  if (src.startsWith("class") && /^class(\s|\{)/.test(src)) {
    let b = `[class ${fn.name || "(anonymous)"}`;
    if (constructor !== "Function" && constructor !== null) b += ` [${constructor}]`;
    const sup = Object.getPrototypeOf(fn) as { name?: string } | null;
    if (sup && sup.name) b += ` extends ${sup.name}`;
    else if (sup === null) b += " extends [null prototype]";
    return `${b}]`;
  }
  let type = "Function";
  const ctor = constructorOf(fn);
  if (ctor === "AsyncFunction" || ctor === "GeneratorFunction" || ctor === "AsyncGeneratorFunction") type = ctor;
  let b = `[${type}`;
  if (constructor === null) b += " (null prototype)";
  b += fn.name === "" ? " (anonymous)" : `: ${fn.name}`;
  b += "]";
  if (constructor !== type && constructor !== null && constructor !== "Function") b += ` ${constructor}`;
  if (tag !== "" && constructor !== tag) b += ` [${tag}]`;
  return b;
}

/** An error's stack as V8 writes it: Firefox's has only the frames, "f@/file:1:2", without the error's name and message. */
export function stackText(err: Error): string {
  const stack = typeof err.stack === "string" ? err.stack : "";
  if (!/^[^\n]*@[^\n]*:\d+:\d+(\n|$)/.test(stack) || /^\s+at /m.test(stack)) return stack;
  const frames = stack.trimEnd().split("\n").map((l) => { const at = l.lastIndexOf("@"), f = l.slice(0, at).replace(/[/<]+$/, ""); return f ? `    at ${f} (${l.slice(at + 1)})` : `    at ${l.slice(at + 1)}`; });
  return `${Error.prototype.toString.call(err)}\n${frames.join("\n")}`;
}

function formatError(err: Error, constructor: string | null, tag: string, ctx: Ctx, keys: PropertyKey[]): string {
  void tag; void keys;
  const name = String(err.name ?? "Error");
  const message = String(err.message ?? "");
  let stack: string;
  try { stack = stackText(err) || Error.prototype.toString.call(err); } catch { stack = Error.prototype.toString.call(err); }
  // Where the constructor's name is not in the stack's first line (a subclass that kept "Error"), say it.
  if (constructor !== null && constructor !== name && !stack.slice(0, stack.indexOf("\n") >>> 0 || stack.length).includes(constructor) && stack.startsWith(name)) {
    stack = `${constructor} [${name}]${stack.slice(name.length)}`;
  }
  void message;
  const at = stack.indexOf("\n    at");
  if (at === -1) stack = `[${stack}]`;
  if (ctx.indentationLvl !== 0) stack = stack.replaceAll("\n", `\n${" ".repeat(ctx.indentationLvl)}`);
  return stack;
}

function formatProperty(ctx: Ctx, value: object, recurseTimes: number, key: PropertyKey, type: number): string {
  let str: string;
  const desc = Object.getOwnPropertyDescriptor(value, key) ?? { value: (value as Record<PropertyKey, unknown>)[key], enumerable: true };
  if ("value" in desc) {
    const diff = ctx.compact !== true || type !== 0 ? 2 : 3;
    ctx.indentationLvl += diff;
    str = formatValue(ctx, desc.value, recurseTimes);
    if (diff === 3 && ctx.breakLength < str.length) str = `\n${" ".repeat(ctx.indentationLvl)}${str}`;
    ctx.indentationLvl -= diff;
  } else if (desc.get !== undefined) {
    const label = desc.set !== undefined ? "Getter/Setter" : "Getter";
    if (ctx.getters && (ctx.getters === true || (ctx.getters === "get" && desc.set === undefined) || (ctx.getters === "set" && desc.set !== undefined))) {
      try {
        const v = desc.get.call(value);
        ctx.indentationLvl += 2;
        str = typeof v === "object" && v !== null ? `${ctx.stylize(`[${label}]`, "special")} ${formatValue(ctx, v, recurseTimes)}` : `${ctx.stylize(`[${label}:`, "special")} ${formatPrimitive(ctx, v, typeof v)}${ctx.stylize("]", "special")}`;
        ctx.indentationLvl -= 2;
      } catch (e) {
        str = ctx.stylize(`[${label}: <Inspection threw (${(e as Error).message})>]`, "special");
      }
    } else str = ctx.stylize(`[${label}]`, "special");
  } else if (desc.set !== undefined) str = ctx.stylize("[Setter]", "special");
  else str = ctx.stylize("undefined", "undefined");
  if (type === 1) return str;
  let name: string;
  if (typeof key === "symbol") name = `[${ctx.stylize(key.toString(), "symbol")}]`;
  else if (key === "cause" && value instanceof Error && !desc.enumerable) name = "[cause]";
  else if (desc.enumerable === false) name = `[${String(key).replace(ESC, (c) => escapeChar(c))}]`;
  else if (IDENT.test(String(key))) name = ctx.stylize(String(key), "name");
  else name = ctx.stylize(strEscape(String(key)), "string");
  return `${name}: ${str}`;
}
function escapeChar(c: string): string {
  const code = c.charCodeAt(0);
  return code < 32 ? META[code]! : `\\u${code.toString(16)}`;
}

function formatArray(ctx: Ctx, value: unknown[], recurseTimes: number): string[] {
  const len = value.length;
  const shown = Math.min(Math.max(0, ctx.maxArrayLength), len);
  const output: string[] = [];
  let i = 0;
  for (; i < len && output.length < shown; i++) {
    if (!Object.prototype.hasOwnProperty.call(value, i)) {
      let j = i;
      while (j < len && !Object.prototype.hasOwnProperty.call(value, j)) j++;
      const holes = j - i;
      output.push(ctx.stylize(`<${holes} empty item${holes > 1 ? "s" : ""}>`, "undefined"));
      i = j - 1;
      continue;
    }
    output.push(formatProperty(ctx, value, recurseTimes, String(i), 1));
  }
  const remaining = len - i;
  if (remaining > 0) output.push(`... ${remaining} more item${remaining > 1 ? "s" : ""}`);
  return output;
}
function formatTyped(ctx: Ctx, value: ArrayLike<number | bigint>, recurseTimes: number): string[] {
  void recurseTimes;
  const len = value.length;
  const shown = Math.min(Math.max(0, ctx.maxArrayLength), len);
  const output: string[] = [];
  for (let i = 0; i < shown; i++) output.push(formatPrimitive(ctx, value[i], typeof value[i]));
  if (len > shown) output.push(`... ${len - shown} more item${len - shown > 1 ? "s" : ""}`);
  if (ctx.showHidden) {
    ctx.indentationLvl += 2;
    const ta = value as unknown as { BYTES_PER_ELEMENT: number; length: number; byteLength: number; byteOffset: number; buffer: ArrayBuffer };
    for (const key of ["BYTES_PER_ELEMENT", "length", "byteLength", "byteOffset", "buffer"] as const) output.push(`[${key}]: ${formatValue(ctx, ta[key], recurseTimes, true)}`);
    ctx.indentationLvl -= 2;
  }
  return output;
}
function formatArrayBuffer(ctx: Ctx, value: ArrayBuffer): string[] {
  const bytes = new Uint8Array(value);
  let s = Array.from(bytes.subarray(0, Math.min(ctx.maxArrayLength, bytes.length)), (b) => b.toString(16).padStart(2, "0")).join(" ");
  const more = bytes.length - Math.min(ctx.maxArrayLength, bytes.length);
  if (more > 0) s += ` ... ${more} more byte${more > 1 ? "s" : ""}`;
  return [`${ctx.stylize("[Uint8Contents]", "special")}: <${s}>`];
}
function formatSet(ctx: Ctx, value: Set<unknown>, recurseTimes: number): string[] {
  const len = value.size, max = Math.min(Math.max(0, ctx.maxArrayLength), len), output: string[] = [];
  ctx.indentationLvl += 2;
  let i = 0;
  for (const v of value) { if (i++ >= max) break; output.push(formatValue(ctx, v, recurseTimes)); }
  if (len > max) output.push(`... ${len - max} more item${len - max > 1 ? "s" : ""}`);
  ctx.indentationLvl -= 2;
  return output;
}
function formatMap(ctx: Ctx, value: Map<unknown, unknown>, recurseTimes: number): string[] {
  const len = value.size, max = Math.min(Math.max(0, ctx.maxArrayLength), len), output: string[] = [];
  ctx.indentationLvl += 2;
  let i = 0;
  for (const [k, v] of value) {
    if (i++ >= max) break;
    output.push(`${formatValue(ctx, k, recurseTimes)} => ${formatValue(ctx, v, recurseTimes)}`);
  }
  if (len > max) output.push(`... ${len - max} more item${len - max > 1 ? "s" : ""}`);
  ctx.indentationLvl -= 2;
  return output;
}

/** Many short entries of an array laid out in aligned columns, as Node does above six entries. */
function groupArrayElements(ctx: Ctx, output: string[], value: unknown): string[] {
  let total = 0, widest = 0;
  const count = output.length - (ctx.maxArrayLength < output.length || /^\.\.\. \d+ more items?$/.test(output[output.length - 1] ?? "") ? 1 : 0);
  const separator = 2;
  const lengths: number[] = [];
  for (let i = 0; i < count; i++) {
    const len = ctx.colors ? stripVTControlCharacters(output[i]!).length : output[i]!.length;
    lengths.push(len);
    total += len + separator;
    if (widest < len) widest = len;
  }
  const column = widest + separator;
  if (column * 3 + ctx.indentationLvl < ctx.breakLength && (total / column > 5 || widest <= 6)) {
    const bias = Math.sqrt(column - total / output.length);
    const biased = Math.max(column - 3 - bias, 1);
    const columns = Math.min(
      Math.round(Math.sqrt(2.5 * biased * count) / biased),
      Math.floor((ctx.breakLength - ctx.indentationLvl) / column),
      (ctx.compact as number) * 4,
      15,
    );
    if (columns <= 1) return output;
    const widths: number[] = [];
    for (let i = 0; i < columns; i++) {
      let w = 0;
      for (let j = i; j < output.length; j += columns) if ((lengths[j] ?? 0) > w) w = lengths[j]!;
      widths.push(w + separator);
    }
    let pad: "start" | "end" = "start";
    if (value !== undefined) {
      const arr = value as unknown[];
      for (let i = 0; i < output.length; i++) if (typeof arr[i] !== "number" && typeof arr[i] !== "bigint") { pad = "end"; break; }
    }
    const rows: string[] = [];
    for (let i = 0; i < count; i += columns) {
      const last = Math.min(i + columns, count);
      let line = "";
      let j = i;
      for (; j < last - 1; j++) {
        const padding = widths[j - i]! + output[j]!.length - lengths[j]!;
        line += pad === "start" ? `${output[j]}, `.padStart(padding, " ") : `${output[j]}, `.padEnd(padding, " ");
      }
      if (pad === "start") line += output[j]!.padStart(widths[j - i]! + output[j]!.length - lengths[j]! - separator, " ");
      else line += output[j];
      rows.push(line);
    }
    if (count < output.length) rows.push(output[count]!);
    return rows;
  }
  return output;
}

function isBelowBreakLength(ctx: Ctx, output: string[], start: number, base: string): boolean {
  let total = output.length + start;
  if (total + output.length > ctx.breakLength) return false;
  for (const s of output) {
    total += ctx.colors ? stripVTControlCharacters(s).length : s.length;
    if (total > ctx.breakLength) return false;
  }
  return base === "" || !base.includes("\n");
}

function reduceToSingleString(ctx: Ctx, output: string[], base: string, braces: [string, string], extras: number, recurseTimes: number, value: unknown): string {
  if (ctx.compact !== true) {
    if (typeof ctx.compact === "number" && ctx.compact >= 1) {
      const entries = output.length;
      if (extras === 1 && entries > 6) output = groupArrayElements(ctx, output, value);
      if (ctx.currentDepth - recurseTimes < ctx.compact && entries === output.length) {
        const start = output.length + ctx.indentationLvl + braces[0].length + base.length + 10;
        if (isBelowBreakLength(ctx, output, start, base)) {
          const joined = output.join(", ");
          if (!joined.includes("\n")) return `${base ? `${base} ` : ""}${braces[0]} ${joined} ${braces[1]}`;
        }
      }
    }
    const indentation = `\n${" ".repeat(ctx.indentationLvl)}`;
    return `${base ? `${base} ` : ""}${braces[0]}${indentation}  ${output.join(`,${indentation}  `)}${indentation}${braces[1]}`;
  }
  if (isBelowBreakLength(ctx, output, 0, base)) return `${braces[0]}${base ? ` ${base}` : ""} ${output.join(", ")} ${braces[1]}`;
  const indentation = `\n${" ".repeat(ctx.indentationLvl)}`;
  const ln = base === "" && braces[0].length === 1 ? " " : `${base ? ` ${base}` : ""}\n${indentation}  `;
  return `${braces[0]}${ln}${output.join(`,\n${indentation}  `)} ${braces[1]}`;
}

// ---- format ----

/** util.format: printf-like substitutions (%s %d %i %f %j %o %O %c %%), then the rest of the arguments inspected, separated by spaces. */
export function format(...args: unknown[]): string { return formatWithOptions({}, ...args); }
export function formatWithOptions(opts: InspectOptions, ...args: unknown[]): string {
  const first = args[0];
  let a = 0, str = "", join = "";
  if (typeof first === "string") {
    if (args.length === 1) return first;
    let last = 0;
    for (let i = 0; i < first.length - 1; i++) {
      if (first.charCodeAt(i) !== 37) continue; // '%'
      const c = first[i + 1]!;
      if (a + 1 !== args.length) {
        let sub: string | undefined;
        switch (c) {
          case "s": {
            const v = args[++a];
            if (typeof v === "number") sub = formatNumber(v, false);
            else if (typeof v === "bigint") sub = `${v}n`;
            else if (typeof v !== "object" || v === null || !hasOwnToString(v)) sub = typeof v === "object" && v !== null ? inspect(v, { ...opts, depth: 0, colors: false, compact: 3 }) : String(v);
            else sub = String(v);
            break;
          }
          case "j": sub = tryStringify(args[++a]); break;
          case "d": {
            const v = args[++a];
            sub = typeof v === "bigint" ? `${v}n` : typeof v === "symbol" ? "NaN" : formatNumber(Number(v), false);
            break;
          }
          case "O": sub = inspect(args[++a], opts); break;
          case "o": sub = inspect(args[++a], { ...opts, showHidden: true, showProxy: true, depth: 4 }); break;
          case "i": {
            const v = args[++a];
            sub = typeof v === "bigint" ? `${v}n` : typeof v === "symbol" ? "NaN" : formatNumber(Number.parseInt(String(v)), false);
            break;
          }
          case "f": { const v = args[++a]; sub = typeof v === "symbol" ? "NaN" : formatNumber(Number.parseFloat(String(v)), false); break; }
          case "c": a++; sub = ""; break;
          case "%": str += first.slice(last, i); last = i + 1; continue;
          default: continue;
        }
        if (last !== i) str += first.slice(last, i);
        str += sub;
        last = i + 2;
        i++;
      } else if (c === "%") {
        str += first.slice(last, i);
        last = i + 1;
      }
    }
    if (last !== 0) {
      a++;
      join = " ";
      if (last < first.length) str += first.slice(last);
    }
  }
  while (a < args.length) {
    const v = args[a];
    str += join;
    str += typeof v !== "string" ? inspect(v, { ...opts, compact: 3, colors: opts.colors ?? false, depth: opts.depth ?? 2 }) : v;
    join = " ";
    a++;
  }
  return str;
}
function hasOwnToString(v: object): boolean {
  let o: object | null = v;
  while (o !== null && o !== Object.prototype && o !== Error.prototype) {
    if (Object.prototype.hasOwnProperty.call(o, "toString")) return !(v instanceof Error) || o !== Error.prototype;
    o = Object.getPrototypeOf(o);
  }
  return false;
}
function tryStringify(v: unknown): string {
  try { return JSON.stringify(v) as string; } catch (e) {
    if (e instanceof TypeError && /circular/i.test(e.message)) return "[Circular]";
    throw e;
  }
}
