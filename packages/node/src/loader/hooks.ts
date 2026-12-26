// module.registerHooks (Node 23.5 and 22.15): synchronous `resolve` and `load` hooks run in the program's own thread,
// for import and require alike, as Node 24 runs them. The hook registered last runs first, and each is given the next
// (in the end the loader's own resolution or reading of the file). What tsx, ts-node and import-in-the-middle use to run
// TypeScript beyond stripping, path aliases and instrumented modules. (module.register, whose hooks run in a thread of
// their own and may be asynchronous, is not here.)
import { nodeError } from "../errors.ts";
import { builtinName } from "../registry.ts";
import { readRaw, stripText } from "./resolve.ts";

export type Format = "builtin" | "commonjs" | "commonjs-typescript" | "json" | "module" | "module-typescript" | "wasm" | "addon" | "unknown";
export interface ResolveContext { conditions: string[]; importAttributes: Record<string, string>; parentURL: string | undefined }
export interface ResolveResult { url: string; format?: string | null | undefined; importAttributes?: Record<string, string>; shortCircuit?: boolean }
export interface LoadContext { conditions: string[]; format: string | null | undefined; importAttributes: Record<string, string> }
export interface LoadResult { format: string; source?: unknown; shortCircuit?: boolean; responseURL?: string }
type NextResolve = (specifier: string, context?: Partial<ResolveContext>) => ResolveResult;
type NextLoad = (url: string, context?: Partial<LoadContext>) => LoadResult;
interface Hooks { resolve?: (specifier: string, context: ResolveContext, next: NextResolve) => ResolveResult; load?: (url: string, context: LoadContext, next: NextLoad) => LoadResult }

const chain: Hooks[] = [];
/** Whether any hooks are registered (the loader takes its usual, quicker path when none are). */
export const hooksOn = (): boolean => chain.length > 0;

export function registerHooks(hooks: unknown): { deregister(): void } {
  if (hooks === null || typeof hooks !== "object") throw nodeError("ERR_INVALID_ARG_TYPE", 'The "hooks" argument must be of type object.', TypeError);
  const h = hooks as Record<string, unknown>;
  for (const k of ["resolve", "load"]) {
    if (h[k] !== undefined && typeof h[k] !== "function") throw nodeError("ERR_INVALID_ARG_TYPE", `The "hooks.${k}" property must be of type function.`, TypeError);
  }
  const entry: Hooks = { ...(h.resolve ? { resolve: h.resolve as Hooks["resolve"] } : {}), ...(h.load ? { load: h.load as Hooks["load"] } : {}) };
  chain.push(entry);
  return { deregister() { const i = chain.indexOf(entry); if (i >= 0) chain.splice(i, 1); } };
}

function badReturn(hook: string, what: string, value: unknown): Error {
  if (value && typeof (value as { then?: unknown }).then === "function") return nodeError("ERR_INVALID_RETURN_VALUE", `Expected a plain object to be returned from the "${hook}" hook, but got a promise: hooks given to module.registerHooks() must be synchronous`, TypeError);
  return nodeError("ERR_INVALID_RETURN_PROPERTY_VALUE", `Expected ${what} to be returned for the "${hook}" hook but got ${value === null ? "null" : typeof value}.`, TypeError);
}

/** The resolve chain: each hook from the last registered, then `base` (the loader's own). */
export function hookedResolve(specifier: string, context: ResolveContext, base: (specifier: string, context: ResolveContext) => ResolveResult): ResolveResult {
  const step = (i: number, spec: string, ctx: ResolveContext): ResolveResult => {
    if (i < 0) return base(spec, ctx);
    const fn = chain[i]!.resolve;
    if (!fn) return step(i - 1, spec, ctx);
    const r = fn(spec, ctx, (s, c) => {
      if (typeof s !== "string") throw nodeError("ERR_INVALID_ARG_TYPE", 'The "specifier" argument must be of type string.', TypeError);
      return step(i - 1, s, { ...ctx, ...(c ?? {}) });
    });
    if (r === null || typeof r !== "object" || typeof (r as { then?: unknown }).then === "function") throw badReturn("resolve", "an object", r);
    if (typeof r.url !== "string") throw badReturn("resolve", "a URL string", r.url);
    return r;
  };
  return step(chain.length - 1, specifier, context);
}

/** The load chain: each hook from the last registered, then the loader's own reading (`defaultLoad`). */
export function hookedLoad(url: string, context: LoadContext): LoadResult {
  const step = (i: number, u: string, ctx: LoadContext): LoadResult => {
    if (i < 0) return defaultLoad(u, ctx);
    const fn = chain[i]!.load;
    if (!fn) return step(i - 1, u, ctx);
    const r = fn(u, ctx, (x, c) => step(i - 1, x, { ...ctx, ...(c ?? {}) }));
    if (r === null || typeof r !== "object" || typeof (r as { then?: unknown }).then === "function") throw badReturn("load", "an object", r);
    if (typeof r.format !== "string") throw badReturn("load", "a format string", r.format);
    return r;
  };
  return step(chain.length - 1, url, context);
}

/** Node's own load: a built-in has no source; a file's text, unchanged (TypeScript too: its format says so). */
function defaultLoad(url: string, ctx: LoadContext): LoadResult {
  if (url.startsWith("node:")) return { format: "builtin", source: null };
  if (!url.startsWith("file:")) throw nodeError("ERR_UNSUPPORTED_ESM_URL_SCHEME", `Only URLs with a scheme in: file and node are supported by the default ESM loader. Received protocol '${url.slice(0, url.indexOf(":") + 1)}'`);
  const path = pathOf(urlToKey(url));
  const format = ctx.format ?? "commonjs";
  // (responseURL as Node's own gives it: tsx looks for it.)
  if (format === "builtin" || format === "addon" || format === "wasm") return { format, source: null, responseURL: url };
  return { format, source: readRaw(path), responseURL: url };
}

/** A hook's source as text (a string, a Buffer, any view or ArrayBuffer). */
export function sourceText(source: unknown): string | undefined {
  if (source === null || source === undefined) return undefined;
  if (typeof source === "string") return source;
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) return new TextDecoder().decode(source as ArrayBuffer);
  throw nodeError("ERR_INVALID_RETURN_PROPERTY_VALUE", `Expected a string, an ArrayBuffer, or a TypedArray to be returned for the "source" from the "load" hook but got ${typeof source}.`, TypeError);
}

/** A loaded module's format and text, TypeScript stripped as Node strips it when no hook changed it. */
export function settle(key: string, r: LoadResult): { format: Format; source: string | undefined } {
  let format = r.format as Format;
  let source = sourceText(r.source);
  if (format === "module-typescript" || format === "commonjs-typescript") {
    if (source !== undefined) source = stripText(pathOf(key), source);
    format = format === "module-typescript" ? "module" : "commonjs";
  }
  return { format, source };
}

/** The format Node gives a file before hooks: its own, with "-typescript" for TypeScript. */
export function formatWithTs(file: string, format: string): string {
  return /\.[mc]?ts$/.test(file) && (format === "module" || format === "commonjs") ? `${format}-typescript` : format;
}

// ---- keys: what a module is known by ----
// A file is known by its path, with whatever query or fragment a hook gave its URL (a module of its own, as in Node); a
// module of another scheme (a hook's own) by its URL.

const fileUrl = (path: string) => `file://${path.split("/").map(encodeURIComponent).join("/")}`;
export function keyToUrl(key: string): string {
  if (!key.startsWith("/")) return key;
  const at = key.search(/[?#]/);
  return at < 0 ? fileUrl(key) : fileUrl(key.slice(0, at)) + key.slice(at);
}
export function urlToKey(url: string): string {
  if (!url.startsWith("file:")) return url;
  const u = new URL(url);
  return decodeURIComponent(u.pathname) + u.search + u.hash;
}
/** The file a key names (its query and fragment left off), or the key itself if it is not a file's. */
export function pathOf(key: string): string {
  if (!key.startsWith("/")) return key;
  const at = key.search(/[?#]/);
  return at < 0 ? key : key.slice(0, at);
}
/** A built-in's name from its URL (node:fs), or null. */
export function builtinOfUrl(url: string): string | null { return url.startsWith("node:") ? builtinName(url) : null; }
