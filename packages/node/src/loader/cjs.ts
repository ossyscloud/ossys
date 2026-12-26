// CommonJS: require, module, Module and node:module, resolution as Node's (resolve.ts), compiled by the
// worker's own engine with Node's wrapper. A `.js` file in a package of "type": "module", an `.mjs` file, or a `.js`
// file outside any type that turns out to be written as a module, is loaded by require(esm) (esm.ts).
import { nodeError } from "../errors.ts";
import { sources } from "../lib/process.ts";
import { builtin, builtinModules, builtinName, isBuiltin, loaderHooks } from "../registry.ts";
import { sys } from "../sys.ts";
import { hasModuleSyntax, lex } from "./lexer.ts";
import { builtinOfUrl, formatWithTs, hookedLoad, hookedResolve, hooksOn, keyToUrl, pathOf, registerHooks, settle, urlToKey, type Format } from "./hooks.ts";
import { addonError, exportsResolve, forgetKinds, refusedPackage, formatOf, importsResolve, join, kindOf, nodeModulesPaths, packageScope, parent, readPackage, readText, realPath, splitPackage, type PackageJson } from "./resolve.ts";

export const REQUIRE_CONDITIONS = ["node", "require", "module-sync"];

/** Set by esm.ts: loads an ES module synchronously for require(esm). */
export const esmHooks: { requireEsm(file: string, from: Module | null, source?: string): unknown; dynamicImport(spec: unknown, opts: unknown, from: string): Promise<object> } = {
  requireEsm: () => { throw new Error("no ES module loader"); },
  dynamicImport: () => Promise.reject(new Error("no ES module loader")),
};

/**
 * A CommonJS file's import() calls, given to the ES loader with the file as their referrer: the engine would resolve them
 * against the runtime's own module, as the code is compiled by eval. Each `import` before its `(` becomes `$__imp`, a
 * parameter of the wrapper of the same length (so columns are kept). Only a file that has the word is lexed.
 */
function dynamicImports(content: string): string {
  if (!/\bimport\s*\(/.test(content)) return content;
  let found: number[];
  try { found = lex(content).dynamic; } catch { return content; }
  let out = content;
  for (const at of found.sort((a, b) => b - a)) out = `${out.slice(0, at)}$__imp${out.slice(at + 6)}`;
  return out;
}

/** Compiles `body` as a function of `params`, in the program's realm, with its own name for stack traces; the first line's position is kept. */
export function compileFunction(body: string, params: string[], file: string): (...a: unknown[]) => unknown {
  const text = body.startsWith("#!") ? `//${body.slice(2)}` : body;
  // (Indirect eval, so that the wrapper and the program's first line are one line: line numbers are the file's.)
  return (0, eval)(`(function (${params.join(", ")}) {${text}\n})\n//# sourceURL=${file}`) as (...a: unknown[]) => unknown;
}

export class Module {
  id: string;
  path: string;
  exports: unknown = {};
  filename: string | null = null;
  loaded = false;
  children: Module[] = [];
  paths: string[] = [];
  parent: Module | null | undefined;
  /** Module.prototype.require, as Node has it (a module made by a program, as promzard does, has only this); the module's own `require` (makeRequire) is set on each module the loader makes. */
  require(id: string): unknown {
    if (typeof id !== "string") throw nodeError("ERR_INVALID_ARG_TYPE", `The "id" argument must be of type string. Received ${id === null ? "null" : typeof id}`, TypeError);
    return load(id, this, false);
  }
  [key: string]: unknown;

  static _cache: Record<string, Module> = Object.create(null);
  static _pathCache: Record<string, string> = Object.create(null);
  static _extensions: Record<string, (module: Module, filename: string) => void> = Object.create(null);
  static globalPaths: string[] = [];
  static builtinModules = builtinModules;
  static isBuiltin = isBuiltin;
  static wrapper = ["(function (exports, require, module, __filename, __dirname) { ", "\n});"];
  static wrap(script: string): string { return `${Module.wrapper[0]}${script}${Module.wrapper[1]}`; }
  static Module = Module;
  static _nodeModulePaths(dir: string): string[] { return nodeModulesPaths(dir); }
  static _initPaths(): void {
    const env = (globalThis as { process?: { env?: Record<string, string> } }).process?.env ?? {};
    const home = env.HOME;
    Module.globalPaths = [...(env.NODE_PATH ? env.NODE_PATH.split(":").filter(Boolean) : []), ...(home ? [`${home}/.node_modules`, `${home}/.node_libraries`] : []), "/lib/node"];
  }
  static createRequire(from: string | URL): Require {
    let file = typeof from === "string" ? from : from.href;
    if (file.startsWith("file:")) file = decodeURIComponent(new URL(file).pathname);
    if (!file.startsWith("/")) throw nodeError("ERR_INVALID_ARG_VALUE", `The argument 'filename' must be a file URL object, file URL string, or absolute path string. Received '${file}'`, TypeError);
    const m = new Module(file, null);
    m.filename = file;
    m.paths = nodeModulesPaths(file.endsWith("/") ? file.slice(0, -1) : parent(file));
    return makeRequire(m);
  }
  static _resolveFilename(request: string, from: Module | null | undefined, isMain?: boolean, options?: { paths?: string[] }): string {
    void isMain;
    return resolveFilename(request, from ?? null, options);
  }
  static _load(request: string, from: Module | null | undefined, isMain?: boolean): unknown { return load(request, from ?? null, !!isMain); }
  static runMain(file?: string): void { runMain(file ?? (globalThis as unknown as { process: { argv: string[] } }).process.argv[1]!); }
  static syncBuiltinESMExports(): void {}
  static findSourceMap(): undefined { return undefined; }
  static SourceMap = class SourceMap {};
  static register(): void { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "module.register() (hooks in a thread of their own) is not available in OSSys's Node: module.registerHooks() is"); }
  static registerHooks(hooks: unknown): { deregister(): void } { return registerHooks(hooks); }
  static enableCompileCache(): { status: number; message: string } { return { status: 3, message: "Disabled: OSSys's Node keeps no compile cache" }; }
  static getCompileCacheDir(): undefined { return undefined; }
  static flushCompileCache(): void {}
  static constants = { compileCacheStatus: { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2, DISABLED: 3 } };
  static findPackageJSON(spec: string | URL, base?: string | URL): string | undefined {
    let file = typeof spec === "string" ? spec : decodeURIComponent(spec.pathname);
    if (file.startsWith("file:")) file = decodeURIComponent(new URL(file).pathname);
    if (!file.startsWith("/") && base) file = join(parent(typeof base === "string" ? base.replace(/^file:\/\//, "") : decodeURIComponent(base.pathname)), file);
    return packageScope(kindOf(file) === "directory" ? file : parent(file))?.path;
  }
  static stripTypeScriptTypes(): never { throw nodeError("ERR_OSSYS_NOT_SUPPORTED", "module.stripTypeScriptTypes() is not available in OSSys's Node"); }

  constructor(id = "", from: Module | null = null) {
    this.id = id;
    this.path = id ? parent(id) : ".";
    this.parent = from;
    if (from) from.children.push(this);
  }
  load(filename: string): void {
    this.filename = filename;
    this.paths = nodeModulesPaths(parent(filename));
    const ext = extensionOf(filename);
    (Module._extensions[ext] ?? Module._extensions[".js"]!)(this, filename);
    this.loaded = true;
  }
  _compile(content: string, filename: string): unknown {
    sources.set(filename, content);
    let fn: (...a: unknown[]) => unknown;
    try { fn = compileFunction(dynamicImports(content), ["exports", "require", "module", "__filename", "__dirname", "$__imp"], filename); } catch (e) {
      // A file that is neither .cjs nor in a package that says its type, written as an ES module: loaded as one (as Node 22 and later do).
      if (e instanceof SyntaxError && /\.(js|ts)$/.test(filename) && !packageScope(parent(filename))?.type && hasModuleSyntax(content)) {
        this.exports = esmHooks.requireEsm(filename, this);
        return undefined;
      }
      throw e;
    }
    const req = Object.hasOwn(this, "require") ? (this.require as Require) : makeRequire(this);
    return fn.call(this.exports, this.exports, req, this, filename, parent(filename), (s: unknown, o: unknown) => esmHooks.dynamicImport(s, o, filename));
  }
}
Module._extensions[".js"] = (m, filename) => {
  if (hooksOn()) { loadHooked(m, filename); return; }
  if (formatOf(filename) === "module") { m.exports = esmHooks.requireEsm(filename, m); return; }
  m._compile(readText(filename), filename);
};
Module._extensions[".ts"] = Module._extensions[".js"];
Module._extensions[".mts"] = Module._extensions[".js"];
Module._extensions[".cts"] = Module._extensions[".js"];
Module._extensions[".json"] = (m, filename) => {
  if (hooksOn()) { loadHooked(m, filename); return; }
  const text = readText(filename);
  try { m.exports = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text); } catch (e) { (e as Error).message = `${filename}: ${(e as Error).message}`; throw e; }
};
Module._extensions[".node"] = (_m, filename) => {
  throw addonError(filename);
};
/** Formats resolve hooks gave, for the load hooks of the same file. */
const resolvedFormats = new Map<string, string>();

/** A module's file through module.registerHooks' load hooks, then run as the format they say. */
function loadHooked(m: Module, filename: string, given?: { format: Format; source: string | undefined }): void {
  let format: Format, source: string | undefined;
  if (given) ({ format, source } = given);
  else {
    const hinted = resolvedFormats.get(filename);
    resolvedFormats.delete(filename);
    const own = filename.endsWith(".json") ? "json" : formatOf(pathOf(filename));
    const l = hookedLoad(keyToUrl(filename), { conditions: [...REQUIRE_CONDITIONS], format: hinted ?? formatWithTs(pathOf(filename), own), importAttributes: {} });
    ({ format, source } = settle(filename, l));
  }
  if (format === "builtin") { m.exports = builtin(builtinOfUrl(filename) ?? filename); return; }
  if (format === "json") {
    const text = source ?? readText(pathOf(filename));
    try { m.exports = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text); } catch (e) { (e as Error).message = `${filename}: ${(e as Error).message}`; throw e; }
    return;
  }
  if (format === "module") { m.exports = esmHooks.requireEsm(filename, m, source); return; }
  if (format === "addon") throw addonError(pathOf(filename));
  if (format === "wasm" || format === "unknown") throw nodeError("ERR_UNKNOWN_FILE_EXTENSION", `Unknown file extension "${filename.slice(filename.lastIndexOf("."))}" for ${filename}`, TypeError);
  m._compile(source ?? readText(pathOf(filename)), filename);
}

/** Module._resolveFilename through module.registerHooks' resolve hooks: the file, or a built-in's name. */
function resolveHooked(request: string, from: Module | null, isMain: boolean): { builtin: string } | { file: string } {
  const parentURL = from?.filename ? keyToUrl(from.filename) : undefined;
  const r = hookedResolve(request, { conditions: [...REQUIRE_CONDITIONS], importAttributes: {}, parentURL }, (spec, ctx) => {
    const by = ctx.parentURL === parentURL ? from : Object.assign(new Module(pathOf(urlToKey(ctx.parentURL ?? "")), null), { filename: ctx.parentURL ? pathOf(urlToKey(ctx.parentURL)) : null });
    if (by && by !== from) by.paths = nodeModulesPaths(parent(by.filename as string));
    const f = Module._resolveFilename(spec, by, isMain);
    const name = builtinName(f);
    return name !== null ? { url: `node:${name}`, format: "builtin" } : { url: keyToUrl(f), format: formatWithTs(f, f.endsWith(".json") ? "json" : formatOf(f)) };
  });
  const name = builtinOfUrl(r.url);
  if (name !== null) return { builtin: name };
  const file = urlToKey(r.url);
  if (r.format) resolvedFormats.set(file, r.format);
  return { file };
}

function extensionOf(file: string): string {
  const base = file.slice(file.lastIndexOf("/") + 1);
  // The longest registered extension that the name ends with (".test.js" before ".js"), else its last.
  for (let dot = base.indexOf("."); dot > 0 && dot < base.length; dot = base.indexOf(".", dot + 1)) {
    const ext = base.slice(dot);
    if (Module._extensions[ext]) return ext;
  }
  if (base.endsWith(".mjs") || base.endsWith(".cjs")) return ".js";
  return ".js";
}

export interface Require {
  (request: string): unknown;
  resolve: ((request: string, options?: { paths?: string[] }) => string) & { paths(request: string): string[] | null };
  cache: Record<string, Module>;
  main: Module | undefined;
  extensions: typeof Module._extensions;
}
let mainModule: Module | undefined;
let depth = 0;
export function makeRequire(m: Module): Require {
  const require = ((request: string) => {
    if (typeof request !== "string") throw nodeError("ERR_INVALID_ARG_TYPE", `The "id" argument must be of type string. Received ${request === null ? "null" : typeof request}`, TypeError);
    if (request === "") throw nodeError("ERR_INVALID_ARG_VALUE", "The argument 'id' must be a non-empty string. Received ''", TypeError);
    return load(request, m, false);
  }) as Require;
  require.resolve = Object.assign((request: string, options?: { paths?: string[] }) => resolveFilename(request, m, options), {
    paths: (request: string) => (isBuiltin(request) ? null : request.startsWith("./") || request.startsWith("../") ? [m.path] : [...nodeModulesPaths(m.path), ...Module.globalPaths]),
  });
  require.cache = Module._cache;
  require.main = mainModule;
  require.extensions = Module._extensions;
  (m as { require: unknown }).require = require;
  return require;
}

function load(request: string, from: Module | null, isMain: boolean, given?: { format: Format; source: string | undefined }): unknown {
  let filename: string;
  if (given) filename = request;
  else if (hooksOn()) {
    if (depth === 0) forgetKinds();
    const r = resolveHooked(request, from, isMain);
    if ("builtin" in r) return builtin(r.builtin);
    filename = r.file;
  } else {
    const name = builtinName(request);
    if (name !== null) return builtin(name);
    if (depth === 0) forgetKinds();
    filename = Module._resolveFilename === ownResolveFilename ? resolveFilename(request, from) : Module._resolveFilename(request, from, isMain);
    const b = builtinName(filename);
    if (b !== null) return builtin(b);
  }
  const cached = Module._cache[filename];
  if (cached) {
    if (from && !from.children.includes(cached)) from.children.push(cached);
    return cached.exports;
  }
  const refused = refusedPackage(pathOf(filename));
  if (refused) throw refused;
  const m = new Module(filename, from);
  if (isMain) { m.id = "."; mainModule = m; (globalThis as unknown as { process: { mainModule?: Module } }).process.mainModule = m; }
  makeRequire(m);
  if (isMain) (m.require as Require).main = m;
  Module._cache[filename] = m;
  depth++;
  try { if (given) { m.filename = filename; m.paths = nodeModulesPaths(parent(pathOf(filename))); loadHooked(m, filename, given); m.loaded = true; } else m.load(filename); } catch (e) { delete Module._cache[filename]; if (from) from.children.splice(from.children.indexOf(m), 1); throw e; } finally { depth--; }
  return m.exports;
}

const EXTENSIONS = () => Object.keys(Module._extensions);
function tryFile(path: string): string | null { return kindOf(path) === "file" ? realPath(path) : null; }
function tryExtensions(path: string): string | null {
  for (const ext of EXTENSIONS()) { const f = tryFile(path + ext); if (f) return f; }
  return null;
}
function loadAsFile(path: string): string | null { return tryFile(path) ?? tryExtensions(path); }
function loadIndex(dir: string): string | null { return tryExtensions(join(dir, "index")); }
function loadAsDirectory(dir: string): string | null {
  if (kindOf(dir) !== "directory") return null;
  const pkg = readPackage(dir);
  if (pkg?.main) {
    const m = join(dir, pkg.main);
    const found = loadAsFile(m) ?? loadIndex(m);
    if (found) return found;
  }
  return loadIndex(dir);
}
function loadPackageExports(pkg: PackageJson, subpath: string): string {
  const target = exportsResolve(pkg, subpath, REQUIRE_CONDITIONS);
  const found = tryFile(target);
  if (!found) throw notFound(target, null);
  return found;
}
function notFound(request: string, from: Module | null): Error {
  const stack: string[] = [];
  for (let m = from; m && m.filename; m = m.parent ?? null) stack.push(m.filename);
  const e = new Error(`Cannot find module '${request}'${stack.length ? `\nRequire stack:\n- ${stack.join("\n- ")}` : ""}`) as Error & { code: string; requireStack: string[] };
  e.code = "MODULE_NOT_FOUND";
  e.requireStack = stack;
  return e;
}

/** Module._resolveFilename: the file `request` names from `from`, as Node finds it. */
export function resolveFilename(request: string, from: Module | null, options?: { paths?: string[] }): string {
  const name = builtinName(request);
  if (name !== null) return request;
  const fromDir = from?.filename ? parent(from.filename) : sys().cwd;
  const key = `${fromDir}\0${request}`;
  if (!options && Module._pathCache[key] && kindOf(Module._pathCache[key]!) === "file") return Module._pathCache[key]!;
  const found = (() => {
    if (request.startsWith("#")) {
      const target = importsResolve(request, fromDir, REQUIRE_CONDITIONS);
      if (target.startsWith("bare:")) return resolveFilename(target.slice(5), from);
      return tryFile(target);
    }
    if (request.startsWith("/") || request.startsWith("./") || request.startsWith("../") || request === "." || request === "..") {
      const bases = options?.paths && !request.startsWith("/") ? options.paths : [fromDir];
      for (const base of bases) {
        const path = request.startsWith("/") ? join("/", request) : join(base, request);
        const f = (request.endsWith("/") ? null : loadAsFile(path)) ?? loadAsDirectory(path);
        if (f) return f;
      }
      return null;
    }
    const split = splitPackage(request);
    // A package may require itself by its own name, through its exports.
    if (split) {
      const self = packageScope(fromDir);
      if (self?.name === split[0] && self.exports !== undefined) return loadPackageExports(self, split[1]);
    }
    const dirs = options?.paths ? options.paths.flatMap((p) => nodeModulesPaths(p)) : [...(from?.paths?.length ? from.paths : nodeModulesPaths(fromDir)), ...Module.globalPaths];
    for (const dir of dirs) {
      if (kindOf(dir) !== "directory") continue;
      if (split) {
        const pkgDir = join(dir, split[0]);
        const pkg = kindOf(pkgDir) === "directory" ? readPackage(pkgDir) : null;
        if (pkg?.exports !== undefined && pkg.exports !== null) return loadPackageExports(pkg, split[1]);
      }
      const path = join(dir, request);
      const f = loadAsFile(path) ?? loadAsDirectory(path);
      if (f) return f;
    }
    return null;
  })();
  if (!found) throw notFound(request, from);
  if (!options) Module._pathCache[key] = found;
  return found;
}

/** Runs the program's main file as CommonJS (the entry point, when it is not an ES module). */
export function runMain(file: string): void { load(file, null, true); }
/** The main file as CommonJS, its text given by module.registerHooks' load hooks. */
export function runMainWith(file: string, source: string | undefined): void { load(file, null, true, { format: "commonjs", source }); }
/** The CommonJS exports of `file`, loaded if they are not yet (for an ES module importing it; its text given if the load hooks gave it). */
export function requireFile(file: string, from: Module | null = null, source?: string): unknown {
  // (Known by its key already: a module a hook gave a query to is not to be resolved again by its path.)
  const known = Module._cache[file];
  if (known) return known.exports;
  return load(file, from, false, source !== undefined ? { format: "commonjs", source } : undefined);
}
export function getMainModule(): Module | undefined { return mainModule; }

const ownResolveFilename = Module._resolveFilename;
Module._initPaths();
loaderHooks.module = () => Module;
