// Module resolution as Node does it: relative and absolute paths, `node_modules` up the tree, package.json's `main`,
// `exports` (with conditions, subpaths and `*` patterns) and `imports` (`#name`), self-reference by a package's own
// name, and the format of a file (CommonJS or an ES module: the extension, the nearest package.json's "type").
import { nodeError } from "../errors.ts";
import { sys } from "../sys.ts";
import { stripTypes } from "./strip-types.ts";

export type Kind = "file" | "directory" | null;
/** What is at a path (links followed), asked once per path per turn of resolution: lookups repeat a lot. */
const kinds = new Map<string, Kind>();
export function kindOf(path: string): Kind {
  let k = kinds.get(path);
  if (k !== undefined) return k;
  const r = sys().root.statAt(sys().walk(path));
  k = !r.ok ? null : r.value.kind === "directory" ? "directory" : "file";
  if (kinds.size > 20000) kinds.clear();
  kinds.set(path, k);
  return k;
}
/** Forgets what is known of paths (after the program may have changed the tree: a file written, a module installed). */
export function forgetKinds(): void { kinds.clear(); packages.clear(); }

export function readText(path: string): string {
  if (/\.[mc]?ts$/.test(path)) return stripText(path, readRaw(path));
  return readRaw(path);
}
/** TypeScript, as Node 24 runs it: types stripped, but not under node_modules. */
export function stripText(path: string, source: string): string {
  if (path.includes("/node_modules/")) throw nodeError("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING", `Stripping types is currently unsupported for files under node_modules, for "file://${path}"`);
  return stripTypes(source);
}
export function readRaw(path: string): string {
  const s = sys();
  const f = s.root.openAt(s.walk(path), 1 /* read */, 0);
  if (!f.ok) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT", errno: -2, syscall: "open", path });
  try {
    const parts: Uint8Array[] = [];
    for (;;) {
      const r = s.again(() => f.value.read(512 * 1024)); // (A reply must fit the 1 MiB ring.)
      if (!r.ok || r.value.length === 0) break;
      parts.push(r.value);
      // (A module's file is a regular file: a short read is its end, so no read more to find it.)
      if (r.value.length < 512 * 1024) break;
    }
    const all = parts.length === 1 ? parts[0]! : (() => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; })();
    return new TextDecoder().decode(all);
  } finally { f.value.drop(); }
}

/**
 * The error for loading a native addon (`file`, a .node), naming it and saying why, from what its first bytes say
 * it is: machine code for some system (which a browser cannot run), or not a shared object at all.
 */
export function addonError(file: string): Error {
  let what: string;
  const s = sys();
  const f = s.root.openAt(s.walk(file), 1 /* read */, 0);
  if (!f.ok) what = "not there";
  else {
    try {
      const r = s.again(() => f.value.read(20));
      const b = r.ok ? r.value : new Uint8Array(0);
      const word = (i: number) => b[i]! | (b[i + 1]! << 8);
      if (b[0] === 0x7f && b[1] === 0x45 && b[2] === 0x4c && b[3] === 0x46) what = `a native addon: machine code for ${({ 0x3e: "x86-64", 0xb7: "ARM64", 0x03: "x86", 0x28: "ARM", 0xf3: "RISC-V" } as Record<number, string>)[word(18)] ?? "a processor"} Linux (an ELF shared object)`;
      else if (b.length >= 4 && [0xcf, 0xce, 0xca].includes(b[0]!) && b[1] === 0xfa && b[2] === 0xed && b[3] === 0xfe || b[0] === 0xca && b[1] === 0xfe) what = "a native addon: machine code for macOS (Mach-O)";
      else if (b[0] === 0x4d && b[1] === 0x5a) what = "a native addon: machine code for Windows (a DLL)";
      else if (b[0] === 0 && b[1] === 0x61 && b[2] === 0x73 && b[3] === 0x6d) what = "WebAssembly named .node (load it with WebAssembly.instantiate, or the package's own loader for it)";
      else what = "not a shared object";
    } finally { f.value.drop(); }
  }
  const why = what === "not there" ? "no such file" : what.startsWith("a native addon") ? `${what}, and OSSys's Node runs in a browser, where native machine code cannot be loaded: use the package's WebAssembly or pure JavaScript build if it has one` : what;
  return Object.assign(nodeError("ERR_DLOPEN_FAILED", `Cannot load ${file}: ${why}`), { path: file });
}

/** Where the help page for Node programs is (esbuild, Vite, tsx, images). */
export const NODE_HELP = "/apps/Docs/Node.html";

/**
 * Packages known not to run in OSSys's Node, refused when their first file is loaded, with what to use instead, rather
 * than left to fail later or wait for ever. sharp's WebAssembly build loads, but its first operation waits for ever:
 * its thread pool posts a shared WebAssembly.Memory and a WebAssembly.Module, which our threads cannot yet carry
 * (`docs/ref/node.md`). Refused at load, a package that tries sharp and falls back (many do) falls back.
 */
export function refusedPackage(file: string): Error | null {
  if (!file.includes("/node_modules/sharp/") || !/\/node_modules\/sharp\/(lib|dist)\/[^/]+$/.test(file)) return null;
  return Object.assign(nodeError("ERR_OSSYS_NOT_SUPPORTED", `sharp does not run in OSSys's Node yet: its WebAssembly build needs threads that share WebAssembly memory, which OSSys's Node cannot yet give it. For images use jimp (JavaScript) or the @jsquash packages (WebAssembly): see ${NODE_HELP}`), { path: file });
}

/** A line or two after an error nothing caught, when it is one OSSys can say more about (printed before Node's version). */
export function hintFor(e: unknown): string {
  if (!(e instanceof Error) || typeof e.message !== "string") return "";
  if (/^Unsupported platform: \S+ wasm32\b/.test(e.message) && /\/node_modules\/esbuild\//.test(e.stack ?? "")) {
    const dir = /(\/\S*?\/node_modules\/esbuild)\//.exec(e.stack ?? "")?.[1];
    let version = "";
    try { const v = dir ? readPackage(dir)?.raw.version : undefined; if (typeof v === "string") version = `@${v}`; } catch { /* none */ }
    return `\nesbuild's native programs do not run in OSSys; its WebAssembly build, esbuild-wasm, does the same work. Add\n  "overrides": { "esbuild": "npm:esbuild-wasm${version}" }\nto package.json and install again (for esbuild as your own dependency: npm install esbuild@npm:esbuild-wasm${version}). See ${NODE_HELP}\n`;
  }
  return "";
}

/** A file's real path (links followed), as Node keys modules by. */
export function realPath(path: string): string {
  const r = sys().root.realPathAt(sys().walk(path));
  if (!r.ok) return path;
  return r.value.startsWith("/") ? r.value : `/${r.value}`;
}

export interface PackageJson { path: string; dir: string; name?: string; main?: string; type?: string; exports?: unknown; imports?: unknown; raw: Record<string, unknown> }
const packages = new Map<string, PackageJson | null>();
export function readPackage(dir: string): PackageJson | null {
  const path = dir === "/" ? "/package.json" : `${dir}/package.json`;
  let p = packages.get(path);
  if (p !== undefined) return p;
  p = null;
  if (kindOf(path) === "file") {
    let raw: Record<string, unknown>;
    try { raw = JSON.parse(readText(path)) as Record<string, unknown>; } catch (e) {
      throw Object.assign(new Error(`Invalid package config ${path}: ${(e as Error).message}`), { code: "ERR_INVALID_PACKAGE_CONFIG" });
    }
    p = {
      path, dir, raw,
      ...(typeof raw.name === "string" ? { name: raw.name } : {}),
      ...(typeof raw.main === "string" ? { main: raw.main } : {}),
      ...(typeof raw.type === "string" ? { type: raw.type } : {}),
      ...(raw.exports !== undefined ? { exports: raw.exports } : {}),
      ...(raw.imports !== undefined ? { imports: raw.imports } : {}),
    };
  }
  packages.set(path, p);
  return p;
}
/** The nearest package.json at or above `dir` (stopping at a node_modules directory's own level). */
export function packageScope(dir: string): PackageJson | null {
  for (let d = dir; ; d = parent(d)) {
    if (d.endsWith("/node_modules")) return null;
    const p = readPackage(d);
    if (p) return p;
    if (d === "/") return null;
  }
}

export const parent = (p: string) => { const i = p.lastIndexOf("/"); return i <= 0 ? "/" : p.slice(0, i); };
export const join = (a: string, b: string) => normalise(a === "/" ? `/${b}` : `${a}/${b}`);
export function normalise(p: string): string {
  const out: string[] = [];
  for (const part of p.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop(); else out.push(part);
  }
  return `/${out.join("/")}`;
}

/** The format of a module file: "module" or "commonjs" (or "json", "wasm", "addon"), as Node decides it. */
export function formatOf(file: string): "module" | "commonjs" | "json" | "wasm" | "addon" | "unknown" {
  if (file.endsWith(".mjs")) return "module";
  if (file.endsWith(".cjs") || file.endsWith(".cts")) return "commonjs";
  if (file.endsWith(".mts")) return "module";
  if (file.endsWith(".json")) return "json";
  if (file.endsWith(".node")) return "addon";
  if (file.endsWith(".wasm")) return "wasm";
  const type = packageScope(parent(file))?.type;
  if (file.endsWith(".js") || file.endsWith(".ts") || !/\.[^/]+$/.test(file)) return type === "module" ? "module" : "commonjs";
  return "unknown";
}

// ---- package exports and imports ----

function invalidTarget(target: unknown, key: string, pkg: string, internal: boolean): Error {
  return nodeError("ERR_INVALID_PACKAGE_TARGET", internal ? `Invalid "imports" target ${JSON.stringify(target)} defined for '${key}' in the package config ${pkg}/package.json` : `Invalid "exports" target ${JSON.stringify(target)} defined for '${key}' in the package config ${pkg}/package.json`);
}

function resolveTarget(pkgDir: string, target: unknown, sub: string | null, key: string, conditions: string[], internal: boolean): string | null | undefined {
  if (typeof target === "string") {
    if (!target.startsWith("./")) {
      if (internal && !target.startsWith("../") && !target.startsWith("/")) return `bare:${sub === null ? target : target.replaceAll("*", sub)}`;
      throw invalidTarget(target, key, pkgDir, internal);
    }
    if (/(^|\/)(\.\.?|node_modules)(\/|$)/.test(target.slice(2))) throw invalidTarget(target, key, pkgDir, internal);
    const path = sub === null ? target : target.replaceAll("*", sub);
    if (sub !== null && /(^|\/)(\.\.?|node_modules)(\/|$)/.test(sub)) throw invalidTarget(target, key, pkgDir, internal);
    return join(pkgDir, path);
  }
  if (Array.isArray(target)) {
    if (target.length === 0) return null;
    let last: unknown;
    for (const t of target) {
      try {
        const r = resolveTarget(pkgDir, t, sub, key, conditions, internal);
        if (r === undefined) continue;
        return r;
      } catch (e) { last = e; if ((e as { code?: string }).code !== "ERR_INVALID_PACKAGE_TARGET") throw e; }
    }
    if (last) throw last;
    return null;
  }
  if (target !== null && typeof target === "object") {
    for (const [cond, value] of Object.entries(target)) {
      if (cond === "default" || conditions.includes(cond)) {
        const r = resolveTarget(pkgDir, value, sub, key, conditions, internal);
        if (r === undefined) continue;
        return r;
      }
    }
    return undefined;
  }
  if (target === null) return null;
  throw invalidTarget(target, key, pkgDir, internal);
}

/** Finds `key` ("." or "./sub", "#name") in an exports or imports map, exact or by a `*` pattern (the longest that matches). */
function matchMap(pkgDir: string, map: Record<string, unknown>, key: string, conditions: string[], internal: boolean): string | null | undefined {
  if (key in map && !key.includes("*")) return resolveTarget(pkgDir, map[key], null, key, conditions, internal);
  let best = "", bestSub = "";
  for (const k of Object.keys(map)) {
    const star = k.indexOf("*");
    if (star < 0 || k.indexOf("*", star + 1) >= 0) continue;
    const before = k.slice(0, star), after = k.slice(star + 1);
    if (key.startsWith(before) && key !== before && (after === "" || (key.endsWith(after) && key.length >= k.length))) {
      if (patternLonger(k, best)) { best = k; bestSub = key.slice(before.length, key.length - after.length); }
    }
  }
  if (best) return resolveTarget(pkgDir, map[best], bestSub, key, conditions, internal);
  return undefined;
}
function patternLonger(a: string, b: string): boolean {
  if (!b) return true;
  const ia = a.indexOf("*"), ib = b.indexOf("*");
  if (ia !== ib) return ia > ib;
  return a.length > b.length;
}

/** PACKAGE_EXPORTS_RESOLVE: the file `subpath` ("." or "./x") of the package in `pkgDir` stands for. */
export function exportsResolve(pkg: PackageJson, subpath: string, conditions: string[]): string {
  let exp = pkg.exports;
  const sugar = typeof exp === "string" || Array.isArray(exp) || (exp !== null && typeof exp === "object" && Object.keys(exp).every((k) => !k.startsWith(".")));
  if (sugar) exp = { ".": exp };
  const r = matchMap(pkg.dir, exp as Record<string, unknown>, subpath, conditions, false);
  if (r === null || r === undefined) {
    throw nodeError("ERR_PACKAGE_PATH_NOT_EXPORTED", subpath === "." ? `No "exports" main defined in ${pkg.path}` : `Package subpath '${subpath}' is not defined by "exports" in ${pkg.path}`);
  }
  return r;
}

/** PACKAGE_IMPORTS_RESOLVE: what `#name` stands for in the package around `fromDir`. */
export function importsResolve(name: string, fromDir: string, conditions: string[]): string {
  const pkg = packageScope(fromDir);
  if (pkg && pkg.imports && typeof pkg.imports === "object") {
    const r = matchMap(pkg.dir, pkg.imports as Record<string, unknown>, name, conditions, true);
    if (r !== null && r !== undefined) return r;
  }
  throw nodeError("ERR_PACKAGE_IMPORT_NOT_DEFINED", `Package import specifier "${name}" is not defined${pkg ? ` in package ${pkg.path}` : ""} imported from ${fromDir}`, TypeError);
}

/** A bare specifier's package name and the rest: "@a/b/c" is "@a/b" and "./c". */
export function splitPackage(spec: string): [string, string] | null {
  const parts = spec.split("/");
  const n = spec.startsWith("@") ? 2 : 1;
  if (parts.length < n || (n === 2 && (!parts[0] || parts[0] === "@" || !parts[1]))) return null;
  const name = parts.slice(0, n).join("/");
  if (name.startsWith(".") || name.includes("\\") || name.includes("%")) return null;
  const rest = parts.slice(n).join("/");
  return [name, rest ? `./${rest}` : "."];
}

/** Where `node_modules` are looked for from `dir`: each directory up to the root, then NODE_PATH's. */
export function nodeModulesPaths(dir: string): string[] {
  const out: string[] = [];
  for (let d = dir; ; d = parent(d)) {
    if (!d.endsWith("/node_modules")) out.push(d === "/" ? "/node_modules" : `${d}/node_modules`);
    if (d === "/") break;
  }
  return out;
}
