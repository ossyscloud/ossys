// node:path: the POSIX rules (path.posix, and path itself), with a small path.win32 for code that only splits
// and joins Windows paths. `cwd` gives the working directory, for resolve and relative.
import { argType } from "../errors.ts";

function str(name: string, v: unknown): string {
  if (typeof v !== "string") throw argType(name, "of type string", v);
  return v;
}

/** "." and ".." taken out of `path` (relative ones kept where they lead above the start, unless `absolute`). */
function normalizeParts(path: string, absolute: boolean, sep: string): string {
  const out: string[] = [];
  for (const part of path.split(sep)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!absolute) out.push("..");
    } else out.push(part);
  }
  return out.join(sep);
}

export interface ParsedPath { root: string; dir: string; base: string; ext: string; name: string }

export function makePath(cwd: () => string) {
  const posix = {
    sep: "/",
    delimiter: ":",
    resolve(...paths: string[]): string {
      let resolved = "", absolute = false;
      for (let i = paths.length - 1; i >= -1 && !absolute; i--) {
        const p = i >= 0 ? str(`paths[${i}]`, paths[i]) : cwd();
        if (p === "") continue;
        resolved = `${p}/${resolved}`;
        absolute = p.startsWith("/");
      }
      const n = normalizeParts(resolved, absolute, "/");
      return absolute ? `/${n}` : n || ".";
    },
    normalize(p: string): string {
      str("path", p);
      if (p === "") return ".";
      const absolute = p.startsWith("/"), trailing = p.endsWith("/");
      let n = normalizeParts(p, absolute, "/");
      if (n === "" && !absolute) n = ".";
      if (n !== "" && trailing) n += "/";
      return absolute ? `/${n}` : n;
    },
    isAbsolute: (p: string) => str("path", p).startsWith("/"),
    join(...paths: string[]): string {
      const joined = paths.map((p, i) => str(`paths[${i}]`, p)).filter((p) => p !== "").join("/");
      return joined === "" ? "." : posix.normalize(joined);
    },
    relative(from: string, to: string): string {
      str("from", from); str("to", to);
      if (from === to) return "";
      const a = posix.resolve(from), b = posix.resolve(to);
      if (a === b) return "";
      const fa = a === "/" ? [] : a.slice(1).split("/"), fb = b === "/" ? [] : b.slice(1).split("/");
      let i = 0;
      while (i < fa.length && i < fb.length && fa[i] === fb[i]) i++;
      return [...Array<string>(fa.length - i).fill(".."), ...fb.slice(i)].join("/");
    },
    toNamespacedPath: (p: string) => p,
    dirname(p: string): string {
      str("path", p);
      if (p === "") return ".";
      let end = p.length;
      while (end > 1 && p[end - 1] === "/") end--;
      const at = p.lastIndexOf("/", end - 1);
      if (at === -1) return ".";
      if (at === 0) return "/";
      let e = at;
      while (e > 1 && p[e - 1] === "/") e--;
      return p.slice(0, e);
    },
    basename(p: string, suffix?: string): string {
      str("path", p);
      if (suffix !== undefined) str("suffix", suffix);
      let end = p.length;
      while (end > 0 && p[end - 1] === "/") end--;
      if (end === 0) return "";
      const base = p.slice(p.lastIndexOf("/", end - 1) + 1, end);
      return suffix !== undefined && base !== suffix && base.endsWith(suffix) ? base.slice(0, base.length - suffix.length) : base;
    },
    extname(p: string): string {
      const base = posix.basename(p);
      const dot = base.lastIndexOf(".");
      return dot <= 0 || (dot === 1 && base === "..") ? "" : base.slice(dot);
    },
    parse(p: string): ParsedPath {
      str("path", p);
      const root = p.startsWith("/") ? "/" : "";
      if (p === "" || p === root) return { root, dir: root, base: "", ext: "", name: "" };
      const base = posix.basename(p);
      const ext = posix.extname(p);
      let dir = posix.dirname(p);
      if (dir === "." && !p.startsWith("./") && !p.includes("/")) dir = "";
      return { root, dir, base, ext, name: ext ? base.slice(0, base.length - ext.length) : base };
    },
    format(o: Partial<ParsedPath>): string {
      if (o === null || typeof o !== "object") throw argType("pathObject", "of type object", o);
      const dir = o.dir || o.root;
      const base = o.base || `${o.name ?? ""}${o.ext ? (o.ext.startsWith(".") ? o.ext : `.${o.ext}`) : ""}`;
      return !dir ? base : dir === o.root ? `${dir}${base}` : `${dir}/${base}`;
    },
    matchesGlob(p: string, pattern: string): boolean {
      const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\/?/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replaceAll("\u0000", ".*")}$`);
      return re.test(p);
    },
    posix: undefined as unknown,
    win32: undefined as unknown,
  };
  const win32 = makeWin32();
  posix.posix = posix;
  posix.win32 = win32;
  win32.posix = posix;
  win32.win32 = win32;
  return posix;
}

/** Enough of path.win32 to split and join Windows paths: drive letters and both separators. */
function makeWin32() {
  const split = (p: string) => { const m = /^([a-zA-Z]:)?([\\/])?/.exec(p)!; return { device: m[1] ?? "", rooted: !!m[2], rest: p.slice(m[0].length) }; };
  const norm = (p: string) => {
    const { device, rooted, rest } = split(p);
    const n = normalizeParts(rest.replaceAll("/", "\\"), rooted, "\\");
    return `${device}${rooted ? "\\" : ""}${n || (rooted ? "" : ".")}`;
  };
  const win32 = {
    sep: "\\",
    delimiter: ";",
    normalize: (p: string) => norm(str("path", p)),
    isAbsolute: (p: string) => /^([a-zA-Z]:)?[\\/]/.test(str("path", p)),
    join: (...paths: string[]) => norm(paths.filter(Boolean).join("\\")),
    resolve(...paths: string[]): string {
      let out = "";
      for (let i = paths.length - 1; i >= 0; i--) { out = out ? `${paths[i]}\\${out}` : paths[i]!; if (win32.isAbsolute(paths[i]!)) break; }
      return norm(out || ".");
    },
    relative(from: string, to: string): string {
      const a = norm(from).toLowerCase().split("\\"), b = norm(to).split("\\");
      let i = 0;
      while (i < a.length && i < b.length && a[i] === b[i]!.toLowerCase()) i++;
      return [...Array<string>(a.length - i).fill(".."), ...b.slice(i)].join("\\");
    },
    dirname(p: string): string { const at = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")); return at < 0 ? "." : at === 0 ? p[0]! : p.slice(0, at); },
    basename(p: string, suffix?: string): string { const b = p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? ""; return suffix && b.endsWith(suffix) && b !== suffix ? b.slice(0, -suffix.length) : b; },
    extname(p: string): string { const b = win32.basename(p); const d = b.lastIndexOf("."); return d <= 0 ? "" : b.slice(d); },
    parse(p: string): ParsedPath { const { device, rooted } = split(p); const base = win32.basename(p), ext = win32.extname(p); return { root: `${device}${rooted ? "\\" : ""}`, dir: win32.dirname(p), base, ext, name: ext ? base.slice(0, -ext.length) : base }; },
    format(o: Partial<ParsedPath>): string { const dir = o.dir || o.root; const base = o.base || `${o.name ?? ""}${o.ext ?? ""}`; return dir ? (dir === o.root ? `${dir}${base}` : `${dir}\\${base}`) : base; },
    toNamespacedPath: (p: string) => p,
    posix: undefined as unknown,
    win32: undefined as unknown,
  };
  return win32;
}
