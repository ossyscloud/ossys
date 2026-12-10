// Starting a program from a module, by its path, and reading small files. Shared by the desktop's modules.
import { applicationDirectory, FsOpenFlags, type FsDescriptor, type FsErrno, type FsFileswitch, type KernelChild, type KernelPreopen, type KernelProcess, type SystemEnv } from "@ossys/abi";

/**
 * A file's contents, or null. With `max`, only a regular file of at most that many bytes (as it is
 * read, not as its name says: a link may lead to a device that never ends, or to a large file).
 */
export async function readFile(root: FsDescriptor, path: string, max?: number): Promise<Uint8Array | null> {
  const file = await root.openAtAsync(path.replace(/^\/+/, "") || ".", FsOpenFlags.read, 0);
  if (!file.ok) return null;
  if (max !== undefined) {
    const st = await file.value.statAsync();
    if (!st.ok || st.value.kind !== "regular" || st.value.size > BigInt(max)) { await file.value.dropAsync(); return null; }
  }
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const r = await file.value.readAsync(max === undefined ? 1 << 16 : Math.min(1 << 16, max + 1 - got));
    if (!r.ok) { await file.value.dropAsync(); return null; }
    if (r.value.length === 0) break;
    chunks.push(r.value);
    got += r.value.length;
    if (max !== undefined && got > max) { await file.value.dropAsync(); return null; }
  }
  await file.value.dropAsync();
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

export interface Launcher { fs: FsFileswitch; procs: KernelProcess; vars?: SystemEnv }

/** The largest !Run that is read to see whether it is of the plain form. */
const RUN_SCRIPT_MOST = 4096;

async function withRoot<T>(fs: FsFileswitch, f: (root: FsDescriptor) => Promise<T>): Promise<T | null> {
  const root = await fs.rootAsync();
  if (!root.ok) return null;
  try { return await f(root.value); } finally { await root.value.dropAsync().catch(() => {}); }
}

/** The first `most` bytes of a file (fewer if it is shorter), or null. */
async function readHead(root: FsDescriptor, path: string, most: number): Promise<Uint8Array | null> {
  const file = await root.openAtAsync(path.replace(/^\/+/, "") || ".", FsOpenFlags.read, 0);
  if (!file.ok) return null;
  const chunks: Uint8Array[] = [];
  let got = 0;
  while (got < most) {
    const r = await file.value.readAsync(most - got);
    if (!r.ok || r.value.length === 0) break;
    chunks.push(r.value);
    got += r.value.length;
  }
  await file.value.dropAsync().catch(() => {});
  const out = new Uint8Array(got);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

/** The application directory whose !Run a path is (an application's directory is named "!Something"), or null. */
export function applicationOf(path: string): string | null {
  const dir = path.slice(0, Math.max(0, path.lastIndexOf("/")));
  const leaf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
  return path.startsWith("/") && leaf(path) === "!Run" && leaf(dir).length > 1 && leaf(dir).startsWith("!") ? dir : null;
}

/**
 * The programs an application's !Run may run, where the application's own program
 * is its !RunImage beside it: compiled, or !RunImage.py or !RunImage.js run by an interpreter (a
 * process is known by its script then). Lookup grants made for the !Run are made for these too.
 */
export function runImagesOf(path: string): string[] {
  const app = applicationOf(path);
  return app === null ? [] : ["", ".py", ".js"].map((ext) => `${app}/!RunImage${ext}`);
}

/** A !Run of the plain form, read without a shell: the twin of plain_run in packages/apps/!Filer/plain.c (see plain.h). */
export interface PlainRun { argv: string[]; rest: boolean; set: [string, string][] }

interface Word { text: string; unquotedVar: boolean; all: boolean; name: number }

/** The words of one line of a !Run (as plain.c's words_of, exact), or null for something only a shell can make sense of. */
function wordsOf(line: string, app: string, dir: string): Word[] | null {
  const words: Word[] = [];
  let at = 0;
  const isName = (c: string) => /^[A-Za-z0-9_]$/.test(c);
  for (;;) {
    while (line[at] === " " || line[at] === "\t") at++;
    if (at >= line.length || line[at] === "#") break;
    const w: Word = { text: "", unquotedVar: false, all: false, name: 0 };
    const start = at;
    let quoted = false, nameSoFar = true;
    if (line.startsWith('"$@"', at) && (at + 4 >= line.length || line[at + 4] === " " || line[at + 4] === "\t")) {
      w.all = true;
      at += 4;
    } else {
      while (at < line.length && (quoted || (line[at] !== " " && line[at] !== "\t"))) {
        const c = line[at]!;
        if (c === '"') { quoted = !quoted; at++; nameSoFar = false; continue; }
        if (c === "$") {
          let value: string | null = null, len = 0;
          if (line.startsWith("$APP", at) && !isName(line[at + 4] ?? "")) { value = app; len = 4; }
          else if (line.startsWith("${0%/*}", at)) { value = dir; len = 7; }
          if (value === null) return null;
          w.text += value;
          if (!quoted) w.unquotedVar = true;
          at += len;
          nameSoFar = false;
          continue;
        }
        if (c === "\\" || c === "`" || c.charCodeAt(0) < 0x20 || (!quoted && "';|&<>(){}*?[]~".includes(c))) return null;
        if (nameSoFar && !quoted && c === "=" && at > start && !/[0-9]/.test(line[start]!) && !w.name) w.name = at - start;
        else if (!isName(c)) nameSoFar = false;
        if (w.name) nameSoFar = false;
        w.text += c;
        at++;
      }
      if (quoted) return null;
    }
    words.push(w);
  }
  return words;
}

/** A !Run's command if the script is of the plain form (`path` is its own path, its $0; `app` the value of APP), else null. */
export function plainRun(script: string, path: string, app: string): PlainRun | null {
  const first = "#!/bin/sh";
  if (!script.startsWith(first) || script.includes("\r")) return null;
  const lines = script.split("\n");
  if (lines[0]!.slice(first.length).replace(/[ \t]/g, "") !== "") return null;
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : path;
  let command: Word[] | null = null;
  for (const line of lines.slice(1)) {
    const words = wordsOf(line, app, dir);
    if (!words) return null;
    if (words.length === 0) continue;
    if (command) return null;
    command = words;
  }
  if (!command) return null;
  const splits = !app || /[ \t\n*?[]/.test(app) || !dir || /[ \t\n*?[]/.test(dir);
  let i = 0;
  while (i < command.length && command[i]!.name && !command[i]!.all) i++;
  const set = command.slice(0, i).map((w): [string, string] => [w.text.slice(0, w.name), w.text.slice(w.name + 1)]);
  if (i < command.length && !command[i]!.all && command[i]!.text === "exec") i++;
  const program = command[i];
  if (!program || program.all || !program.text.startsWith("/")) return null;
  const rest = command.slice(i);
  if (rest.some((w, k) => (w.all && k !== rest.length - 1) || (w.unquotedVar && splits))) return null;
  const all = rest.at(-1)!.all;
  return { argv: (all ? rest.slice(0, -1) : rest).map((w) => w.text), rest: all, set };
}

/**
 * Why a path could not be started as a program, as far as looking at it tells: it is not there
 * (null); it is there and cannot be read (`unreadable`: a file of the image that was never fetched,
 * with the image out of reach); or it is a script (`needs`: the interpreter its "#!" line names).
 */
export async function whyNot(fs: FsFileswitch, path: string): Promise<{ unreadable?: FsErrno; needs?: string } | null> {
  const root = await fs.rootAsync();
  if (!root.ok) return null;
  const file = await root.value.openAtAsync(path.replace(/^\/+/, "") || ".", FsOpenFlags.read, 0);
  const head = file.ok ? await file.value.readAsync(256) : file;
  if (file.ok) await file.value.dropAsync().catch(() => {});
  await root.value.dropAsync().catch(() => {});
  if (!file.ok) return null;
  if (!head.ok) return { unreadable: head.error };
  if (head.value[0] !== 0x23 || head.value[1] !== 0x21) return {};
  const end = head.value.indexOf(10);
  return { needs: new TextDecoder().decode(head.value.subarray(2, end < 0 ? head.value.length : end)).trim().split(/\s+/)[0] ?? "" };
}

/**
 * Starts `argv[0]` (a path, or a name in /bin) in directory `cwd`, with the system variables as
 * its environment. The kernel reads the program itself and follows a "#!" line (`process.start`):
 * nothing of it passes through here. `stdio` moves to the new process, and so do
 * the descriptors of `more` (preopens beside the root: a service's listening sockets). Returns
 * the child, or a sentence saying why it could not be started. `extra` are variables it has beside
 * those (a service's OSSYS_STARTED_AS), which reach the program a plain !Run names as well.
 */
export async function launch(sys: Launcher, argv: string[], cwd: string, stdio: FsDescriptor[], more: KernelPreopen[] = [], extra: [string, string][] = []): Promise<KernelChild | string> {
  const name = argv[0] ?? "";
  let path = name.includes("/") ? name : `/bin/${name}`;
  // An application's !Run that is a script has APP set; one of the plain form is not run by sh at all.
  let env: [string, string][] | undefined;
  // (APP is the application's real directory, as the kernel gives it: a !Run reached through a link is its target's.)
  const read = applicationOf(path) !== null ? await withRoot(sys.fs, async (root) => {
    const real = await root.realPathAtAsync(path.replace(/^\/+/, "") || ".").catch(() => null);
    const app = real?.ok && applicationOf(real.value) !== null ? applicationDirectory(real.value) : null;
    return { app, script: app === null ? null : await readHead(root, path, RUN_SCRIPT_MOST + 1) };
  }) : null;
  const app = read?.app ?? null, script = read?.script ?? null;
  if (app !== null && script && script[0] === 0x23 && script[1] === 0x21) {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(script);
    const plain = text.includes("\0") || script.length > RUN_SCRIPT_MOST ? null : plainRun(text, path, app);
    const set: [string, string][] = [["APP", app], ...(plain?.set ?? [])];
    const own = (await sys.vars?.allAsync().catch(() => null)) ?? [];
    env = [...own.filter(([n]) => !set.some(([m]) => m === n)), ...set];
    if (plain) {
      argv = [...plain.argv, ...(plain.rest ? argv.slice(1) : [])];
      path = plain.argv[0]!;
    }
  }
  if (extra.length) {
    const own = env ?? (await sys.vars?.allAsync().catch(() => null)) ?? [];
    env = [...own.filter(([n]) => !extra.some(([m]) => m === n)), ...extra];
  }
  const child = await sys.procs.startAsync(path, argv, env, cwd, stdio, more, 0);
  if (child.ok) return child.value;
  const why = await whyNot(sys.fs, path);
  if (why?.unreadable) return `could not read '${name}' (${why.unreadable})`;
  if (child.error !== "not-found") return `could not start '${name}' (${child.error})`;
  return why?.needs === undefined ? `'${name}' not found` : `'${name}' needs '${why.needs}', which was not found`;
}
