// ES modules. A module is run by the engine as a module: its source, with each import specifier
// replaced by the URL of what it resolves to, is given a URL of its own (a blob: URL in a browser worker, a data: URL
// in Node, which cannot import blob: URLs), and imported. Built-ins, CommonJS files and JSON are reached through small
// modules made for them. A cycle of imports is closed by a stand-in module whose bindings the module it stands for
// fills in as it runs (so a function it exports is there to call once that module has started, not before).
// require(esm) cannot wait for an import, so it runs the module as a function instead (see `requireEsm`).
import { nodeError } from "../errors.ts";
import { loop } from "../loop.ts";
import { sources } from "../lib/process.ts";
import { builtin, builtinName, isLater, notYet } from "../registry.ts";
import { sys } from "../sys.ts";
import { esmHooks, Module, requireFile, runMainWith } from "./cjs.ts";
import { hasModuleSyntax, lex, type Lexed } from "./lexer.ts";
import { addonError, exportsResolve, formatOf, refusedPackage, importsResolve, join, kindOf, packageScope, parent, readPackage, readRaw, readText, realPath, splitPackage } from "./resolve.ts";
import { builtinOfUrl, formatWithTs, hookedLoad, hookedResolve, hooksOn, keyToUrl, pathOf, settle, urlToKey, type Format } from "./hooks.ts";

export const IMPORT_CONDITIONS = ["node", "import", "module-sync"];
/**
 * The global by which module text reaches the runtime. Its text names nothing else: a module may declare a `Symbol`, a
 * `globalThis` or a `JSON` of its own, but `__ossys$` begins only the names made here.
 */
const REGISTRY = "__ossys$esm";

/** Where a specifier leads: a built-in, or a file and its format (and, through hooks, its text and the key it is known by). */
type Target = { builtin: string } | { file: string; format: "module" | "commonjs" | "json" | "wasm" | "addon" | "unknown"; source?: string };

/** Whether module URLs are data: (Node, whose import() takes no blob: URL) or blob: (a browser worker). */
let useData = false;
export function setUrlKind(data: boolean): void { useData = data; }

function moduleUrl(source: string, file: string): string {
  const text = `${source}\n//# sourceURL=${file}`;
  if (useData) return `data:text/javascript;base64,${base64(new TextEncoder().encode(text))}`;
  return URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
}
function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const fileUrl = (file: string) => `file://${file.split("/").map(encodeURIComponent).join("/")}`;

// ---- resolution ----

function notFound(spec: string, from: string): Error {
  return nodeError("ERR_MODULE_NOT_FOUND", `Cannot find ${spec.startsWith("/") || spec.startsWith(".") ? "module" : "package"} '${spec.startsWith(".") ? join(parent(from), spec) : spec}' imported from ${from}`);
}
/** An ES module's resolution of `spec` from the file `from` (no extensions tried, as Node's). */
export function resolveEsm(spec: string, from: string): Target {
  const name = builtinName(spec);
  if (name !== null) return { builtin: name };
  let file: string;
  if (spec.startsWith("file:")) file = decodeURIComponent(new URL(spec).pathname);
  else if (spec.startsWith("/")) file = join("/", spec);
  else if (spec.startsWith("./") || spec.startsWith("../") || spec === "." || spec === "..") file = join(parent(from), spec);
  else if (spec.startsWith("#")) {
    const t = importsResolve(spec, parent(from), IMPORT_CONDITIONS);
    if (t.startsWith("bare:")) return resolveEsm(t.slice(5), from);
    file = t;
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) {
    throw nodeError("ERR_UNSUPPORTED_ESM_URL_SCHEME", `Only URLs with a scheme in: file and node are supported by the default ESM loader. Received protocol '${spec.slice(0, spec.indexOf(":") + 1)}'`);
  } else file = resolvePackage(spec, from);
  const kind = kindOf(file);
  if (kind === "directory") throw nodeError("ERR_UNSUPPORTED_DIR_IMPORT", `Directory import '${file}' is not supported resolving ES modules imported from ${from}`);
  if (kind === null) throw notFound(spec, from);
  const real = realPath(file);
  return { file: real, format: detect(real) };
}
function resolvePackage(spec: string, from: string): string {
  const split = splitPackage(spec);
  if (!split) throw nodeError("ERR_INVALID_MODULE_SPECIFIER", `Invalid module "${spec}" is not a valid package name imported from ${from}`, TypeError);
  const [name, sub] = split;
  const self = packageScope(parent(from));
  if (self?.name === name && self.exports !== undefined) return exportsResolve(self, sub, IMPORT_CONDITIONS);
  for (let d = parent(from); ; d = parent(d)) {
    if (!d.endsWith("/node_modules")) {
      const pkgDir = join(d === "/" ? "/node_modules" : `${d}/node_modules`, name);
      if (kindOf(pkgDir) === "directory") {
        const pkg = readPackage(pkgDir);
        if (pkg?.exports !== undefined && pkg.exports !== null) return exportsResolve(pkg, sub, IMPORT_CONDITIONS);
        if (sub === ".") {
          // The legacy main: main, with .js, .json or .node, or its index; else index.js.
          const tries = pkg?.main ? [pkg.main, `${pkg.main}.js`, `${pkg.main}.json`, `${pkg.main}.node`, `${pkg.main}/index.js`, `${pkg.main}/index.json`, `${pkg.main}/index.node`] : [];
          for (const t of [...tries, "index.js"]) { const f = join(pkgDir, t); if (kindOf(f) === "file") return f; }
          throw notFound(spec, from);
        }
        return join(pkgDir, sub);
      }
    }
    if (d === "/") break;
  }
  throw notFound(spec, from);
}
/**
 * Where `spec` leads from the module known by `from`: as resolveEsm finds it, or, with module.registerHooks' hooks, as
 * they resolve and load it (`file` is then the module's key: its path, with any query a hook gave its URL).
 */
function locate(spec: string, from: string | undefined, type?: string): Target {
  const base = from ?? `${sys().cwd === "/" ? "" : sys().cwd}/[eval]`;
  if (!hooksOn()) return resolveEsm(spec, base);
  const attrs: Record<string, string> = type ? { type } : {};
  const r = hookedResolve(spec, { conditions: [...IMPORT_CONDITIONS], importAttributes: attrs, parentURL: from === undefined ? undefined : keyToUrl(from) }, (s, c) => {
    const t = resolveEsm(s, c.parentURL ? (c.parentURL.startsWith("file:") ? pathOf(urlToKey(c.parentURL)) : base) : base);
    return "builtin" in t ? { url: `node:${t.builtin}`, format: "builtin" } : { url: keyToUrl(t.file), format: formatWithTs(t.file, t.format) };
  });
  return loadTarget(r.url, r.format, attrs);
}
/** A module through the load hooks. */
function loadTarget(url: string, format: string | null | undefined, attrs: Record<string, string>): Target {
  const name = builtinOfUrl(url);
  const l = hookedLoad(url, { conditions: [...IMPORT_CONDITIONS], format: name !== null ? "builtin" : format, importAttributes: attrs });
  if (l.format === "builtin") {
    const b = builtinOfUrl(url);
    if (b === null) throw nodeError("ERR_UNKNOWN_BUILTIN_MODULE", `No such built-in module: ${url}`);
    return { builtin: b };
  }
  const key = urlToKey(url);
  const { format: f, source } = settle(key, l);
  return { file: key, format: f as Exclude<Format, "builtin" | "module-typescript" | "commonjs-typescript">, ...(source !== undefined ? { source } : {}) };
}

/** A file's format; a `.js` file outside any "type" that is written as a module is one (as Node 22 and later detect it). */
function detect(file: string): "module" | "commonjs" | "json" | "wasm" | "addon" | "unknown" {
  const f = formatOf(file);
  if (f === "commonjs" && !file.endsWith(".cjs") && !file.endsWith(".cts") && !packageScope(parent(file))?.type) {
    let text: string;
    // (TypeScript a hook will compile may have what stripping refuses: an enum.)
    try { text = readText(file); } catch (e) { if (!hooksOn()) throw e; text = readRaw(file); }
    if (hasModuleSyntax(text)) return "module";
  }
  return f;
}

// ---- linking: each module given a URL ----

interface Linked { url: string; exportNames?: string[] }
const linked = new Map<string, Linked>();
/** Modules being linked (in the depth-first walk), each with the stand-in made for an import that came back to it, if any. */
const linking = new Map<string, { stub?: { url: string; names: string[] }; lexed: Lexed; source: string }>();
/** Namespaces of modules run, by file (for require(esm) of one already imported). */
const namespaces = new Map<string, object>();

function facadeOf(names: string[], getter: string): string {
  const lines = [`const __ossys$m = ${getter};`, "export default __ossys$m;"];
  names.filter((n) => n !== "default").forEach((n, i) => {
    lines.push(`const __ossys$x${i} = __ossys$m[${JSON.stringify(n)}];`);
    lines.push(`export { __ossys$x${i} as ${JSON.stringify(n)} };`);
  });
  return lines.join("\n");
}

function linkTarget(t: Target, from: string, type?: string): string {
  if ("builtin" in t) {
    const key = `builtin:${t.builtin}`;
    const had = linked.get(key);
    if (had) return had.url;
    if (isLater(t.builtin)) throw notYet(t.builtin);
    const m = builtin(t.builtin) as object;
    const names = builtinExports(m);
    const url = moduleUrl(facadeOf(names, `${REGISTRY}.builtin(${JSON.stringify(t.builtin)})`), `node:${t.builtin}`);
    linked.set(key, { url, exportNames: names });
    return url;
  }
  const { file, format } = t;
  if (type === "json" || format === "json") {
    if (format !== "json") throw nodeError("ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE", `Module "${fileUrl(file)}" is not of type "json"`, TypeError);
    const key = `json:${file}`;
    const had = linked.get(key);
    if (had) return had.url;
    const url = moduleUrl(`export default JSON.parse(${JSON.stringify(t.source ?? readText(file))});`, file);
    linked.set(key, { url });
    return url;
  }
  if (format === "addon") throw addonError(file);
  if (format === "wasm") throw nodeError("ERR_UNKNOWN_FILE_EXTENSION", `Unknown file extension ".wasm" for ${file}`, TypeError);
  if (format === "commonjs" || format === "unknown") {
    const key = `cjs:${file}`;
    const had = linked.get(key);
    if (had) return had.url;
    if (format === "unknown") throw nodeError("ERR_UNKNOWN_FILE_EXTENSION", `Unknown file extension "${file.slice(file.lastIndexOf("."))}" for ${file}`, TypeError);
    const exports = requireFile(file, null, t.source);
    const names = exports !== null && (typeof exports === "object" || typeof exports === "function") ? Object.keys(exports) : [];
    const url = moduleUrl(facadeOf(names, `${REGISTRY}.cjs(${JSON.stringify(file)})`), file);
    linked.set(key, { url, exportNames: names });
    return url;
  }
  void from;
  return linkModule(file, t.source);
}

/** The URL of the ES module in `file`, with everything it imports linked first. */
function linkModule(file: string, given?: string): string {
  const done = linked.get(file);
  if (done) return done.url;
  const open = linking.get(file);
  if (open) {
    // An import that comes back round: a stand-in with the module's export names, which it fills in as it runs.
    if (!open.stub) {
      const names = exportNames(file, new Set());
      const decl = names.map((n, i) => `let __ossys$c${i};`).join("");
      const exp = names.map((n, i) => `__ossys$c${i} as ${JSON.stringify(n)}`).join(", ");
      const set = names.map((n, i) => `try { __ossys$c${i} = g(${JSON.stringify(n)}); } catch {}`).join("\n");
      open.stub = { url: moduleUrl(`${decl}\nexport { ${exp} };\nexport function __ossys$fill(g) {\n${set}\n}`, `${file} (cycle)`), names };
    }
    return open.stub.url;
  }
  const refused = refusedPackage(pathOf(file));
  if (refused) throw refused;
  const source = given ?? readText(file);
  sources.set(file, source);
  let lexed: Lexed;
  try { lexed = lex(source); } catch { lexed = { imports: [], exports: [], dynamic: [], meta: [], topLevelAwait: false }; }
  linking.set(file, { lexed, source });
  const edits: { start: number; end: number; text: string }[] = [];
  try {
    for (const imp of lexed.imports) {
      const t = locate(imp.spec, file, imp.type);
      edits.push({ start: imp.specStart, end: imp.specEnd, text: JSON.stringify(linkTarget(t, file, imp.type)) });
      // (What it is was checked here; the module made for it is JavaScript, which the engine would refuse as "json".)
      if (imp.attributes) edits.push({ start: imp.attributes[0], end: imp.attributes[1], text: "" });
    }
  } catch (e) { linking.delete(file); throw e; }
  for (const d of lexed.dynamic) edits.push({ start: d, end: d + "import".length, text: "__ossys$import" });
  for (const m of lexed.meta) edits.push({ start: m.start, end: m.end, text: "__ossys$meta" });
  const open2 = linking.get(file)!;
  linking.delete(file);
  let prelude = "";
  if (lexed.dynamic.length) prelude += `const __ossys$import = (s, o) => ${REGISTRY}.dynamicImport(s, o, ${JSON.stringify(file)});`;
  if (lexed.meta.length) prelude += `const __ossys$meta = ${REGISTRY}.meta(${JSON.stringify(file)});`;
  let tail = "";
  if (open2.stub) {
    // Fill the stand-in at the start (functions declared are there already) and again at the end.
    const getters = cycleGetters(file, lexed, edits);
    prelude += `import { __ossys$fill } from ${JSON.stringify(open2.stub.url)};__ossys$fill(${getters.fn});`;
    tail = `\n${getters.imports}\n__ossys$fill(${getters.fn});`;
  }
  let text = apply(source.startsWith("#!") ? `//${source.slice(2)}` : source, edits);
  text = prelude + text + tail;
  const url = moduleUrl(text, file);
  linked.set(file, { url });
  return url;
}
function apply(source: string, edits: { start: number; end: number; text: string }[]): string {
  edits.sort((a, b) => a.start - b.start);
  let out = "", at = 0;
  for (const e of edits) { out += source.slice(at, e.start) + e.text; at = e.end; }
  return out + source.slice(at);
}
/** For a module in a cycle: a function giving each of its exports' values by name, and what it must import for its re-exports. */
function cycleGetters(file: string, lexed: Lexed, edits: { start: number; end: number; text: string }[]): { fn: string; imports: string } {
  const cases: string[] = [];
  const imports: string[] = [];
  for (const e of lexed.exports) {
    for (const { exported, local } of e.names) {
      if (e.kind === "default" && !local) {
        // `export default <expression>`: given a name of its own so that it can be read.
        edits.push({ start: e.start, end: e.end, text: "const __ossys$default = " });
        cases.push(`case "default": return __ossys$default;`);
        tail(edits, "export { __ossys$default as default };");
        continue;
      }
      cases.push(`case ${JSON.stringify(exported)}: return ${local};`);
    }
  }
  lexed.imports.filter((i) => i.kind === "export").forEach((imp, n) => {
    const url = JSON.parse(edits.find((e) => e.start === imp.specStart)!.text) as string;
    imports.push(`import * as __ossys$r${n} from ${JSON.stringify(url)};`);
    if (imp.reexports === "*") cases.push(`default: if (n in __ossys$r${n}) return __ossys$r${n}[n];`);
    else for (const r of imp.reexports) cases.push(`case ${JSON.stringify(r.exported)}: return ${r.imported === "*" ? `__ossys$r${n}` : `__ossys$r${n}[${JSON.stringify(r.imported)}]`};`);
  });
  void file;
  return { fn: `(n) => { switch (n) { ${cases.join(" ")} } }`, imports: imports.join("\n") };
}
function tail(edits: { start: number; end: number; text: string }[], text: string): void {
  edits.push({ start: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER, text: `\n${text}` });
}
/** The names a module exports (its own, and those it re-exports, `export *` followed). */
function exportNames(file: string, seen: Set<string>, given?: string): string[] {
  if (seen.has(file)) return [];
  seen.add(file);
  const lexed = linking.get(file)?.lexed ?? lex(given ?? readText(file));
  const names = new Set<string>();
  for (const e of lexed.exports) for (const n of e.names) names.add(n.exported);
  for (const imp of lexed.imports) {
    if (imp.kind !== "export") continue;
    if (imp.reexports !== "*") { for (const r of imp.reexports) names.add(r.exported); continue; }
    try {
      const t = locate(imp.spec, file);
      const more = "builtin" in t ? builtinExports(builtin(t.builtin)) : t.format === "module" ? exportNames(t.file, seen, t.source) : t.format === "commonjs" ? Object.keys(requireFile(t.file, null, t.source) as object) : [];
      for (const n of more) if (n !== "default") names.add(n);
    } catch { /* reported when it is linked */ }
  }
  return [...names];
}

// ---- running ----

/** Imports the ES module in `file` (and what it imports), resolving to its namespace. */
export async function importFile(file: string): Promise<object> {
  const real = realPath(file);
  const url = linkModule(real);
  const ns = (await import(/* @vite-ignore */ url)) as object;
  namespaces.set(real, ns);
  return ns;
}

/**
 * The program's main file through module.registerHooks' hooks (as Node runs it, by the ES loader, when hooks are
 * registered): an ES module imported, CommonJS run as the main module, JSON read.
 */
export async function importEntry(file: string): Promise<void> {
  const t = locate(keyToUrl(realPath(file)), undefined);
  if ("builtin" in t) return;
  if (t.format === "module") { const ns = (await import(/* @vite-ignore */ linkModule(t.file, t.source))) as object; namespaces.set(t.file, ns); return; }
  if (t.format === "commonjs") { runMainWith(t.file, t.source); return; }
  await import(/* @vite-ignore */ linkTarget(t, t.file));
}

/** Runs `code` as an ES module standing at `file` (-e, -p and standard input with --input-type=module). */
export async function importSource(code: string, file: string): Promise<object> {
  return (await import(/* @vite-ignore */ linkModule(file, code))) as object;
}

/** What module code calls (made global under a symbol, as module URLs cannot import the runtime). */
const registry = {
  builtin: (name: string) => builtin(name),
  cjs: (file: string) => requireFile(file),
  meta(file: string) {
    return {
      url: fileUrl(file), filename: file, dirname: parent(file),
      main: (globalThis as unknown as { process: { argv: string[] } }).process.argv[1] === file,
      resolve: (spec: string) => {
        if (hooksOn()) return hookedResolve(spec, { conditions: [...IMPORT_CONDITIONS], importAttributes: {}, parentURL: keyToUrl(file) }, (s) => {
          const t = resolveEsm(s, pathOf(file));
          return { url: "builtin" in t ? `node:${t.builtin}` : fileUrl(t.file) };
        }).url;
        const t = resolveEsm(spec, file);
        return "builtin" in t ? `node:${t.builtin}` : fileUrl(t.file);
      },
    };
  },
  /** import(): the engine's own import of the module made for it, which waits as fetches do (a blob: URL's, in a browser): so the loop is held meanwhile, or the program would end with it pending (npm's import of chalk did). */
  dynamicImport(spec: unknown, opts: { with?: { type?: string }; assert?: { type?: string } } | undefined, from: string): Promise<object> {
    return loop.hold(dynamicImportNow(spec, opts, from));
  },
};
async function dynamicImportNow(spec: unknown, opts: { with?: { type?: string }; assert?: { type?: string } } | undefined, from: string): Promise<object> {
  const s = String(spec);
  const type = opts?.with?.type ?? opts?.assert?.type;
  const t = locate(s, from, type);
  if ("file" in t && t.format === "module" && !type) {
    if (!hooksOn()) return importFile(t.file);
    const ns = namespaces.get(t.file) ?? ((await import(/* @vite-ignore */ linkModule(t.file, t.source))) as object);
    namespaces.set(t.file, ns);
    return ns;
  }
  const url = linkTarget(t, from, type);
  return (await import(/* @vite-ignore */ url)) as object;
}

/** What a built-in exports by name: its enumerable keys, and for one that is a class (node:module) its static members too. */
function builtinExports(m: unknown): string[] {
  if (typeof m === "function") return Object.getOwnPropertyNames(m).filter((k) => k !== "length" && k !== "name" && k !== "prototype" && k !== "arguments" && k !== "caller");
  return m !== null && typeof m === "object" ? Object.keys(m) : [];
}

/** Puts the registry where module code finds it. */
export function installEsm(): void {
  Object.defineProperty(globalThis, REGISTRY, { value: registry, configurable: false, enumerable: false, writable: false });
  esmHooks.requireEsm = requireEsm;
  esmHooks.dynamicImport = (s, o, from) => registry.dynamicImport(s, o as undefined, from);
  installFunctionImport();
}

/**
 * `new Function(..., "return import(m)")`, as bundled command-line tools write it (prettier's bin) to reach an ES module from
 * CommonJS. V8 resolves such an import() against the script that called the constructor; ours would go against the
 * runtime's own module. The global Function is wrapped: a body with an import() in it has it given to the ES loader, with
 * as referrer the program file nearest the top of the caller's stack (one with a plain path: the runtime's own are URLs).
 * Any other body is the engine's own Function, unchanged.
 */
function installFunctionImport(): void {
  const Original = Function;
  const caller = (): string => {
    for (const line of (new Error().stack ?? "").split("\n").slice(2)) {
      // (V8 writes "at f (/file:1:2)" or "at /file:1:2"; Firefox "f@/file:1:2".)
      const m = /(?:^at |\(|@)(\/[^/():][^():]*):\d+:\d+\)?$/.exec(line.trim());
      if (m) return m[1]!;
    }
    const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
    return `${cwd === "/" ? "" : cwd}/[eval]`;
  };
  const Wrapped = function Function(this: unknown, ...args: string[]): unknown {
    const body = args.length ? String(args[args.length - 1]) : "";
    if (!/\bimport\s*\(/.test(body)) return Reflect.construct(Original, args, new.target ?? Original);
    let found: number[];
    try { found = lex(body).dynamic; } catch { return Reflect.construct(Original, args, new.target ?? Original); }
    let text = body;
    for (const at of found.sort((a, b) => b - a)) text = `${text.slice(0, at)}$__imp${text.slice(at + 6)}`;
    const from = caller();
    const params = args.slice(0, -1).map(String).join(", ");
    const imp = (s: unknown, o: unknown) => registry.dynamicImport(s, o as undefined, from);
    return new Original("$__imp", `return function anonymous(${params}\n) {\n${text}\n}`)(imp);
  } as unknown as FunctionConstructor;
  Object.defineProperty(Wrapped, "prototype", { value: Original.prototype });
  Object.setPrototypeOf(Wrapped, Original);
  Object.defineProperty(globalThis, "Function", { value: Wrapped, configurable: true, writable: true, enumerable: false });
}

// ---- require(esm) ----

const syncNamespaces = new Map<string, object>();
/**
 * require(esm): the module run at once as a function. Its exports are live (getters on its own bindings); what it imports is
 * taken as it is when it starts (as CommonJS would have it), which differs from an import only where a module changes
 * what it exports after it has run, or within a cycle. A module with a top-level await cannot be required, as in Node.
 */
export function requireEsm(file: string, from: Module | null, given?: string): unknown {
  const done = namespaces.get(file) ?? syncNamespaces.get(file);
  if (done) return unwrap(done);
  const refused = refusedPackage(pathOf(file));
  if (refused) throw refused;
  const source = given ?? readText(file);
  sources.set(file, source);
  const lexed = lex(source);
  if (lexed.topLevelAwait) {
    throw nodeError("ERR_REQUIRE_ASYNC_MODULE", `require() cannot be used on an ESM graph with top-level await. Use import() instead. To see where the top-level await comes from, use --experimental-print-required-tla.\n  From ${from?.filename ?? "the program"}\n  Requiring ${file}`);
  }
  const ns: Record<string | symbol, unknown> = Object.create(null);
  Object.defineProperty(ns, Symbol.toStringTag, { value: "Module" });
  syncNamespaces.set(file, ns);
  const edits: { start: number; end: number; text: string }[] = [];
  const prelude: string[] = [];
  let n = 0;
  const getters: string[] = [];
  for (const imp of lexed.imports) {
    const v = `__ossys$i${n++}`;
    prelude.push(`const ${v} = __ossys$req(${JSON.stringify(imp.spec)}, ${JSON.stringify(imp.type ?? "")});`);
    edits.push({ start: imp.start, end: imp.end, text: blankLines(source.slice(imp.start, imp.end)) });
    void imp.attributes;
    for (const b of imp.bindings) prelude.push(`const ${b.local} = ${b.imported === "*" ? v : `${v}[${JSON.stringify(b.imported)}]`};`);
    if (imp.kind === "export") {
      if (imp.reexports === "*") prelude.push(`__ossys$star(${v});`);
      else for (const r of imp.reexports) getters.push(`[${JSON.stringify(r.exported)}, () => ${r.imported === "*" ? v : `${v}[${JSON.stringify(r.imported)}]`}]`);
    }
  }
  for (const e of lexed.exports) {
    if (e.kind === "list") edits.push({ start: e.start, end: e.end, text: blankLines(source.slice(e.start, e.end)) });
    else if (e.kind === "decl") edits.push({ start: e.start, end: e.end, text: "      " });
    else if (e.declared) edits.push({ start: e.start, end: e.end, text: " ".repeat(e.end - e.start) });
    else edits.push({ start: e.start, end: e.end, text: "const __ossys$default =" });
    for (const { exported, local } of e.names) getters.push(`[${JSON.stringify(exported)}, () => ${local || "__ossys$default"}]`);
  }
  for (const d of lexed.dynamic) edits.push({ start: d, end: d + "import".length, text: "__ossys$import" });
  for (const m of lexed.meta) edits.push({ start: m.start, end: m.end, text: "__ossys$meta" });
  const head = `"use strict";${prelude.join("")}__ossys$exports([${getters.join(",")}]);`;
  const body = head + apply(source.startsWith("#!") ? `//${source.slice(2)}` : source, edits);
  const fn = (0, eval)(`(function (__ossys$req, __ossys$exports, __ossys$star, __ossys$import, __ossys$meta) {${body}\n})\n//# sourceURL=${file}`) as (...a: unknown[]) => void;
  const req = (spec: string, type: string) => {
    const t = locate(spec, file, type || undefined);
    if ("builtin" in t) { if (isLater(t.builtin)) throw notYet(t.builtin); const m = builtin(t.builtin) as Record<string, unknown>; const ns: Record<string, unknown> = { default: m }; for (const k of builtinExports(m)) ns[k] = m[k]; return ns; }
    if (type === "json" || t.format === "json") return { default: JSON.parse(t.source ?? readText(t.file)) };
    if (t.format === "module") { const r = requireEsm(t.file, from, t.source); return namespaces.get(t.file) ?? syncNamespaces.get(t.file) ?? r; }
    const exports = requireFile(t.file, null, t.source);
    return exports !== null && typeof exports === "object" ? { ...exports, default: exports } : { default: exports };
  };
  const define = (list: [string, () => unknown][]) => { for (const [name, get] of list) Object.defineProperty(ns, name, { get, enumerable: true, configurable: false }); };
  const star = (from: Record<string, unknown>) => { for (const k of Object.keys(from)) if (k !== "default" && !(k in ns)) Object.defineProperty(ns, k, { get: () => from[k], enumerable: true }); };
  try {
    fn.call(undefined, req, define, star, (s: unknown, o: unknown) => registry.dynamicImport(s, o as undefined, file), registry.meta(file));
  } catch (e) { syncNamespaces.delete(file); throw e; }
  return unwrap(ns);
}
/** What require gives for a namespace: it, or what it exports as "module.exports" (Node 23 and later). */
function unwrap(ns: object): unknown {
  return "module.exports" in ns ? (ns as Record<string, unknown>)["module.exports"] : ns;
}
/** Text of the same lines, blank (so that line numbers stay the file's). */
function blankLines(s: string): string { return s.replace(/[^\n]/g, " "); }

export { Module };
void sys;
