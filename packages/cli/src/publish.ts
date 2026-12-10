// `ossys publish <!App> [-o out.zip]`: an application as the registry will take it:
// a zip of the one `!App` directory, checked first. The zip keeps Unix modes and symbolic links in its own fields
// (Info-ZIP's way: made by Unix, the mode in the high half of the external attributes, a link's target as its
// contents); there is no other manifest. Nothing is sent anywhere: the registry does not exist yet.
import * as fs from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

// ---- !Info: TOML, the part of it an application's facts need ---------------------------------------------------

export type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };
type Table = { [key: string]: TomlValue };

/** Reads the TOML an `!Info` holds: tables, dotted and quoted keys, strings, integers, floats, booleans, arrays and inline tables. Throws, saying where, on anything else. */
export function parseToml(text: string): Table {
  const root: Table = {};
  let table = root;
  let at = 0;
  let line = 1;
  const fail = (why: string): never => { throw new Error(`line ${line}: ${why}`); };
  const peek = () => text[at] ?? "";
  const space = (newlines: boolean) => {
    for (;;) {
      const c = peek();
      if (c === " " || c === "\t" || c === "\r") at++;
      else if (c === "#") { while (at < text.length && text[at] !== "\n") at++; }
      else if (c === "\n" && newlines) { at++; line++; }
      else return;
    }
  };
  const string = (): string => {
    const quote = text[at]!;
    at++;
    let out = "";
    for (;;) {
      const c = text[at++];
      if (c === undefined || c === "\n") fail("a string is not closed");
      if (c === quote) return out;
      if (c === "\\" && quote === '"') {
        const e = text[at++];
        const simple: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
        if (e !== undefined && e in simple) out += simple[e];
        else if (e === "u" || e === "U") {
          const n = e === "u" ? 4 : 8;
          const hex = text.slice(at, at + n);
          if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== n) fail("a bad \\u escape");
          out += String.fromCodePoint(Number.parseInt(hex, 16));
          at += n;
        } else fail(`an unknown escape \\${e ?? ""}`);
      } else out += c;
    }
  };
  const key = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      space(false);
      const c = peek();
      if (c === '"' || c === "'") parts.push(string());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(text.slice(at));
        if (!m) fail("a key was expected");
        parts.push(m![0]);
        at += m![0].length;
      }
      space(false);
      if (peek() !== ".") return parts;
      at++;
    }
  };
  const place = (into: Table, path: string[], value: TomlValue) => {
    let t = into;
    for (const p of path.slice(0, -1)) {
      const next = t[p] ?? (t[p] = {});
      if (typeof next !== "object" || Array.isArray(next)) fail(`${p} is not a table`);
      t = next as Table;
    }
    const last = path[path.length - 1]!;
    if (last in t) fail(`${path.join(".")} is given twice`);
    t[last] = value;
  };
  const value = (): TomlValue => {
    space(false);
    const c = peek();
    if (c === '"' || c === "'") {
      if (text.startsWith(c.repeat(3), at)) fail("multi-line strings are not read here");
      return string();
    }
    if (c === "[") {
      at++;
      const list: TomlValue[] = [];
      for (;;) {
        space(true);
        if (peek() === "]") { at++; return list; }
        list.push(value());
        space(true);
        if (peek() === ",") at++;
        else if (peek() !== "]") fail("expected , or ] in an array");
      }
    }
    if (c === "{") {
      at++;
      const t: Table = {};
      space(false);
      if (peek() === "}") { at++; return t; }
      for (;;) {
        const k = key();
        if (peek() !== "=") fail("expected = in an inline table");
        at++;
        place(t, k, value());
        space(false);
        if (peek() === ",") { at++; continue; }
        if (peek() === "}") { at++; return t; }
        fail("expected , or } in an inline table");
      }
    }
    const m = /^[^\s,\]}#]+/.exec(text.slice(at));
    if (!m) fail("a value was expected");
    const word = m![0];
    at += word.length;
    if (word === "true") return true;
    if (word === "false") return false;
    if (/^[+-]?(\d[\d_]*)$/.test(word)) return Number(word.replaceAll("_", ""));
    if (/^[+-]?\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d+)?$/.test(word)) return Number(word.replaceAll("_", ""));
    return fail(`${word} is not a value read here (dates are not)`);
  };
  for (;;) {
    space(true);
    if (at >= text.length) return root;
    if (peek() === "[") {
      at++;
      if (peek() === "[") fail("arrays of tables are not read here");
      const path = key();
      if (peek() !== "]") fail("expected ] after a table's name");
      at++;
      table = root;
      for (const p of path) {
        const next = table[p] ?? (table[p] = {});
        if (typeof next !== "object" || Array.isArray(next)) fail(`${p} is not a table`);
        table = next as Table;
      }
    } else {
      const k = key();
      if (peek() !== "=") fail("expected =");
      at++;
      place(table, k, value());
    }
    space(false);
    if (at < text.length && peek() !== "\n") fail("more on the line than one key and value");
  }
}

// ---- The checks ------------------------------------------------------------------------------------------------

/** What `ossys publish` checks, in order (for `--help` and the report). */
export const CHECKS = [
  "the directory's name starts with ! and has more after it",
  "!Info is there, a file of 64 KiB at most, UTF-8, and TOML",
  "name is a string of 1 to 64 characters, with no / and no control characters",
  "version is a semantic version (1.2.0, 1.2.0-beta.1)",
  "author and description, if given, are strings; permissions an array of strings; filetypes a table of strings",
  "the entry point is there: `entry` if given, else !Run.py, !Run.js or !Run",
  "every symbolic link is relative and stays inside the application",
  "nothing but files, directories and links (no pipes, sockets or devices)",
];

export interface Problem { error: boolean; message: string }
export interface AppInfo { name: string; version: string; info: Table }

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const KNOWN = new Set(["name", "version", "author", "description", "permissions", "filetypes", "entry", "licence", "license", "homepage"]);
const RUN_FILES = ["!Run.py", "!Run.js", "!Run"];

/** Checks an application's `!Info` and its directory's name; the problems found, errors and warnings. */
export function checkInfo(dir: string): { info: AppInfo | null; problems: Problem[] } {
  const problems: Problem[] = [];
  const error = (message: string) => problems.push({ error: true, message });
  const warn = (message: string) => problems.push({ error: false, message });
  const leaf = basename(resolve(dir));
  if (!leaf.startsWith("!") || leaf.length < 2) error(`${leaf}: an application's directory is named !Name`);
  const infoPath = join(dir, "!Info");
  let st: fs.Stats;
  try { st = fs.lstatSync(infoPath); } catch { error("there is no !Info (TOML: name and version at least)"); return { info: null, problems }; }
  if (!st.isFile()) { error("!Info is not a plain file"); return { info: null, problems }; }
  if (st.size > 65536) { error("!Info is larger than 64 KiB"); return { info: null, problems }; }
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(infoPath)); } catch { error("!Info is not UTF-8"); return { info: null, problems }; }
  let info: Table;
  try { info = parseToml(text); } catch (e) { error(`!Info: ${(e as Error).message}`); return { info: null, problems }; }
  const { name, version } = info;
  if (typeof name !== "string") error("!Info has no name (a string)");
  else if (name.length < 1 || name.length > 64 || name.includes("/") || /\p{Cc}/u.test(name)) error(`!Info: the name ${JSON.stringify(name)} is not 1 to 64 characters without / or control characters`);
  else if (leaf.startsWith("!") && leaf.slice(1) !== name) warn(`the directory is ${leaf} but !Info names it ${name}`);
  if (typeof version !== "string") error("!Info has no version (a string, such as \"1.0.0\")");
  else if (!SEMVER.test(version)) error(`!Info: the version ${JSON.stringify(version)} is not a semantic version (1.2.0)`);
  for (const k of ["author", "description", "licence", "license", "homepage", "entry"]) if (k in info && typeof info[k] !== "string") error(`!Info: ${k} should be a string`);
  if ("permissions" in info && !(Array.isArray(info.permissions) && info.permissions.every((p) => typeof p === "string"))) error("!Info: permissions should be an array of strings");
  if ("filetypes" in info) {
    const t = info.filetypes;
    if (typeof t !== "object" || Array.isArray(t) || !Object.values(t).every((v) => typeof v === "string")) error("!Info: filetypes should be a table of strings");
  }
  for (const k of Object.keys(info)) if (!KNOWN.has(k)) warn(`!Info: ${k} is not a key OSSys knows (kept as it is)`);
  const entry = typeof info.entry === "string" ? [info.entry] : RUN_FILES;
  if (typeof info.entry === "string" && (info.entry.startsWith("/") || info.entry.split("/").includes(".."))) error("!Info: entry should be a path inside the application");
  else if (!entry.some((e) => { try { return fs.statSync(join(dir, e)).isFile(); } catch { return false; } })) error(`there is no entry point (${entry.join(", ")})`);
  return { info: typeof name === "string" && typeof version === "string" ? { name, version, info } : null, problems };
}

// ---- The zip -----------------------------------------------------------------------------------------------------

interface Entry { path: string; mode: number; data: Uint8Array; mtime: Date; dir: boolean }

/** Every entry under `dir`, as `<leaf>/...`, in a stable order; problems for what cannot go in. */
function collect(dir: string, problems: Problem[]): Entry[] {
  const root = resolve(dir);
  const leaf = basename(root);
  const out: Entry[] = [];
  const walk = (rel: string) => {
    const here = rel ? join(root, rel) : root;
    const st = fs.lstatSync(here);
    const path = rel ? `${leaf}/${rel}` : leaf;
    if (st.isDirectory()) {
      out.push({ path: `${path}/`, mode: 0o40000 | (st.mode & 0o7777), data: new Uint8Array(0), mtime: st.mtime, dir: true });
      for (const name of fs.readdirSync(here).sort()) {
        if (name === "__pycache__") continue;
        walk(rel ? `${rel}/${name}` : name);
      }
    } else if (st.isSymbolicLink()) {
      const target = fs.readlinkSync(here);
      const lands = posix.normalize(posix.join(posix.dirname(rel), target));
      if (target.startsWith("/") || lands === ".." || lands.startsWith("../")) problems.push({ error: true, message: `${rel}: a link that leads out of the application (${target})` });
      out.push({ path, mode: 0o120000 | 0o777, data: new TextEncoder().encode(target), mtime: st.mtime, dir: false });
    } else if (st.isFile()) {
      if (st.size >= 0xffffffff) problems.push({ error: true, message: `${rel}: 4 GiB or more` });
      else out.push({ path, mode: 0o100000 | (st.mode & 0o7777), data: fs.readFileSync(here), mtime: st.mtime, dir: false });
    } else problems.push({ error: true, message: `${rel}: neither a file, a directory nor a link` });
  };
  walk("");
  return out;
}

/** An MS-DOS date and time, as zip keeps them (2-second steps, 1980 to 2107). */
function dosTime(d: Date): [number, number] {
  const y = Math.min(Math.max(d.getFullYear(), 1980), 2107);
  return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()];
}

/** The zip of `entries`: each deflated where that makes it smaller, stored otherwise. */
export function zip(entries: readonly Entry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = new TextEncoder().encode(e.path);
    const packed = e.data.length > 0 ? deflateRawSync(e.data, { level: 9 }) : e.data;
    const deflated = packed.length < e.data.length;
    const body = deflated ? packed : e.data;
    const crc = crc32(e.data);
    const [time, date] = dosTime(e.mtime);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // names are UTF-8
    local.setUint16(8, deflated ? 8 : 0, true);
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, body.length, true);
    local.setUint32(22, e.data.length, true);
    local.setUint16(26, name.length, true);
    parts.push(new Uint8Array(local.buffer), name, body);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, (3 << 8) | 20, true); // made by Unix: the external attributes' high half is the mode
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(10, deflated ? 8 : 0, true);
    c.setUint16(12, time, true);
    c.setUint16(14, date, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, body.length, true);
    c.setUint32(24, e.data.length, true);
    c.setUint16(28, name.length, true);
    c.setUint32(38, ((e.mode << 16) | (e.dir ? 0x10 : 0)) >>> 0, true);
    c.setUint32(42, offset, true);
    central.push(new Uint8Array(c.buffer), name);
    offset += 30 + name.length + body.length;
    if (offset > 0xffffffff) throw new Error("the application is too large for a zip without ZIP64 (4 GiB)");
  }
  const size = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true);
  end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of all) { out.set(p, at); at += p.length; }
  return out;
}

export interface Published { info: AppInfo | null; problems: Problem[]; out: string | null; entries: number; bytes: number }

/** Checks the application and, if nothing is wrong, writes its zip (`out`, or `<Name>-<version>.zip` here). */
export function publish(dir: string, out?: string): Published {
  let st: fs.Stats | null = null;
  try { st = fs.statSync(dir); } catch { /* below */ }
  if (!st?.isDirectory()) return { info: null, problems: [{ error: true, message: `${dir} is not a directory` }], out: null, entries: 0, bytes: 0 };
  const { info, problems } = checkInfo(dir);
  const entries = collect(dir, problems);
  if (entries.length > 0xffff) problems.push({ error: true, message: "more than 65535 entries" });
  if (problems.some((p) => p.error) || !info) return { info, problems, out: null, entries: entries.length, bytes: 0 };
  const file = out ?? `${info.name}-${info.version}.zip`;
  const bytes = zip(entries);
  fs.writeFileSync(file, bytes);
  return { info, problems, out: file, entries: entries.length, bytes: bytes.length };
}
