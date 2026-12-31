// FileSwitch: the file tree. Filing system modules register a root directory with it under a
// name; mounts place those at paths. It resolves paths across mount points, follows symbolic
// links (the one place that does) and enforces read-only mounts, then
// gets out of the way: an opened file is the filing system's own object, so reads and writes do
// not pass through here. It also keeps the advisory locks of every filing system, by device and
// inode (locks.ts).
//
// Its argument is a list of boot mounts: "/=memfs /tmp=memfs,ro". They take effect as the
// filing systems register.
//
// A confined process reaches only the paths its personality's reach names: every walk checks where it
// is going (so no "..", link or descriptor from elsewhere leads out), and changes need a path it may change.
// Whatever its manifest says, /home/!Boot is read-only to it (its snapshots and Recovery not there at all), as are the
// names at the top of /home that begin with a dot and any application's !Boot (capOf), and
// the rules are matched as a filing system that takes no notice of case would match them; in /proc it sees only its
// own processes, and of /dev/pts only the terminals its own processes made or its session was given. What the user lent
// its tree (a folder opened with its program, or dropped on its window) it reaches too: ADR 0136. A symbolic link it makes
// is marked (guestlinks.ts), and leads a program that is not confined no further than its maker could go: ADR 0180.
import { CallError, err, FsOpenFlags, NO_GROUP, ok, parseGroups, userBits, type Caller, type FsDescriptor, type FsDescriptorImpl, type FsDirEntry, type FsErrno, type FsFileType, type FsFsStat, type FsLinkFound, type FsMountInfo, type FsStat, type IoTerminals, type KernelProcess, type Result } from "@ossys/abi";
import type { ModuleDefinition } from "@ossys/kernel";
import { createFifos } from "./fifos.ts";
import { madeWith, markOf, plainTarget } from "./guestlinks.ts";
import { createLocks } from "./locks.ts";
import { Watcher, type Resolve, type WatcherSaved } from "./watches.ts";
import type { ModulePart } from "./checkpoint-api.ts";
import { formatMtab, type MountRow } from "./mounttable.ts";
import { Trees, treesOf } from "./trees.ts";

interface Mount { path: string[]; filesystem: string; readOnly: boolean }
interface Located { mount: Mount; root: FsDescriptor; rel: string }

const WRITING = FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate | FsOpenFlags.append;
const show = (path: string[]) => `/${path.join("/")}`;
const startsWith = (path: string[], prefix: string[]) => prefix.every((p, i) => path[i] === p);
/** How many symbolic links one path may lead through (Linux's limit). */
const MAX_LINKS = 40;
/** A pseudo-terminal master's number (Linux's TIOCGPTN), which DevFS answers. */
const TIOCGPTN = 0x80045430;

/** Splits an absolute path into components, resolving "." and "..". Null if it is not absolute. */
export function splitAbsolute(path: string): string[] | null {
  if (!path.startsWith("/")) return null;
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out;
}

type Reach = "rw" | "ro" | "pass" | null;
const rank = (r: Reach) => (r === null ? 0 : r === "pass" ? 1 : r === "ro" ? 2 : 3);
const least = (a: Reach, b: Reach): Reach => (rank(a) <= rank(b) ? a : b);

/**
 * A name as a store that takes no notice of case finds it, as far as any of them goes: Unicode's compatibility form,
 * case folded both ways (CloudFS keys names in lower case; Dropbox, OneDrive, a host folder on macOS or Windows find
 * them in any case), without characters such stores ignore, and without trailing dots and spaces (Windows). Used
 * only to make a confined caller's rules stricter, so a store that does take notice of case loses nothing but a
 * name that differs from a guarded one only so.
 */
export function foldName(name: string): string {
  return name.normalize("NFKC").toUpperCase().toLowerCase().normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/[. ]+$/u, "");
}
/** A rule's path in components, as written and folded (made once a path). */
const ruleParts = new Map<string, { exact: string[]; folded: string[] }>();
const partsOf = (path: string) => {
  let p = ruleParts.get(path);
  if (!p) { const exact = splitAbsolute(path) ?? []; ruleParts.set(path, p = { exact, folded: exact.map(foldName) }); }
  return p;
};
/** The longest of `files`' paths that holds `abs` (as written, or both folded), or "pass", or null. */
function ruleOf(files: readonly (readonly [string, boolean])[], abs: readonly string[], folded: boolean): Reach {
  let best = -1, rw = false, pass = false;
  for (const [path, writable] of files) {
    const parts = partsOf(path), at = folded ? parts.folded : parts.exact;
    if (at.length <= abs.length && startsWith(abs as string[], at)) { if (at.length > best) { best = at.length; rw = writable; } }
    else if (at.length > abs.length && startsWith(at, abs as string[])) pass = true;
  }
  return best >= 0 ? (rw ? "rw" : "ro") : pass ? "pass" : null;
}
/**
 * What every confined caller is held to, whatever its manifest: /home/!Boot is read-only (the Filer runs its !Boot and
 * !Run and applies its Choices, unconfined, at every connection), and its suspended sessions (`snapshots`, the memory of
 * unconfined programs) and Edit's Recovery copies are not there at all, nor are Angus's conversations (ADR 0170). A personality keeps its own choices and
 * resources there writable if its manifest names their directory, spelt as it spells it, under one of OWN (RISC OS:
 * Choices/emulators/RISCOS, Resources/emulators/RISCOS), which only that personality reads. Compared folded.
 */
const BOOT = ["home", "!boot"];
/* And (ADR 0178) npm's cache, whose packages the user's npm and npx run, and /tmp/.ossys, where the system's own programs keep scratch too large for /run. */
const HIDDEN = [["home", "!boot", "snapshots"], ["home", "!boot", "recovery"], ["home", ".local", "share", "angus"], ["tmp", ".npm"], ["tmp", ".ossys"]];
/**
 * But for one thing beneath it (ADR 0185): `/tmp/.ossys/lent/<name>`, where the system puts what one confined tree alone is to have.
 * A loan of just that, or of something beneath it, opens it to the tree it was lent to: as written, never in another spelling, and never by
 * a loan of what is above it. On the way there the tree sees two directories with nothing in them but what it was lent. No other tree sees any of it.
 */
const LENT = ["tmp", ".ossys", "lent"];
function lentThere(loans: readonly (readonly [string, boolean])[] | undefined, abs: readonly string[]): Reach {
  let way = false;
  for (const [path] of loans ?? []) {
    const { exact } = partsOf(path);
    if (exact.length <= LENT.length || !under(exact, LENT)) continue;
    if (under(abs, exact)) return "rw"; // (or less: the loan itself says)
    way ||= abs.length >= 2 && under(exact, abs);
  }
  return way ? "pass" : null;
}
const OWN = [["home", "!boot", "choices", "emulators"], ["home", "!boot", "resources", "emulators"]];
const under = (path: readonly string[], prefix: readonly string[]) => prefix.length <= path.length && prefix.every((p, i) => path[i] === p);
/**
 * And, read-only as /home/!Boot is (ADR 0169), what OSSys's own unconfined programs read and act on without being asked:
 * - every name at the top of /home that begins with a dot, whatever it is (`.bashrc`, `.config`, `.ssh`, `.local/bin`,
 *   the start-up files of tmux, sqlite3, gnuplot, mpv, IPython, lldb, less and the next one), but for a path beneath one
 *   that a personality's manifest names read-write as its own, spelt as it spells it (DOS: /home/.config/dosbox), whose
 *   directories on the way it may make (`leadsToOwn`). (Linux programs have a home of their own, ~/linux/home: Blink.)
 * - an application's `!Boot`, a file or a directory, wherever it is: the Filer acts on one's plain `filer` lines when its
 *   directory is shown. Everywhere rather than under /home alone, since a link in /home leads the Filer to one in /tmp.
 * - at the top of /home and of /tmp, what is looked for there from any project beneath that has none of its own (ADR 0181):
 *   `node_modules` (Node, from every program and every package npx fetched), `package.json` (npm) and tools' settings that
 *   are programs (`eslint.config.js`, `<tool>.config.mjs`). In a project they are the project's, as its sources are.
 * As every rule here it is asked of where a path really leads, and of both ends of a rename or a link, so neither can
 * be put in place under another name first.
 */
const ABOVE_PROJECTS = /^(node_modules|package\.json|.+\.config\.[cm]?[jt]s)$/;
const aboveProjects = (folded: readonly string[]) => folded.length > 1 && (folded[0] === "home" || folded[0] === "tmp") && ABOVE_PROJECTS.test(folded[1]!);
const dotted = (abs: readonly string[], folded: readonly string[]) => folded[0] === "home" && abs.length > 1 && (abs[1]!.startsWith(".") || folded[1]!.startsWith("."));
function capOf(files: readonly (readonly [string, boolean])[], abs: readonly string[], folded: readonly string[], loans?: readonly (readonly [string, boolean])[]): Reach {
  if (HIDDEN.some((h) => under(folded, h))) {
    const lent = lentThere(loans, abs);
    if (lent !== "rw") return lent;
  }
  if (aboveProjects(folded)) return "ro";
  const dot = dotted(abs, folded);
  if (!dot && !folded.includes("!boot")) return "rw";
  const boot = under(folded, BOOT);
  if (boot || (dot && !folded.includes("!boot"))) {
    for (const [path, writable] of files) {
      const parts = partsOf(path);
      if (writable && under(abs, parts.exact) && (boot ? OWN.some((o) => parts.folded.length > o.length && under(parts.folded, o)) : parts.exact.length > 1)) return "rw";
    }
  }
  return "ro";
}
/** Whether a directory's listing may hold names a confined caller may not see though it sees the directory (/home/!Boot). */
const guardsBelow = (folded: readonly string[]) => HIDDEN.some((h) => h.length > folded.length && under(h, folded));

/**
 * What a confined caller may do with what a path names: "rw" or "ro" inside one of its paths (the
 * longest that holds it); "pass" for a directory on the way to one (seen, never changed); null for anything else, which
 * is not there for it; the least of that as written, that with both folded (foldName), and what every confined caller
 * is held to (capOf). Anyone else: "rw". (The kernel's worker passes the caller itself, so FileSwitch must stay there.)
 */
/** Whether `abs` is a directory above one a confined caller's manifest names read-write, exactly as spelt (RISC OS's
 * Choices in /home/!Boot: the directories on the way are made at its first write). */
export function leadsToOwn(caller: Caller | undefined, abs: string[]): boolean {
  return !!caller?.confined?.files.some(([rule, rw]) => {
    const r = rule.split("/").filter(Boolean);
    return rw && r.length > abs.length && abs.every((c, i) => c === r[i]);
  });
}

export function reachOf(caller: Caller | undefined, abs: readonly string[]): Reach {
  const files = caller?.confined?.files;
  if (!files) return "rw";
  // (A confined tree's loans, ADR 0136: looked for only once anything has been lent.)
  const loans = lentAny ? LOANS.get(caller!.confined!) : undefined;
  const exact = loans ? most(ruleOf(files, abs, false), ruleOf(loans, abs, false)) : ruleOf(files, abs, false);
  if (exact === null) return null;
  const folded = abs.map(foldName);
  return least(least(exact, loans ? most(ruleOf(files, folded, true), ruleOf(loans, folded, true)) : ruleOf(files, folded, true)), capOf(files, abs, folded, loans));
}

/**
 * Loans (ADR 0136): a path outside a confined tree's reach that the user lent it, by opening a file or folder with its
 * program (the Personalities module's `lend`, claimed as the program starts) or dropping it on one of its windows (the
 * Wimp). Kept by confinement, which the kernel makes for each entry into a personality and every process of the entry
 * shares, so a loan is the tree's and goes with the last of it. A loan is a path as named, matched as the manifest's
 * paths are: a link in it, or beneath it, is followed only where it leads within the tree's reach, and what every
 * confined caller is held to (capOf) still holds. Nothing is lent that the reach already holds.
 */
const LOANS = new WeakMap<object, [string, boolean][]>();
/** Whose each loan was, by the process it was made to (for Tasks); and whether anything has been lent at all. */
const LENT_TO = new Map<number, WeakRef<object>>();
let lentAny = false;
const most = (a: Reach, b: Reach): Reach => (rank(a) >= rank(b) ? a : b);

/** Lends `path` to the confined tree of `confined`, made to the process `pid`; false if there is nothing to lend (the root, or what it reaches already). */
export function lend(confined: NonNullable<Caller["confined"]>, path: readonly string[], writable: boolean, pid: number): boolean {
  const now = path.length > 0 ? reachOf({ confined } as Caller, path) : "rw";
  if (now !== null && now !== "pass") return false;
  const loans = LOANS.get(confined) ?? [];
  loans.push([show(path as string[]), writable]);
  LOANS.set(confined, loans);
  lentAny = true;
  for (const [n, whose] of LENT_TO) if (!whose.deref()) LENT_TO.delete(n);
  LENT_TO.set(pid, new WeakRef(confined));
  return true;
}

/** What has been lent to the tree of the process `pid`, if a loan was made to it. */
export function loansOf(pid: number): [string, boolean][] {
  const whose = LENT_TO.get(pid)?.deref();
  return whose ? [...(LOANS.get(whose) ?? [])] : [];
}

/** The confined tree the process `pid` was lent something in, while any of it runs. */
export const treeOf = (pid: number): object | undefined => LENT_TO.get(pid)?.deref();
/** Takes back all that a tree was lent. */
export function unlend(tree: object): void { LOANS.delete(tree); }

/** The links with a mark that a path was followed through (guestlinks.ts): what the maker of each could write. */
type Marks = readonly (readonly [string, boolean][])[];
/** For a confined caller's own link: what it may write now, its loans among them. */
const markFor = (confined: NonNullable<Caller["confined"]>): string => markOf([...confined.files, ...(LOANS.get(confined) ?? [])]);

/** A file opened for reading where a confined caller may not change things, on a filing system that may: it refuses every change, fchmod's too. */
const READ_ONLY = new Set(["write", "setSize", "punchHole", "setModeAt", "setTimeAt", "setTimesAt", "setLinkTimeAt", "createDirAt", "unlinkAt", "removeDirAt", "renameAt", "linkAt", "copyAt", "symlinkAt", "makeNodeAt"]);
function readOnlyFile(file: FsDescriptor): object {
  return new Proxy({}, { get: (_, k) => (typeof k !== "string" ? undefined : READ_ONLY.has(k) ? () => err("rofs")
    : k === "drop" ? () => file.dropAsync() : (...a: unknown[]) => (file as unknown as Record<string, (...b: unknown[]) => unknown>)[`${k}Async`]?.(...a.slice(0, -1))) });
}

/** Components with every ".." taken off against what comes before it, as written. */
const collapse = (parts: string[]): string[] => {
  const out: string[] = [];
  for (const p of parts) if (p === "..") out.pop(); else out.push(p);
  return out;
};

/**
 * `base`, a physical path (no links in it), followed by the names of `path`. A ".." before any
 * name of `path` is taken off against `base`; one after a name is kept, to be walked, since that
 * name may be a link (POSIX: "link/.." is the parent of what the link points to). With `climb`
 * false, a path that would go above `base` as written is null (a literal path may not climb out
 * of the directory it is given to); with it true, ".." at the root is the root.
 */
export function joinPath(base: string[], path: string, climb: boolean): string[] | null {
  const out = [...base];
  let depth = base.length;
  let named = false;
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!climb && depth <= base.length) return null;
      if (named) out.push(".."); // (walked: at the root it stays there)
      else if (depth === 0) continue;
      else out.pop();
      depth = Math.max(0, depth - 1);
      continue;
    }
    named = true;
    depth += 1;
    out.push(part);
  }
  return out;
}

/**
 * A path made ready for a filing system: where it falls, and the path within that filing system
 * (`rel`, with any ".." kept; `names` its components). `abs` is the path with ".." taken off as
 * written, which is where it really leads when the filing system's walk meets no link on the way.
 */
interface Plan { abs: string[]; at: Located | null; rel: string; names: string[] }

class FileSwitch {
  readonly roots = new Map<string, FsDescriptor>();
  /** Who registered each filing system: a module's title. */
  readonly providers = new Map<string, string>();
  /** The stand-ins in `roots` for filing systems not loaded until something looks in them (`onDemand`). */
  readonly waiting = new Set<FsDescriptor>();
  readonly mounts: Mount[] = [];
  /** The named pipes open now (fifos.ts). */
  fifos: ReturnType<typeof createFifos> | null = null;
  /** Who is using OSSys, when told: /etc/passwd and /etc/group name them. */
  user: { name: string; uid: number; gid: number } | null = null;
  /** The groups the gate's admin put them in: /etc/group lists them, and a group's directory of the image is theirs to read. */
  groups: { name: string; gid: number }[] = [];
  /** Those groups' gids, for userBits. */
  get gids(): number[] { return this.groups.map((g) => g.gid); }

  /** The mounts its argument named, as /etc/fstab lists them: what is mounted at the start. */
  readonly bootMounts: Mount[] = [];
  /** The time zone /etc/localtime and /etc/timezone name: the one Configure chose (the Wimp says), else the browser's. */
  zone: string | null = null;
  /** A zone's name as the tz database has it (Europe/London), or UTC: what Intl says where nobody has said otherwise. */
  get zoneName(): string {
    const name = this.zone ?? (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return "UTC"; } })();
    return name && ZONE_NAME.test(name) && !name.split("/").includes("..") ? name : "UTC";
  }

  /** Confined processes by their trees (trees.ts), which the terminals ask of too. */
  trees = new Trees();
  /** The pseudo-terminals confined processes made, by number: whose, and when DevFS made it (a number used again is another's). */
  readonly ptys = new Map<number, { confined: object; born: bigint }>();
  /** The kernel's process interface and the terminals', looked up when first wanted. */
  processes: () => Promise<KernelProcess | null> = async () => null;
  terminals: () => Promise<IoTerminals | null> = async () => null;

  /** The live processes of a confined caller's tree, and the caller's session. */
  async tree(caller: Caller): Promise<{ pids: Set<number>; session: number }> {
    const { pids, me } = this.trees.of(caller, await this.trees.list());
    return { pids, session: me?.session ?? 0 };
  }

  /** Whether a pseudo-terminal is a confined caller's: one its tree made (opening /dev/ptmx), or its session's controlling terminal. */
  async ownsPty(n: number, caller: Caller, tree?: { session: number }): Promise<boolean> {
    const mine = this.ptys.get(n);
    if (mine && mine.confined === caller.confined) {
      const st = await this.roots.get("devfs")?.statAtAsync(`pts/${n}`).catch(() => null);
      if (st?.ok && st.value.mtimeNs === mine.born) return true;
    }
    const session = (tree ?? await this.tree(caller)).session;
    const terminals = await (await this.terminals())?.listAsync().catch(() => []) ?? [];
    return session > 0 && terminals.some((t) => t.path === `/dev/pts/${n}` && t.session === session);
  }

  /** A pseudo-terminal a confined caller has just made, by opening /dev/ptmx: its number, and DevFS's time for it. */
  async notePty(master: FsDescriptor, caller: Caller): Promise<void> {
    const n = await master.controlAsync(TIOCGPTN, 0).catch(() => null);
    if (!n?.ok) return;
    const st = await this.roots.get("devfs")?.statAtAsync(`pts/${n.value}`).catch(() => null);
    if (st?.ok) this.ptys.set(n.value, { confined: caller.confined!, born: st.value.mtimeNs });
  }

  /**
   * Whether a confined caller sees what a path names, besides its reach: in /proc only its tree's processes, and not the
   * kernel's log (`kmsg`), which names everyone's programs (ADR 0169); in /dev/pts only its terminals.
   */
  async visible(abs: string[], caller: Caller): Promise<boolean> {
    const at = this.locate(abs);
    if (!at) return true;
    const base = at.mount.path.length, name = abs[base];
    if (at.mount.filesystem === "procfs" && name === "kmsg") return false;
    if (at.mount.filesystem === "procfs" && name !== undefined && /^[0-9]+$/.test(name)) return (await this.tree(caller)).pids.has(Number(name));
    if (at.mount.filesystem === "devfs" && name === "pts" && abs.length > base + 1) return /^[0-9]+$/.test(abs[base + 1]!) && this.ownsPty(Number(abs[base + 1]), caller);
    return true;
  }

  /** A directory's entries as a confined caller sees them. */
  async listed(path: string[], entries: FsDirEntry[], caller: Caller, reach: Reach): Promise<FsDirEntry[]> {
    if (reach === "pass" || guardsBelow(path.map(foldName))) entries = entries.filter((e) => reachOf(caller, [...path, e.name]));
    const at = this.locate(path);
    if (at?.mount.filesystem === "procfs" && path.length === at.mount.path.length) {
      const { pids } = await this.tree(caller);
      return entries.filter((e) => (/^[0-9]+$/.test(e.name) ? pids.has(Number(e.name)) : e.name !== "kmsg"));
    }
    if (at?.mount.filesystem === "devfs" && path.length === at.mount.path.length + 1 && path[path.length - 1] === "pts") {
      const tree = await this.tree(caller), out: FsDirEntry[] = [];
      for (const e of entries) if (await this.ownsPty(Number(e.name), caller, tree)) out.push(e);
      return out;
    }
    return entries;
  }

  /** Whether a filing system keeps marks in links (guestlinks.ts): MemFS. (The others keep no links, but the `ossys` command's directories of the computer, whose links are the computer's too.) */
  keepsMarks(at: Located): boolean { return this.providers.get(at.mount.filesystem) === "MemFS"; }
  /** Told of a link not followed (the kernel's log), once for a place asked for again and again. */
  log: (text: string) => void = () => {};
  #said = "";
  /**
   * What an unconfined program may do with `abs`, reached through links that confined programs made: write only what each
   * link's maker could, so that such a link cannot have the user's programs write what the maker could not. The rest of /home
   * and /tmp may still be opened to read so, but what no confined program is shown (HIDDEN), and other places outside the maker's
   * reach, may not, lest they be copied to where the maker reads. Where nothing can be written anyway (a filing system
   * mounted read-only) and in /dev and /proc, links are as any.
   */
  through(marks: Marks, abs: string[]): Reach {
    const mount = this.locate(abs)?.mount;
    if (mount && (mount.readOnly || mount.filesystem === "devfs" || mount.filesystem === "procfs")) return "rw";
    const r = marks.reduce<Reach>((now, files) => least(now, reachOf({ confined: { files } } as unknown as Caller, abs)), "rw");
    return r === null && (abs[0] === "home" || abs[0] === "tmp") && capOf([], abs, abs.map(foldName)) ? "ro" : r;
  }
  /** `through`'s refusal, said in the log: EACCES, as Linux's protected_symlinks has it. */
  notThrough(abs: string[]): { ok: false; error: FsErrno } {
    const place = show(abs);
    if (place !== this.#said) this.log(`${this.#said = place}: not reached through a link that a confined program made`);
    return err("access");
  }

  /** The files of /etc made up here (see MADE). */
  get made(): Map<string, bigint> { return this.user ? MADE : MADE_ALWAYS; }
  /** Whether a path is one of them. */
  isMade(path: string[]): boolean { return path.length === 2 && path[0] === "etc" && this.made.has(path[1]!); }

  /** The mount a path falls under (the longest matching prefix) and the path within it. */
  locate(path: string[]): Located | null {
    let best: Mount | null = null;
    for (const m of this.mounts) {
      if (this.roots.has(m.filesystem) && startsWith(path, m.path) && (!best || m.path.length > best.path.length)) best = m;
    }
    if (!best) return null;
    return { mount: best, root: this.roots.get(best.filesystem)!, rel: path.slice(best.path.length).join("/") || "." };
  }

  /** Names of mount points directly inside `path`, whether or not the directory exists beneath. */
  mountNamesIn(path: string[]): string[] {
    const names = new Set<string>();
    for (const m of this.mounts) {
      if (this.roots.has(m.filesystem) && m.path.length > path.length && startsWith(m.path, path)) names.add(m.path[path.length]!);
    }
    return [...names];
  }

  /**
   * Where a path from the root falls. A path with no ".." in it is one filing system's whatever
   * it holds (the walk there finds any link). One with ".." is handed over whole only if every
   * step of it, as written, stays inside that one mount; otherwise null, and the caller finds the
   * directory before the ".." first.
   */
  plan(comps: string[]): Plan | null {
    if (!comps.includes("..")) {
      const at = this.locate(comps);
      return { abs: comps, at, rel: at?.rel ?? ".", names: at ? comps.slice(at.mount.path.length) : [] };
    }
    const abs = collapse(comps);
    const at = this.locate(abs);
    if (!at) return null;
    const top = at.mount.path;
    if (!startsWith(comps, top) || comps.slice(0, top.length).includes("..")) return null;
    let depth = top.length;
    for (let i = top.length; i < comps.length; i++) {
      depth += comps[i] === ".." ? -1 : 1;
      // Not above the mount's root, and not through a mount point beneath it. (A ".." goes back
      // to a place already passed, so only names need looking at.)
      if (depth < top.length) return null;
      if (comps[i] !== ".." && this.locate(collapse(comps.slice(0, i + 1)))?.mount !== at.mount) return null;
    }
    const names = comps.slice(top.length);
    return { abs, at, rel: names.join("/") || ".", names };
  }
}

/** A filing system that has gone away (its module was killed) reads as an I/O error. */
async function guard<T>(call: Promise<Result<T, FsErrno>>): Promise<Result<T, FsErrno>> {
  try {
    return await call;
  } catch (e) {
    if (e instanceof CallError) return err("io");
    throw e;
  }
}

/** A call of a method some filing systems leave out: `absent` if this one has not got it. */
async function optional<T>(call: () => Promise<Result<T, FsErrno>>, absent: () => Promise<Result<T, FsErrno>> | Result<T, FsErrno>): Promise<Result<T, FsErrno>> {
  try {
    return await call();
  } catch (e) {
    if (e instanceof CallError && e.status === "no-such-method") return absent();
    if (e instanceof CallError) return err("io");
    throw e;
  }
}

/** FileSwitch's own device number: for directories that exist only because something is mounted beneath. */
const VIRTUAL_DEV = 1n;
const VIRTUAL_DIR: FsStat = { kind: "directory", size: 0n, mtimeNs: 0n, mode: 0o555, ino: 0n, dev: VIRTUAL_DEV, nlink: 1 };
const NO_FS: FsFsStat = { fsType: "fileswitch", label: "fileswitch", dev: VIRTUAL_DEV, blockSize: 4096, blocks: 0n, free: 0n, available: 0n, files: 0n, filesFree: 0n, nameMax: 255, readOnly: true };

/**
 * The table of mounted filing systems, as the file programs read it: /etc/mtab (musl's
 * _PATH_MOUNTED, which df falls back on). FileSwitch makes it up each time it is opened from
 * what is mounted then, so it follows *mount and *unmount. It is read-only, and covers any
 * file the image has at that path. One line to a mount: "source mount-point type options 0 0",
 * the source being the filing system's volume name ("image", "ramfs"), the type its kind
 * ("httpfs", "memfs"), spaces and the like in a path written as octal escapes.
 */
const MTAB_PATH = ["etc", "mtab"];
/**
 * The files FileSwitch makes up in /etc, by name, with their inode numbers: the mount table, and,
 * once it has been told who is using OSSys, the users and groups: root, and that
 * user, with a group of their own. (Not told, the image's own files say the same of `user`, 1000.)
 */
const MADE_ALWAYS = new Map([["mtab", 0x7fff_0001n], ["fstab", 0x7fff_0004n], ["timezone", 0x7fff_0005n], ["localtime", 0x7fff_0006n]]);
const MADE = new Map([...MADE_ALWAYS, ["passwd", 0x7fff_0002n], ["group", 0x7fff_0003n]]);
/**
 * /etc/localtime is a symbolic link to the zone's file in the tz database (/usr/share/zoneinfo, the tzdata port),
 * as on Linux, so that readlink names the zone; /etc/timezone holds its name. Both follow the zone the
 * desktop is in (FileSwitch.zone), made up each time they are looked at.
 */
const ZONEINFO = "/usr/share/zoneinfo/";
const ZONE_NAME = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+){0,3}$/;

/** A file made up when it was opened (the mount table, passwd, group), fixed from then on. */
class MadeFile implements FsDescriptorImpl {
  readonly #data: Uint8Array;
  readonly #ino: bigint;
  #pos = 0;
  constructor(text: string, ino: bigint) { this.#data = new TextEncoder().encode(text); this.#ino = ino; }
  read(len: number) {
    const out = this.#data.slice(this.#pos, this.#pos + len);
    this.#pos += out.length;
    return ok(out);
  }
  seek(offset: bigint, whence: "set" | "cur" | "end") {
    const to = (whence === "set" ? 0n : whence === "cur" ? BigInt(this.#pos) : BigInt(this.#data.length)) + offset;
    if (to < 0n) return err("inval" as const);
    this.#pos = Number(to);
    return ok(to);
  }
  stat() { return ok<FsStat>({ kind: "regular", size: BigInt(this.#data.length), mtimeNs: BigInt(Date.now()) * 1_000_000n, mode: 0o444, ino: this.#ino, dev: VIRTUAL_DEV, nlink: 1 }); }
  statFs() { return ok(NO_FS); }
  write() { return err("rofs" as const); }
  setSize() { return err("rofs" as const); }
  readDir() { return err("notdir" as const); }
  openAt() { return err("notdir" as const); }
  statAt() { return err("notdir" as const); }
  createDirAt() { return err("notdir" as const); }
  unlinkAt() { return err("notdir" as const); }
  removeDirAt() { return err("notdir" as const); }
  renameAt() { return err("notdir" as const); }
  setTimeAt() { return err("notdir" as const); }
  setModeAt() { return err("notdir" as const); }
  waitReadable() { return ok(true); }
  getTerminal() { return err("notty" as const); }
  setTerminal() { return err("notty" as const); }
}

/** What a walk is to do when a call answers: follow a link (`ask`: read-link-at says where; or the link itself), or stop. */
type Follow = "ask" | FsLinkFound | null;
/** A link before the last name is followed; one at the end is not (lstat, unlink, rename and the rest). */
const throughLinks = (r: Result<unknown, FsErrno>): Follow => (!r.ok && r.error === "link" ? "ask" : null);
/** A link anywhere is followed, the last name's too (stat, open). */
const allLinks = (r: Result<FsStat, FsErrno>): Follow => (!r.ok && r.error === "link") || (r.ok && r.value.kind === "symlink") ? "ask" : null;

/** A directory in the tree. It holds a path, not a filing system object, so it can span mounts. */
class TreeDir implements FsDescriptorImpl {
  readonly #fsw: FileSwitch;
  /** Where it is: a physical path (no links in it). */
  readonly #path: string[];
  /** The marked links it was opened through, which hold for what is opened from it. */
  readonly #marks: Marks | undefined;

  constructor(fsw: FileSwitch, path: string[], marks?: Marks) {
    this.#fsw = fsw;
    this.#path = path;
    this.#marks = marks;
  }

  /** A path relative to this directory, from the root. It may not climb above this directory. */
  #comps(path: string): Result<string[], FsErrno> {
    if (path.startsWith("/")) return err("perm");
    // (At the root there is nothing to climb out to: ".." is the root.)
    const out = joinPath(this.#path, path, this.#path.length === 0);
    return out ? ok(out) : err("perm");
  }

  /**
   * ProcFS has no symbolic links, so "self" and "thread-self" in /proc are resolved here, where
   * the caller is known: for a process they become its pid. (Anyone else is left with a name
   * that ProcFS says does not exist.) This is the only thing FileSwitch knows about ProcFS.
   */
  #asCaller(abs: string[], caller: Caller | undefined): string[] {
    if (caller?.kind !== "process") return abs;
    const at = this.#fsw.locate(abs);
    if (!at || at.mount.filesystem !== "procfs") return abs;
    const first = abs[at.mount.path.length];
    return first === "self" || first === "thread-self" ? [...abs.slice(0, at.mount.path.length), String(caller.id), ...abs.slice(at.mount.path.length + 1)] : abs;
  }

  /**
   * Follows `start` to where it leads and makes `op` there. When `follows` says the answer is a
   * link, the link's target takes the place of the names that led to it and `op` is made again:
   * a path with no link in it costs `op` alone. A ".." that would climb out of a mount is taken
   * after finding the directory before it. `abs` is where the path led, `marks` the links with a mark it went through
   * (for a caller that is not confined: a confined one is held to its own reach).
   */
  async #walk<T>(start: string[], caller: Caller | undefined, op: (p: Plan, marks?: Marks) => Promise<Result<T, FsErrno>>, follows: (r: Result<T, FsErrno>, p: Plan) => Follow): Promise<{ r: Result<T, FsErrno>; abs: string[]; marks?: Marks | undefined }> {
    let comps = start, marks = this.#marks;
    for (let hops = 0; ;) {
      comps = this.#asCaller(comps, caller);
      // (Each time: a link followed may have led elsewhere.)
      if (caller?.confined) {
        const first = this.#fsw.trees.note(caller);
        if (first) await first;
        if (reachOf(caller, collapse(comps)) === null || !(await this.#fsw.visible(collapse(comps), caller))) return { r: err("noent"), abs: collapse(comps) };
      }
      const p = this.#fsw.plan(comps);
      if (!p) {
        const i = comps.indexOf("..");
        const dir = await this.#walk(comps.slice(0, i), caller, (q) => this.#statPlan(q), allLinks);
        if (!dir.r.ok) return { r: err(dir.r.error), abs: comps };
        if (dir.r.value.kind !== "directory") return { r: err("notdir"), abs: comps };
        if (dir.marks) marks = [...marks ?? [], ...dir.marks];
        comps = [...dir.abs.slice(0, -1), ...comps.slice(i + 1)];
        continue;
      }
      if (marks && !this.#fsw.through(marks, p.abs)) return { r: this.#fsw.notThrough(p.abs), abs: p.abs };
      const r = await op(p, marks);
      let f = p.at ? follows(r, p) : null;
      if (!f) return { r, abs: p.abs, marks };
      if (++hops > MAX_LINKS) return { r: err("loop"), abs: p.abs };
      if (f === "ask") {
        const found = await this.#readLink(p);
        if (!found.ok) return { r: err(found.error), abs: p.abs };
        f = found.value;
      }
      const made = madeWith(f.target);
      if (made) {
        if (!caller?.confined) marks = [...marks ?? [], made];
        f = { at: f.at, target: plainTarget(f.target) };
      }
      if (f.target === "") return { r: err("noent"), abs: p.abs };
      // The names before the link were walked without meeting one: as written, they are where the link is.
      const dir = collapse([...p.at!.mount.path, ...p.names.slice(0, f.at - 1)]);
      comps = [...joinPath(f.target.startsWith("/") ? [] : dir, f.target, true)!, ...p.names.slice(f.at)];
    }
  }

  /** The first link on a planned path, as its filing system says (`inval`: none; a filing system that keeps none has none). */
  #readLink(p: Plan): Promise<Result<FsLinkFound, FsErrno>> {
    if (this.#fsw.isMade(p.abs)) return Promise.resolve(p.abs[1] === "localtime" ? ok({ at: p.names.length, target: ZONEINFO + this.#fsw.zoneName }) : err("inval"));
    const root = p.at!.root;
    return optional(() => root.readLinkAtAsync(p.rel), async () => {
      const st = await guard(root.statAtAsync(p.rel));
      return st.ok ? err("inval") : st;
    });
  }

  /** A made-up file of /etc as it is now: the mount table, or the users and groups. */
  async #made(abs: string[]): Promise<MadeFile> {
    const name = abs[1]!, u = this.#fsw.user ?? { name: "user", uid: 1000, gid: 1000 };
    const gecos = u.name === "guest" ? "OSSys guest" : u.name;
    const text = name === "passwd" ? `root:x:0:0:root:/:/bin/bash\n${u.name}:x:${u.uid}:${u.gid}:${gecos}:/home:/bin/bash\n`
      : name === "group" ? `root:x:0:\n${u.name}:x:${u.gid}:\n${this.#fsw.groups.map((g) => `${g.name}:x:${g.gid}:${u.name}\n`).join("")}nogroup:x:${NO_GROUP}:\n`
      : name === "timezone" ? `${this.#fsw.zoneName}\n`
      : name === "fstab" ? await this.#mtab(true)
      : await this.#mtab();
    return new MadeFile(text, MADE.get(name)!);
  }

  /**
   * The mount table as it is now (see MTAB_PATH); or, `boot`, /etc/fstab: the mounts made at the start, whatever
   * has been mounted or taken away since (Configure's Storage, *mount), in the same form.
   */
  async #mtab(boot = false): Promise<string> {
    const rows: MountRow[] = [];
    for (const m of boot ? this.#fsw.bootMounts : this.#fsw.mounts) {
      const root = this.#fsw.roots.get(m.filesystem);
      if (!root && !boot) continue; // not loaded: nothing is there
      if (!root) { rows.push({ path: show(m.path), fsType: m.filesystem, label: m.filesystem, readOnly: m.readOnly, dev: 0n }); continue; }
      // (One not loaded yet is not loaded for this: programs read the table at their start.)
      const info: Result<FsFsStat, FsErrno> = this.#fsw.waiting.has(root) ? err("notsup") : await guard(root.statFsAsync());
      rows.push({
        path: show(m.path), fsType: info.ok ? info.value.fsType : m.filesystem, label: info.ok ? info.value.label : m.filesystem,
        readOnly: m.readOnly || (info.ok && info.value.readOnly), dev: info.ok ? info.value.dev : 0n,
      });
    }
    return formatMtab(rows);
  }

  /** The stat of what a planned path names, without following a link at its end. */
  async #statPlan(p: Plan): Promise<Result<FsStat, FsErrno>> {
    if (this.#fsw.isMade(p.abs)) {
      if (p.abs[1] === "localtime") return ok({ kind: "symlink", size: BigInt(ZONEINFO.length + this.#fsw.zoneName.length), mtimeNs: 0n, mode: 0o777, ino: MADE.get("localtime")!, dev: VIRTUAL_DEV, nlink: 1 });
      return (await this.#made(p.abs)).stat();
    }
    const below = this.#fsw.mountNamesIn(p.abs).length > 0;
    if (!p.at) return below ? ok(VIRTUAL_DIR) : err("noent");
    const r = await guard(p.at.root.statAtAsync(p.rel));
    // A directory that exists only because something is mounted beneath it.
    return !r.ok && r.error === "noent" && below ? ok(VIRTUAL_DIR) : r;
  }

  async openAt(path: string, flags: number, mode: number, caller?: Caller): Promise<Result<FsDescriptorImpl | FsDescriptor, FsErrno>> {
    const comps = this.#comps(path);
    if (!comps.ok) return comps;
    // O_CREAT|O_EXCL fails on any link at the end, dangling or not; O_NOFOLLOW on one is ELOOP.
    const exclusive = (flags & FsOpenFlags.create) !== 0 && (flags & FsOpenFlags.exclusive) !== 0;
    const found = await this.#walk(comps.value, caller, (p) => this.#statPlan(p), exclusive || flags & FsOpenFlags.nofollow ? throughLinks : allLinks);
    const st = found.r;
    if (st.ok && st.value.kind === "symlink") return err(exclusive ? "exist" : "loop");
    const abs = found.abs;
    const reach = reachOf(caller, abs);
    // (Not there for a confined caller: O_CREAT must not make it either, nor open what the walk hid as not there.)
    if (!reach || (caller?.confined && !(await this.#fsw.visible(abs, caller)))) return err("noent");
    if (flags & WRITING && reach !== "rw") return err(reach === "ro" ? "rofs" : "access");
    if (flags & WRITING && found.marks && this.#fsw.through(found.marks, abs) !== "rw") return this.#fsw.notThrough(abs);
    if (this.#fsw.isMade(abs) && this.#fsw.locate(["etc"])) {
      if (flags & WRITING) return err("rofs");
      if (flags & FsOpenFlags.directory) return err("notdir");
      return ok(await this.#made(abs));
    }
    if (st.ok && st.value.kind === "directory") {
      if (exclusive) return err("exist");
      if (flags & (FsOpenFlags.write | FsOpenFlags.truncate)) return err("isdir");
      // Opening a directory to read it needs its read bit, as listing it does (the owner's, or the others' for root's).
      if (flags & FsOpenFlags.read && !(userBits(st.value.mode, st.value.dev, "directory", undefined, this.#fsw.gids) & 4)) return err("access");
      return ok(new TreeDir(this.#fsw, abs, found.marks));
    }
    if (st.ok && st.value.kind === "fifo" && this.#fsw.fifos) {
      // A named pipe: the name is the filing system's, the pipe FileSwitch's.
      if (exclusive) return err("exist");
      if (flags & FsOpenFlags.directory) return err("notdir");
      if ((flags & FsOpenFlags.read && !(st.value.mode & 0o400)) || (flags & FsOpenFlags.write && !(st.value.mode & 0o200))) return err("access");
      return this.#fsw.fifos.open(st.value, flags, caller);
    }
    if (!st.ok && st.error !== "noent") return st;
    // `abs` is where the path really leads (a link's target, if it ended at a dangling one: O_CREAT makes it).
    const at = this.#fsw.locate(abs);
    if (!at) return err("noent");
    if (at.mount.readOnly && flags & WRITING) return err(st.ok || flags & FsOpenFlags.create ? "rofs" : "noent");
    // The filing system's own file object goes straight back to the caller. (Were a link put there
    // meanwhile, its `link` would reach the caller as ELOOP.)
    const r = await guard(at.root.openAtAsync(at.rel, flags, mode));
    // (A pseudo-terminal a confined caller makes is its tree's to open by name.)
    if (r.ok && caller?.confined && at.mount.filesystem === "devfs" && at.rel === "ptmx") await this.#fsw.notePty(r.value as FsDescriptor, caller);
    if (r.ok && reach === "ro" && !at.mount.readOnly) return ok(readOnlyFile(r.value) as FsDescriptorImpl);
    return !r.ok && r.error === "link" ? err("loop") : r;
  }

  stat(caller?: Caller): Promise<Result<FsStat, FsErrno>> { return reachOf(caller, this.#path) ? this.#statPlan(this.#fsw.plan(this.#path)!) : Promise.resolve(err("noent")); }

  /** syncfs on a directory: the filing system mounted here saves what it holds back (fs 0.5.0); one that writes at once has nothing to do. */
  async sync(all: boolean): Promise<Result<void, FsErrno>> {
    const at = this.#fsw.locate(this.#path);
    return at ? optional(() => at.root.syncAsync(all), () => ok(undefined)) : ok(undefined);
  }

  /** The size and use of the filing system mounted here. */
  async statFs(caller?: Caller): Promise<Result<FsFsStat, FsErrno>> {
    if (!reachOf(caller, this.#path)) return err("noent");
    const at = this.#fsw.locate(this.#path);
    if (!at) return ok(NO_FS);
    const r = await guard(at.root.statFsAsync());
    // A filing system mounted read-only is read-only here, whatever it is elsewhere.
    return r.ok && at.mount.readOnly ? ok({ ...r.value, readOnly: true }) : r;
  }

  async statAt(path: string, caller?: Caller): Promise<Result<FsStat, FsErrno>> {
    const comps = this.#comps(path);
    return comps.ok ? (await this.#walk(comps.value, caller, (p) => this.#statMarked(p, caller), allLinks)).r : comps;
  }

  async lstatAt(path: string, caller?: Caller): Promise<Result<FsStat, FsErrno>> {
    const comps = this.#comps(path);
    // (A trailing slash follows a link at the end: "link/" is the directory it points to.)
    return comps.ok ? (await this.#walk(comps.value, caller, (p) => this.#statMarked(p, caller), path.endsWith("/") ? allLinks : throughLinks)).r : comps;
  }

  /**
   * A stat that says `read-only` (fs 0.10.0) where FileSwitch itself would refuse a change by this path: a filing system
   * mounted read-only here, or, for a confined caller, a read-only part of its reach. access(W_OK) goes by it, so that
   * it agrees with an open for writing. (Two comparisons for an unconfined caller.)
   */
  async #statMarked(p: Plan, caller?: Caller): Promise<Result<FsStat, FsErrno>> {
    const r = await this.#statPlan(p);
    return r.ok && (p.at?.mount.readOnly || (caller?.confined && reachOf(caller, p.abs) !== "rw")) ? ok({ ...r.value, readOnly: true }) : r;
  }

  /** The device a character device stands for (st_rdev), asked of the filing system it is on, links followed. */
  async deviceNumberAt(path: string, caller?: Caller): Promise<Result<bigint, FsErrno>> {
    const comps = this.#comps(path);
    if (!comps.ok) return comps;
    const found = await this.#walk(comps.value, caller, (p) => this.#statPlan(p), allLinks);
    if (!found.r.ok) return found.r;
    if (found.r.value.kind !== "character-device") return err("notsup");
    const at = this.#fsw.isMade(found.abs) ? null : this.#fsw.locate(found.abs);
    if (!at) return err("notsup");
    return optional(() => at.root.deviceNumberAtAsync(at.rel), () => err("notsup"));
  }

  /** Where a path really leads, every link followed. A path ending in "/" must be a directory that may be entered (its search bit: chdir). */
  async realPathAt(path: string, caller?: Caller): Promise<Result<string, FsErrno>> {
    const comps = this.#comps(path);
    if (!comps.ok) return comps;
    const found = await this.#walk(comps.value, caller, (p) => this.#statPlan(p), allLinks);
    if (!found.r.ok) return found.r;
    if (path.endsWith("/") && found.r.value.kind !== "directory") return err("notdir");
    // (What is named by the answer goes through no link any more, as npm writes package.json and a working directory is kept: so
    // it is not given where the link's maker could not write; nor is /home itself, with its start-up files, to be worked in.)
    if (found.marks && (this.#fsw.through(found.marks, found.abs) !== "rw" || (path.endsWith("/") && found.abs.length === 1 && found.abs[0] === "home"))) return this.#fsw.notThrough(found.abs);
    if (path.endsWith("/") && !(userBits(found.r.value.mode, found.r.value.dev, "directory", undefined, this.#fsw.gids) & 1)) return err("access");
    return ok(show(found.abs));
  }

  /**
   * For a watcher (watches.ts): what a path names, followed across mounts and links (the last only
   * if `follow`), and a way to ask the filing system it is on for a watch there. Nothing is watched
   * where nothing is mounted, nor in the mount table; a filing system without `watch-at` never changes.
   */
  async resolveWatch(path: string, follow: boolean, caller?: Caller): ReturnType<Resolve> {
    const comps = this.#comps(path);
    if (!comps.ok) return comps;
    const found = await this.#walk(comps.value, caller, (p) => this.#statPlan(p), follow ? allLinks : throughLinks);
    if (!found.r.ok) return found.r;
    const st = found.r.value;
    const at = this.#fsw.isMade(found.abs) ? null : this.#fsw.locate(found.abs);
    const key = st.dev === VIRTUAL_DEV ? `${show(found.abs)}` : `${st.dev}:${st.ino}`;
    const none = async (): Promise<Result<FsDescriptor | null, FsErrno>> => ok(null);
    return ok({ st, key, watch: !at || st.dev === VIRTUAL_DEV ? none : (kinds: number) => optional(() => at.root.watchAtAsync(at.rel, kinds), none) });
  }

  /** The link at the end of a path (those before it followed): `inval` if it is not one. */
  async readLinkAt(path: string, caller?: Caller): Promise<Result<FsLinkFound, FsErrno>> {
    const comps = this.#comps(path);
    if (!comps.ok) return comps;
    // (A directory that exists only because something is mounted beneath it is not a link: EINVAL, not ENOENT, so a realpath
    // that reads each component's link finds it.)
    const found = await this.#walk(comps.value, caller, async (p) => {
      const r = p.at ? await this.#readLink(p) : err("noent" as FsErrno);
      return !r.ok && r.error === "noent" && this.#fsw.mountNamesIn(p.abs).length > 0 ? err("inval" as FsErrno) : r;
    }, (r, p) => (r.ok && r.value.at < p.names.length ? r.value : null));
    const made = found.r.ok ? madeWith(found.r.value.target) : undefined;
    if (!found.r.ok || !made) return found.r;
    // (A confined program's link: programs that follow links themselves, as git does for its lock files, or make the same link
    // elsewhere, as cp -a does, are not told of one that leads where its maker could not write.)
    if (!caller?.confined) {
      const { r, abs } = await this.#walk(comps.value, caller, (p) => this.#statPlan(p), allLinks);
      if (!r.ok && r.error === "access") return r;
      if (this.#fsw.through([made], collapse(abs)) !== "rw") return this.#fsw.notThrough(abs);
    }
    return ok({ at: found.r.value.at, target: plainTarget(found.r.value.target) });
  }

  async readDir(caller?: Caller): Promise<Result<FsDirEntry[], FsErrno>> {
    const reach = reachOf(caller, this.#path);
    if (!reach) return err("noent");
    const mounted = this.#fsw.mountNamesIn(this.#path);
    const entries: FsDirEntry[] = [];
    const at = this.#fsw.locate(this.#path);
    if (at) {
      const dir = await guard(at.root.openAtAsync(at.rel, FsOpenFlags.read | FsOpenFlags.directory, 0));
      if (dir.ok) {
        const listed = await guard(dir.value.readDirAsync());
        await dir.value.dropAsync().catch(() => {});
        if (!listed.ok) return listed;
        entries.push(...listed.value);
      } else if (dir.error !== "noent" || mounted.length === 0) return dir;
    } else if (mounted.length === 0) return err("noent");
    for (const name of mounted) {
      if (!entries.some((e) => e.name === name)) entries.push({ name, kind: "directory", ino: 0n });
    }
    // The mount table, passwd and group lie in /etc, whatever the image holds there.
    if (this.#path.length === 1 && this.#path[0] === MTAB_PATH[0] && at) {
      for (const [name, ino] of this.#fsw.made) {
        const i = entries.findIndex((e) => e.name === name);
        const entry = { name, kind: name === "localtime" ? "symlink" as const : "regular" as const, ino };
        if (i >= 0) entries[i] = entry; else entries.push(entry);
      }
    }
    // (On the way to what a confined caller may reach: only what leads there; and only what it may see.)
    return ok(caller?.confined ? await this.#fsw.listed(this.#path, entries, caller, reach) : entries);
  }

  /**
   * A read-only mount refuses changes, unless the path only passes through it: a link on the way
   * may lead elsewhere (`link`, so the walk follows it).
   */
  async #readOnly(p: Plan): Promise<Result<void, FsErrno>> {
    const found = await this.#readLink(p);
    return found.ok && found.value.at < p.names.length ? err("link") : err("rofs");
  }

  /** A change to what a path names: links before its last name are followed, one there is not (unless the filing system answers `link` for it). */
  async #change(path: string, caller: Caller | undefined, op: (root: FsDescriptor, rel: string, at: Located) => Promise<Result<void, FsErrno>>, making = false): Promise<Result<void, FsErrno>> {
    const comps = this.#comps(path);
    if (!comps.ok) return comps;
    return (await this.#walk(comps.value, caller, async (p, marks) => {
      if (this.#fsw.mounts.some((m) => startsWith(m.path, p.abs))) return err("busy");
      if (this.#fsw.isMade(p.abs)) return err("rofs");
      if (!p.at) return err("noent");
      // (A directory on the way to one a confined caller's manifest names read-write may be made, nothing else there.)
      if (p.at.mount.readOnly || (reachOf(caller, p.abs) !== "rw" && !(making && leadsToOwn(caller, p.abs)))) return this.#readOnly(p);
      if (marks && this.#fsw.through(marks, p.abs) !== "rw") { const r = await this.#readOnly(p); return !r.ok && r.error === "link" ? r : this.#fsw.notThrough(p.abs); }
      return guard(op(p.at.root, p.rel, p.at));
    }, throughLinks)).r;
  }
  /** A mount point (or a directory above one) exists: mkdir says so, as Linux does, rather than busy. */
  async createDirAt(path: string, mode: number, caller?: Caller) {
    const r = await this.#change(path, caller, (root, rel) => root.createDirAtAsync(rel, mode), true);
    return !r.ok && r.error === "busy" ? err("exist" as const) : r;
  }
  unlinkAt(path: string, caller?: Caller) { return this.#change(path, caller, (root, rel) => root.unlinkAtAsync(rel)); }
  removeDirAt(path: string, caller?: Caller) { return this.#change(path, caller, (root, rel) => root.removeDirAtAsync(rel)); }
  /** (A link at the end is followed: the filing system answers `link` for one.) */
  setTimeAt(path: string, mtimeNs: bigint, caller?: Caller) { return this.#change(path, caller, (root, rel) => root.setTimeAtAsync(rel, mtimeNs)); }
  setModeAt(path: string, mode: number, caller?: Caller) { return this.#change(path, caller, (root, rel) => root.setModeAtAsync(rel, mode)); }
  /** The time of a link itself; on a filing system without links, of what is there. */
  setLinkTimeAt(path: string, mtimeNs: bigint, caller?: Caller) {
    return this.#change(path, caller, (root, rel) => optional(() => root.setLinkTimeAtAsync(rel, mtimeNs), () => root.setTimeAtAsync(rel, mtimeNs)));
  }
  /** Access and modification times (utimensat); a filing system without access times has the modification time alone set. */
  setTimesAt(path: string, atimeNs: bigint | undefined, mtimeNs: bigint | undefined, follow: boolean, caller?: Caller) {
    return this.#change(path, caller, (root, rel) => optional(() => root.setTimesAtAsync(rel, atimeNs, mtimeNs, follow), async () => {
      if (mtimeNs === undefined) { const st = await guard(root.statAtAsync(rel)); return st.ok ? ok(undefined) : st; }
      return follow ? root.setTimeAtAsync(rel, mtimeNs) : optional(() => root.setLinkTimeAtAsync(rel, mtimeNs), () => root.setTimeAtAsync(rel, mtimeNs));
    }));
  }
  /** A socket's name (bind): only where the filing system keeps such names (MemFS); elsewhere EPERM. */
  makeNodeAt(path: string, kind: FsFileType, mode: number, caller?: Caller) {
    return this.#change(path, caller, (root, rel) => optional(() => root.makeNodeAtAsync(rel, kind, mode), () => err("perm")));
  }
  /** A symbolic link: only where the filing system keeps them; elsewhere EPERM, as Linux says for vfat. A confined caller's is marked as its. */
  symlinkAt(target: string, path: string, caller?: Caller) {
    return this.#change(path, caller, (root, rel, at) => optional(() => root.symlinkAtAsync(caller?.confined && this.#fsw.keepsMarks(at) ? markFor(caller.confined) + target : target, rel), () => err("perm")));
  }

  /**
   * An operation on two paths in one filing system (rename, link). Tried as the paths are written;
   * if either goes through a link, each path's directory is found as it really is, and it is tried
   * again from there. A confined caller may not move or link a link that has no mark, the user's own, to where it would be
   * followed as the user's: `xdev`, at which mv makes it again, as its own.
   */
  async #two(oldPath: string, newPath: string, caller: Caller | undefined, op: (root: FsDescriptor, from: string, to: string) => Promise<Result<void, FsErrno>>): Promise<Result<void, FsErrno>> {
    const from = this.#comps(oldPath);
    if (!from.ok) return from;
    const to = this.#comps(newPath);
    if (!to.ok) return to;
    let a = from.value, b = to.value, marks: Marks | undefined;
    for (let hops = 0; hops <= MAX_LINKS; hops++) {
      const pa = this.#fsw.plan(this.#asCaller(a, caller)), pb = this.#fsw.plan(this.#asCaller(b, caller));
      if (caller?.confined && (!reachOf(caller, collapse(a)) || !reachOf(caller, collapse(b)))) return err("noent");
      if (pa && pb) {
        if (this.#fsw.mounts.some((m) => startsWith(m.path, pa.abs) || startsWith(m.path, pb.abs))) return err("busy");
        if (this.#fsw.isMade(pa.abs) || this.#fsw.isMade(pb.abs)) return err("rofs");
        if (!pa.at || !pb.at) return err("noent");
        if (marks) for (const p of [pa, pb]) if (this.#fsw.through(marks, p.abs) !== "rw") return this.#fsw.notThrough(p.abs);
        if (caller?.confined && this.#fsw.keepsMarks(pa.at) && reachOf(caller, pa.abs) === "rw" && reachOf(caller, pb.abs) === "rw") {
          const link = await this.#readLink(pa);
          if (link.ok && link.value.at === pa.names.length && !madeWith(link.value.target)) return err("xdev");
        }
        let r: Result<void, FsErrno>;
        if (pa.at.mount !== pb.at.mount) r = err("xdev");
        else r = pa.at.mount.readOnly || reachOf(caller, pa.abs) !== "rw" ? await this.#readOnly(pa) : reachOf(caller, pb.abs) !== "rw" ? await this.#readOnly(pb) : await guard(op(pa.at.root, pa.rel, pb.rel));
        // (A path through a link, on another mount, might be on the same one once followed.)
        if (r.ok || (r.error !== "link" && (r.error !== "xdev" || hops > 0))) return r;
      }
      // Each path's directory as it really is, and its last name.
      const real = async (c: string[]): Promise<Result<string[], FsErrno>> => {
        const leaf = c[c.length - 1];
        if (leaf === undefined || leaf === "..") return err("inval");
        const dir = await this.#walk(c.slice(0, -1), caller, (p) => this.#statPlan(p), allLinks);
        if (!dir.r.ok) return dir.r;
        if (dir.marks) marks = [...marks ?? [], ...dir.marks];
        return dir.r.value.kind === "directory" ? ok([...dir.abs, leaf]) : err("notdir");
      };
      const ra = await real(a), rb = await real(b);
      if (!ra.ok) return ra;
      if (!rb.ok) return rb;
      if (show(ra.value) === show(a) && show(rb.value) === show(b) && hops > 0) return err("loop");
      a = ra.value;
      b = rb.value;
    }
    return err("loop");
  }
  renameAt(oldPath: string, newPath: string, caller?: Caller) { return this.#two(oldPath, newPath, caller, (root, from, to) => root.renameAtAsync(from, to)); }
  /** A hard link: on one filing system that keeps them (MemFS); elsewhere EPERM. A link at `oldPath` is linked, not followed. */
  linkAt(oldPath: string, newPath: string, caller?: Caller) {
    return this.#two(oldPath, newPath, caller, (root, from, to) => optional(() => root.linkAtAsync(from, to), () => err("perm")));
  }
  /** A copy the filing system makes itself: only within one mount (`xdev` across two); `nosys` from one that never makes any. */
  copyAt(oldPath: string, newPath: string, caller?: Caller) {
    return this.#two(oldPath, newPath, caller, (root, from, to) => optional(() => root.copyAtAsync(from, to), () => err("nosys")));
  }

  read() { return err("isdir" as const); }
  write() { return err("isdir" as const); }
  seek() { return err("isdir" as const); }
  setSize() { return err("isdir" as const); }
  waitReadable() { return ok(true); }
  getTerminal() { return err("notty" as const); }
  setTerminal() { return err("notty" as const); }
}

export default {
  manifest: {
    title: "FileSwitch", version: "0.13.2", kind: "js", entry: "modules/fileswitch", isolation: "kernel",
    exports: ["ossys:fs/fileswitch@0.11.0", "ossys:fs/locks@0.11.0"], imports: [],
    // (For what confined callers see of /proc and /dev/pts: looked up when one first looks there.)
    // (And the kernel's modules, to load a filing system mounted ",demand" when it is first looked in.)
    optional: ["ossys:kernel/process@0.2", "ossys:io/terminals@0.2", "ossys:kernel/modules@0.2"],
    // The zone Configure chose, from the Wimp, for /etc/localtime and /etc/timezone.
    events: ["ossys:system/time-zone"],
    commands: [
      { name: "mounts", syntax: "*mounts", help: "Lists what is mounted where." },
      { name: "mount", syntax: "*mount <path> <filing system> [ro]", help: "Mounts a filing system at a path.", trusted: true },
      { name: "unmount", syntax: "*unmount <path>", help: "Removes a mount.", trusted: true },
      { name: "dir", syntax: "*dir [<directory>]", help: "Selects a directory. With no argument, selects /home." },
      { name: "cat", syntax: "*cat [<directory>]", help: "Lists a directory (the selected one by default). The Unix cat program is /bin/cat." },
      { name: "type", syntax: "*type <file>", help: "Displays a file." },
      { name: "up", syntax: "*up", help: "Selects the parent of the selected directory." },
      { name: "info", syntax: "*info <path>", help: "Shows a file's or directory's size, permissions and date." },
      { name: "cdir", syntax: "*cdir <directory>", help: "Creates a directory." },
      { name: "copy", syntax: "*copy <from> <to>", help: "Copies a file. <to> may be a directory." },
      { name: "rename", syntax: "*rename <from> <to>", help: "Renames or moves a file or directory within one filing system." },
      { name: "delete", syntax: "*delete <path>", help: "Deletes a file or an empty directory." },
    ],
  },
  init(ctx, args) {
    const fsw = new FileSwitch();
    if (ctx.fifo) fsw.fifos = createFifos(ctx.fifo);
    let processes: Promise<KernelProcess | null> | null = null, terminals: Promise<IoTerminals | null> | null = null;
    fsw.log = (text) => ctx.log(`fileswitch: ${text}`, 4);
    fsw.trees = treesOf(ctx.host);
    fsw.trees.list = async () => await (await fsw.processes())?.listAsync().catch(() => []) ?? [];
    fsw.processes = () => (processes ??= ctx.lookup("ossys:kernel/process@0.2").catch(() => { processes = null; return null; }));
    fsw.terminals = () => (terminals ??= ctx.lookup("ossys:io/terminals@0.2").catch(() => { terminals = null; return null; }));
    /**
     * Stands for the root of a filing system mounted ",demand" at boot until its module, loaded when something is first
     * asked of it, registers the real one: a filing system few use then costs a start nothing.
     */
    const onDemand = (name: string): FsDescriptor => {
      let loading: Promise<unknown> | null = null;
      const real = async (): Promise<FsDescriptor> => {
        await (loading ??= ctx.lookup("ossys:kernel/modules@0.2").then((modules) => modules.loadAsync(name)).finally(() => { loading = null; }));
        const root = fsw.roots.get(name);
        if (!root || root === stub) throw new CallError("fault", `the module '${name}' could not be loaded`);
        return root;
      };
      const stub = new Proxy({}, {
        // (No `then`, nor anything by a symbol: it is not a promise, to whoever hands it on from an async function.)
        get: (_, method: keyof FsDescriptor) => typeof method !== "string" || String(method) === "then" ? undefined : String(method) === "dropAsync" ? async () => {}
          : async (...args: unknown[]) => { const root = await real(); return (root[method] as (...a: unknown[]) => unknown).apply(root, args); },
      }) as FsDescriptor;
      fsw.waiting.add(stub);
      return stub;
    };
    const tree = new TreeDir(fsw, []);
    /** The currently selected directory (*dir). */
    let current: string[] = [];
    /** A path as typed, absolute or relative to the selected directory, as a path from the root. */
    const fromRoot = (path: string) => (splitAbsolute(path.startsWith("/") ? path : `${show(current)}/${path}`) ?? []).join("/") || ".";
    const setDir = async (path: string): Promise<Result<void, FsErrno>> => {
      // Where the directory really is, as getcwd says it after a cd through a link.
      const to = await tree.realPathAt(`${fromRoot(path)}/`);
      if (!to.ok) return to;
      current = splitAbsolute(to.value) ?? [];
      return ok(undefined);
    };

    const mount = (path: string, filesystem: string, readOnly: boolean): Result<void, FsErrno> => {
      const at = splitAbsolute(path);
      if (!at || !/^[a-z][a-z0-9-]*$/.test(filesystem)) return err("inval");
      if (fsw.mounts.some((m) => show(m.path) === show(at))) return err("busy");
      fsw.mounts.push({ path: at, filesystem, readOnly });
      return ok(undefined);
    };
    const unmount = (path: string): Result<void, FsErrno> => {
      const at = splitAbsolute(path);
      if (!at) return err("inval");
      const i = fsw.mounts.findIndex((m) => show(m.path) === show(at));
      if (i < 0) return err("noent");
      fsw.mounts.splice(i, 1);
      return ok(undefined);
    };
    const list = (): FsMountInfo[] =>
      fsw.mounts.map((m) => ({ path: show(m.path), filesystem: m.filesystem, readOnly: m.readOnly }));

    for (const spec of args.split(/\s+/).filter(Boolean)) {
      // Who is using OSSys: `user=<name>:<uid>:<gid>`; `user`, 1000 without.
      const who = /^user=([a-z][a-z0-9_-]{0,31}):(\d+):(\d+)$/.exec(spec);
      if (who) { fsw.user = { name: who[1]!, uid: Number(who[2]), gid: Number(who[3]) }; continue; }
      // And their groups: `groups=<name>.<gid>+<name>.<gid>...`.
      if (spec.startsWith("groups=")) { fsw.groups = parseGroups(spec.slice(7)); continue; }
      const [path = "", rest = ""] = spec.split("=");
      const [filesystem = "", option] = rest.split(",");
      if (!mount(path, filesystem, option === "ro").ok) throw new Error(`bad boot mount '${spec}'`);
      if (option === "demand") fsw.roots.set(filesystem, onDemand(filesystem));
    }
    fsw.bootMounts.push(...fsw.mounts);
    const resolveWatch: Resolve = (path, follow, caller) => tree.resolveWatch(path, follow, caller);
    // Its part of a suspended session: an inotify instance a process holds is made again with its watches and what was
    // waiting in it (Watcher.remake); its other descriptors are files and directories, which the Checkpoint module keeps.
    const part: ModulePart = {
      descriptors: (rep) => rep instanceof Watcher,
      keeps: () => "",
      describe: (rep) => (rep instanceof Watcher ? rep.saved() : undefined),
      remake: (data) => Watcher.remake(data as WatcherSaved, resolveWatch),
      save: () => null,
      restore: () => {},
    };

    return {
      checkpoint: () => part,
      exports: {
        "ossys:fs/fileswitch@0.11.0": {
          root: () => ok(new TreeDir(fsw, [])),
          register(name, root, caller) {
            if (!/^[a-z][a-z0-9-]*$/.test(name)) return err("inval");
            const provider = caller.kind === "process" ? `process ${caller.id}` : caller.name;
            // A module that died without unregistering (one in a worker of its own) and has been
            // loaded again takes its filing system back: the old root is revoked and of no use to anyone.
            if (fsw.roots.has(name) && !fsw.waiting.has(fsw.roots.get(name)!) && (caller.kind !== "module" || fsw.providers.get(name) !== provider)) return err("exist");
            void fsw.roots.get(name)?.dropAsync().catch(() => {});
            fsw.roots.set(name, root);
            fsw.providers.set(name, provider);
            return ok(undefined);
          },
          async unregister(name) {
            const root = fsw.roots.get(name);
            if (!root) return err("noent");
            fsw.roots.delete(name);
            fsw.providers.delete(name);
            await root.dropAsync().catch(() => {});
            return ok(undefined);
          },
          // As the *commands (trusted): the mount table is not a process's to change.
          mount: (path: string, filesystem: string, readOnly: boolean, caller?: Caller) => (caller?.kind === "process" ? err("access") : mount(path, filesystem, readOnly)),
          unmount: (path: string, caller?: Caller) => (caller?.kind === "process" ? err("access") : unmount(path)),
          mounts: list,
          getDir: () => show(current),
          setDir,
          // An inotify instance.
          watcher: () => new Watcher(resolveWatch) as never,
        },
        // Advisory locks, for every filing system, by file identity.
        "ossys:fs/locks@0.11.0": createLocks(),
      },
      event(topic, payload) {
        if (topic === "ossys:system/time-zone") fsw.zone = new TextDecoder().decode(payload) || null;
        return false;
      },
      async command(name, tail, out) {
        const [a = "", b = "", c = ""] = tail.split(/\s+/);
        const report = async (r: Result<unknown, FsErrno>, messages: Partial<Record<FsErrno, string>>) => {
          if (r.ok) return 0;
          await out.write(`${messages[r.error] ?? `Failed (${r.error})`}\n`);
          return 1;
        };
        if (name === "mounts") {
          const rows = list();
          // Path, the filing system's name, and the module that provides it.
          const table = rows.map((r) => [r.path, r.filesystem, fsw.providers.get(r.filesystem) ?? "(not loaded)", r.readOnly ? "read-only" : ""]);
          table.unshift(["Path", "Filing system", "Module", ""]);
          const widths = [0, 1, 2].map((i) => Math.max(...table.map((row) => row[i]!.length)));
          for (const row of table) await out.write(`${row.map((cell, i) => cell.padEnd(widths[i] ?? 0)).join("  ").trimEnd()}\n`);
          return 0;
        }
        if (name === "mount") {
          if (!a || !b || (c && c !== "ro")) { await out.write("Syntax: *mount <path> <filing system> [ro]\n"); return 1; }
          return report(mount(a, b, c === "ro"), { inval: "The path must be absolute, e.g. /tmp", busy: `Something is already mounted at ${a}` });
        }
        const messages = (path: string): Partial<Record<FsErrno, string>> => ({
          noent: `'${path}' not found`, notdir: `'${path}' is not a directory`, isdir: `'${path}' is a directory`, io: `Could not read '${path}'`,
          rofs: `'${path}' is on a read-only filing system`, exist: `'${path}' already exists`, notempty: `Directory '${path}' is not empty`,
          busy: `'${path}' is in use`, xdev: "Cannot rename across filing systems: copy, then delete", nospc: "No space left",
          notsup: "This filing system cannot do that", inval: `'${path}' is not a valid name here`, perm: `'${path}' is not allowed`,
        });
        const need = async (count: number, syntax: string): Promise<boolean> => {
          if ((count >= 1 && !a) || (count >= 2 && !b)) { await out.write(`Syntax: ${syntax}\n`); return false; }
          return true;
        };
        if (name === "up") return report(await setDir(".."), messages(".."));
        if (name === "cdir") return (await need(1, "*cdir <directory>")) ? report(await tree.createDirAt(fromRoot(a), 0o755), messages(a)) : 1;
        if (name === "rename") return (await need(2, "*rename <from> <to>")) ? report(await tree.renameAt(fromRoot(a), fromRoot(b)), messages(a)) : 1;
        if (name === "delete") {
          if (!(await need(1, "*delete <path>"))) return 1;
          const st = await tree.statAt(fromRoot(a));
          if (!st.ok) return report(st, messages(a));
          return report(await (st.value.kind === "directory" ? tree.removeDirAt(fromRoot(a)) : tree.unlinkAt(fromRoot(a))), messages(a));
        }
        if (name === "info") {
          if (!(await need(1, "*info <path>"))) return 1;
          const st = await tree.statAt(fromRoot(a));
          if (!st.ok) return report(st, messages(a));
          const bits = [...Array(9).keys()].map((i) => (st.value.mode & (0o400 >> i) ? "rwx"[i % 3] : "-")).join("");
          const when = st.value.mtimeNs > 0n ? `  ${new Date(Number(st.value.mtimeNs / 1_000_000n)).toISOString().slice(0, 19).replace("T", " ")}` : "";
          const what = st.value.kind === "directory" ? "directory" : `${st.value.size} bytes`;
          await out.write(`/${fromRoot(a) === "." ? "" : fromRoot(a)}  ${what}  ${st.value.kind === "directory" ? "d" : "-"}${bits}${when}\n`);
          return 0;
        }
        if (name === "copy") {
          if (!(await need(2, "*copy <from> <to>"))) return 1;
          const src = await tree.openAt(fromRoot(a), FsOpenFlags.read, 0);
          if (!src.ok) return report(src, messages(a));
          if (src.value instanceof TreeDir) return report(err("isdir"), messages(a));
          const from = src.value as FsDescriptor;
          const mode = await guard(from.statAsync());
          // Copying into a directory keeps the file's name.
          const toStat = await tree.statAt(fromRoot(b));
          const target = toStat.ok && toStat.value.kind === "directory" ? `${fromRoot(b)}/${fromRoot(a).split("/").pop()}` : fromRoot(b);
          const dst = await tree.openAt(target, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, mode.ok ? mode.value.mode : 0o644);
          if (!dst.ok || dst.value instanceof TreeDir) { await from.dropAsync(); return report(dst.ok ? err("isdir") : dst, messages(b)); }
          const to = dst.value as FsDescriptor;
          let failed: Result<unknown, FsErrno> | null = null;
          for (;;) {
            const r = await guard(from.readAsync(1 << 16));
            if (!r.ok) { failed = r; break; }
            if (r.value.length === 0) break;
            const w = await guard(to.writeAsync(r.value));
            if (!w.ok) { failed = w; break; }
          }
          await from.dropAsync();
          await to.dropAsync();
          return failed ? report(failed, messages(failed === null ? a : b)) : 0;
        }
        if (name === "dir") return report(await setDir(a || "/home"), messages(a || "/home"));
        if (name === "cat") {
          const at = fromRoot(a || ".");
          const dir = await tree.openAt(at, FsOpenFlags.read | FsOpenFlags.directory, 0);
          const listed: Result<FsDirEntry[], FsErrno> = !dir.ok ? dir : dir.value instanceof TreeDir ? await dir.value.readDir() : err("notdir");
          if (!listed.ok) return report(listed, messages(a));
          const entries = listed.value.sort((x, y) => (x.name < y.name ? -1 : 1));
          const width = Math.max(0, ...entries.map((e) => e.name.length)) + 1;
          await out.write(`Dir. /${at === "." ? "" : at}\n`);
          for (const e of entries) {
            if (e.kind === "directory") { await out.write(`${e.name}/\n`); continue; }
            const st = await tree.statAt(`${at}/${e.name}`);
            await out.write(`${e.name.padEnd(width)} ${st.ok ? String(st.value.size).padStart(8) : ""}\n`);
          }
          return 0;
        }
        if (name === "type") {
          if (!a) { await out.write("Syntax: *type <file>\n"); return 1; }
          const file = await tree.openAt(fromRoot(a), FsOpenFlags.read, 0);
          if (!file.ok) return report(file, messages(a));
          if (file.value instanceof TreeDir) return report(err("isdir"), messages(a));
          const f = file.value as FsDescriptor;
          const decoder = new TextDecoder();
          let last = "\n";
          for (;;) {
            const r = await guard(f.readAsync(1 << 16));
            if (!r.ok) { await f.dropAsync(); return report(r, messages(a)); }
            if (r.value.length === 0) break;
            const text = decoder.decode(r.value, { stream: true });
            if (text) { last = text; await out.write(text); }
          }
          await f.dropAsync();
          if (!last.endsWith("\n")) await out.write("\n");
          return 0;
        }
        if (!a) { await out.write("Syntax: *unmount <path>\n"); return 1; }
        return report(unmount(a), { inval: "The path must be absolute, e.g. /tmp", noent: `Nothing is mounted at ${a}` });
      },
    };
  },
} satisfies ModuleDefinition;
