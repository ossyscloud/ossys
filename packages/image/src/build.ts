// The image builder: turns a set of files into the read-only system image.
//
//   manifest.json   every path, with its content hash, size and mode; and every symbolic link,
//                   with what it holds (format 2)
//   blobs/<sha256>  file contents, named by hash, so they can be cached for ever; a large one that
//                   gzip makes smaller is kept as blobs/<sha256>.gzip instead, its entry saying so
//                   (`packed`: its size so; format 3), and the hash is still of the contents
//   bundles         for each directory named to the builder, one blob holding every small file under
//                   it, each distinct content once, in path order (format 4): the first file opened
//                   there brings the rest in one request. Each such file says so (`bundle`), and keeps
//                   its own hash, so a reader that knows no bundles is not misled.
//   pieces          (format 5) a large directory's part of the
//                   list is a piece of its own, a blob of JSON named by its hash, which the list above it
//                   names with that hash; manifest.json holds only the top of the tree, and a piece is
//                   fetched the first time something in its directory is looked for. A piece may name
//                   pieces of its own. manifest.json's `whole` says what the whole image holds.
//   built           (format 5, optional) when the image was built, seconds since 1970: every file's time
//   along           (format 5, optional) start lists: for a program (by the first 16 hex digits of its hash), a
//                   blob of JSON naming the small blobs it reads as it starts (files', bundles', pieces'), which a
//                   reader fetches side by side when the program itself is not kept (packages/abi/src/image.ts)
//
// A system update is a new manifest; unchanged files keep their blobs. The output is
// deterministic: the same inputs give the same bytes.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { bundleMembers } from "../../abi/src/bundle.ts";

/** `packed`: the blob is served gzipped, as blobs/<hash>.gzip, of this many bytes. `bundle`: fetched with that directory's bundle. */
export interface ImageFile { hash: string; size: number; mode: number; packed?: number; bundle?: string }

/** The blob of a bundle (see ImageManifest's `bundles`). */
export interface ImageBundle { hash: string; size: number; packed?: number }

/** Files of this size or less go into their directory's bundle; larger ones are fetched alone, as they would be. */
export const BUNDLE_UP_TO = 256 * 1024;

/** Blobs of this size or more are kept gzipped when that takes a tenth or more off. */
export const PACK_FROM = 64 * 1024;

/**
 * A directory whose subtree holds this many entries or more (files, links and directories, not
 * counting those in pieces below it) is a piece of its own, unless boot reads there (see buildImage's
 * `kept`).
 */
export const PIECE_FROM = 128;

/** A subtree of more than this many entries is not one piece: its large directories are pieces of their own first (a bundle's directory is never split). */
export const PIECE_UP_TO = 2048;

/** The blob of a piece (see the header). `group`, `mode`: a group's directory (see ImageGroup). */
export interface ImagePiece { hash: string; size: number; packed?: number; group?: string; mode?: number }

/**
 * A directory of the image that is a group's: root's, in that group (by its name, as the
 * sign-in gate's admin made it), with this mode (0750 if none; read-only all the same). It is always a
 * piece of its own, and the gate gives that piece, and every blob only it names, to the group's members alone.
 */
export interface ImageGroup { group: string; mode?: number }

/**
 * What the gate reads to know which blobs are a group's: each blob's hash (whether served
 * as blobs/<hash> or blobs/<hash>.gzip) and the groups whose members may have it. A blob the rest of the
 * image names too is not listed: anyone may have it.
 */
export interface ImageGroupMap { format: 1; blobs: Record<string, string[]> }

/** What a list holds: manifest.json (all of it, before format 5), or a piece (its own directory's part). */
export interface ImageList {
  /** Paths relative to the image root, sorted. Directories are implied by the paths. */
  files: Record<string, ImageFile>;
  /** Symbolic links: each path, and the target it holds (relative to its directory, or absolute in the image). */
  links: Record<string, string>;
  /** Bundles, by the directory they hold (a path relative to the image root): see the header. */
  bundles: Record<string, ImageBundle>;
  /** Pieces directly below this list, by their directory. */
  pieces: Record<string, ImagePiece>;
}

export interface ImageManifest extends ImageList {
  format: 5;
  /** The whole image's entries (files and links) and the bytes in its files, for statfs. */
  whole: { entries: number; bytes: number };
  /** When it was built (seconds since 1970), if the builder was told. */
  built?: number;
  /** Start lists: by the first 16 hex digits of a program's hash, the hash of its list's blob. */
  along?: Record<string, string>;
}

/** A start list's blobs are only those of this size or less, and this many bytes in all at most (ImageStore's AHEAD_*). */
export const ALONG_UP_TO = 256 * 1024;
export const ALONG_BYTES = 16 << 20;

/**
 * `built`: the image's time (seconds since 1970). `along`: start lists, by the path of the program (or script) each is
 * for, each a list of what it reads as it starts, in order: a file's path (its bundle's blob if it is in one), "dir/*"
 * for a bundle, "dir/" for a piece. What the image does not hold, a group's, a blob larger than ALONG_UP_TO, a piece the
 * program is inside (read before it) and anything past ALONG_BYTES are left out; a program inside a group's directory
 * has no list.
 */
export interface ImageExtras { built?: number; along?: Readonly<Record<string, readonly string[]>> }

/** A piece's blob: its directory, and its part of the list (every path in it is under that directory). */
export interface ImagePieceList extends ImageList { format: 5; piece: string }

/** What buildImage returns: the whole image as one list (every file, link and bundle, and every piece at any depth), which manifest.json and the pieces share out; and the groups' blobs. */
export type BuiltImage = ImageManifest & { groupMap: ImageGroupMap };

/** A file, or a symbolic link (`link`: its target). */
export type ImageInput = { path: string; data: Uint8Array; mode: number } | { path: string; link: string };

/** How many links one path may lead through, as FileSwitch allows. */
const MAX_LINKS = 40;

/**
 * Where `target`, held by a link at `at`, leads in the image: a path (no leading "/"), or null if
 * it leads out of the image or to nothing in it. Links on the way are followed.
 */
export function resolveIn(at: string, target: string, files: ReadonlySet<string>, dirs: ReadonlySet<string>, links: Readonly<Record<string, string>>): string | null {
  let parts = [...(target.startsWith("/") ? [] : at.split("/").slice(0, -1)), ...target.split("/")];
  for (let hops = 0; hops <= MAX_LINKS; hops++) {
    const out: string[] = [];
    let i = 0;
    let followed = false;
    for (; i < parts.length; i++) {
      const p = parts[i]!;
      if (p === "" || p === ".") continue;
      if (p === "..") { out.pop(); continue; }
      out.push(p);
      const here = out.join("/");
      const link = links[here];
      if (link !== undefined) {
        // Follow it, and walk what is left from where it leads.
        parts = [...(link.startsWith("/") ? [] : out.slice(0, -1)), ...link.split("/"), ...parts.slice(i + 1)];
        followed = true;
        break;
      }
      const last = parts.slice(i + 1).every((q) => q === "" || q === ".");
      if (!dirs.has(here) && !(last && files.has(here))) return null;
    }
    if (!followed) return out.join("/");
  }
  return null;
}

/** Collects every file under `dir` as image inputs, placed under `prefix`. */
export function collect(dir: string, prefix = "", mode?: number): ImageInput[] {
  const out: ImageInput[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const path = prefix ? `${prefix}/${name}` : name;
    const st = lstatSync(full);
    // (Python's caches of compiled files are made by running an app's code outside OSSys: not part of it.)
    if (name === "__pycache__") continue;
    if (st.isSymbolicLink()) out.push({ path, link: readlinkSync(full, "utf8") });
    else if (st.isDirectory()) out.push(...collect(full, path, mode));
    else if (st.isFile() && name !== ".gitkeep") out.push({ path, data: readFileSync(full), mode: mode ?? (st.mode & 0o111 ? 0o755 : 0o644) });
  }
  return out;
}

/**
 * Writes a blob (whole or not at all: by a new name, then renamed) unless the last build left it,
 * and says how large it is packed, if it is. A blob is only ever written under its own hash, so
 * one already there is kept: a large compiler is gzipped once, not at every build. `pack` false: never packed (a start
 * list, which `along` names by its hash alone, so that its reader fetches `blobs/<hash>` whatever its size).
 */
function writeBlob(dir: string, hash: string, data: Uint8Array, pack = true): number | undefined {
  const put = (name: string, bytes: Uint8Array) => {
    writeFileSync(join(dir, `${name}.part`), bytes);
    renameSync(join(dir, `${name}.part`), join(dir, name));
  };
  if (pack && existsSync(join(dir, `${hash}.gzip`))) return statSync(join(dir, `${hash}.gzip`)).size;
  if (existsSync(join(dir, hash))) return undefined;
  if (pack && data.length >= PACK_FROM) {
    const packed = gzipSync(data, { level: 9 });
    if (packed.length <= data.length * 0.9) {
      put(`${hash}.gzip`, packed);
      return packed.length;
    }
  }
  put(hash, data);
  return undefined;
}

/** How a list is split into pieces (see PIECE_FROM): defaults for the system image, smaller for tests. */
export interface PieceRules {
  from?: number;
  upTo?: number;
  /** Directories that are each a piece of their own whatever their size or what they hold (an icon set: its !Sprites is read only when it is chosen). */
  alone?: readonly string[];
  /**
   * Directories whose applications nothing reads until a viewer shows them (a personality's, which the Filer sets up
   * when it first lists their directory): a directory below one may be a piece although it holds applications.
   */
  viewed?: readonly string[];
}

/**
 * Which directories are pieces: bottom-up, a directory whose subtree is at least `from` entries
 * (counting each piece below as one directory) is one, whole if it is no more than `upTo`. Never
 * the root, a directory inside a bundle's (a bundle is read from one list), an application's
 * directory (a name starting with "!": the Filer reads its !Boot, !Run and !Sprites at every boot)
 * or a directory above one (below a directory `rules.viewed` names, only the application's own), nor what `kept`
 * names, inside it or above it. (A group's directory is a piece whatever: an application's own among them, which a
 * non-member never sees and a member's Filer reads through its piece.)
 */
function choosePieces(paths: readonly string[], bundles: readonly string[], kept: readonly string[], rules: PieceRules, forced: ReadonlySet<string> = new Set(), groupDirs: ReadonlySet<string> = new Set()): string[] {
  const from = rules.from ?? PIECE_FROM;
  const upTo = rules.upTo ?? PIECE_UP_TO;
  const subdirs = new Map<string, Set<string>>();
  const direct = new Map<string, number>();
  for (const path of paths) {
    const parts = path.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      const dir = parts.slice(0, i).join("/");
      let set = subdirs.get(dir);
      if (!set) subdirs.set(dir, (set = new Set()));
      set.add(parts.slice(0, i + 1).join("/"));
    }
    const dir = parts.slice(0, -1).join("/");
    direct.set(dir, (direct.get(dir) ?? 0) + 1);
  }
  const whole = new Map<string, number>();
  const count = (dir: string): number => {
    let n = direct.get(dir) ?? 0;
    // (A group's directory counts as one entry in those around it: it is a piece of its own whatever, and hidden from
    // those outside the group, who would otherwise find the piece above it, made only for it, empty.)
    for (const sub of subdirs.get(dir) ?? []) { const inside = count(sub); n += 1 + (groupDirs.has(sub) ? 0 : inside); }
    whole.set(dir, n);
    return n;
  };
  count("");
  const stays = new Set<string>([""]);
  const above = (dir: string) => { const parts = dir.split("/"); for (let i = 0; i <= parts.length; i++) stays.add(parts.slice(0, i).join("/")); };
  // (Below a directory of `viewed`, an application stays in the list it is in, but the directories above it may be pieces.)
  const viewedRoot = (dir: string) => rules.viewed?.find((v) => dir.startsWith(`${v}/`));
  for (const dir of subdirs.keys()) for (const sub of subdirs.get(dir)!) {
    if (kept.some((k) => sub === k || sub.startsWith(`${k}/`))) above(sub);
    else if (sub.slice(sub.lastIndexOf("/") + 1).startsWith("!")) { const root = viewedRoot(sub); if (root === undefined) above(sub); else { stays.add(sub); above(root); } }
  }
  for (const k of kept) above(k);
  const may = (dir: string) => !stays.has(dir) && !bundles.some((b) => dir.startsWith(`${b}/`));
  // (A group's directory is a piece whatever its size; buildImage has checked it may be one.)
  const pieces: string[] = [];
  const visit = (dir: string): number => {
    const all = whole.get(dir)!;
    // (Not whole, though, around a directory that must be a piece of its own.)
    const holdsForced = [...forced].some((d) => d !== dir && (dir === "" || d.startsWith(`${dir}/`)));
    if ((may(dir) && all >= from || forced.has(dir)) && (all <= upTo || bundles.includes(dir)) && !holdsForced) { pieces.push(dir); return 0; }
    let n = direct.get(dir) ?? 0;
    for (const sub of [...(subdirs.get(dir) ?? [])].sort()) n += 1 + visit(sub);
    if (may(dir) && n >= from || forced.has(dir)) { pieces.push(dir); return 0; }
    return n;
  };
  visit("");
  return pieces;
}

/**
 * `bundles`: directories (relative to the image root) whose small files are fetched together; one
 * not in the image is passed over, and a directory inside another named one belongs to the outer.
 * `kept`: directories boot reads, which stay in manifest.json (with what is in them and above them).
 */
export function buildImage(inputs: ImageInput[], outDir: string, bundles: readonly string[] = [], kept: readonly string[] = [], rules: PieceRules = {}, groups: Readonly<Record<string, ImageGroup>> = {}, extras: ImageExtras = {}): BuiltImage {
  const files: Record<string, ImageFile> = {};
  const links: Record<string, string> = {};
  const blobs = join(outDir, "blobs");
  // (The last build's manifest and blobs stay until this one's manifest takes the place of its, so that a page
  // served meanwhile, or after a build that failed, finds a whole image; then the blobs not wanted go. Unless they
  // were written by a builder that kept every blob as it is, before blobs/FORMAT: then all go.)
  const mark = join(blobs, "FORMAT");
  if (!existsSync(mark) || readFileSync(mark, "utf8") !== "3\n") rmSync(outDir, { recursive: true, force: true });
  mkdirSync(blobs, { recursive: true });
  writeFileSync(mark, "3\n");
  const written = new Map<string, number | undefined>();
  const contents = new Map<string, Uint8Array>(); // (the small ones, for the bundles)
  for (const input of [...inputs].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (!/^[^/]+(\/[^/]+)*$/.test(input.path) || input.path.split("/").some((p) => p === "." || p === "..")) {
      throw new Error(`image: bad path '${input.path}'`);
    }
    if (files[input.path] || links[input.path] !== undefined) throw new Error(`image: '${input.path}' is included twice`);
    if ("link" in input) {
      if (input.link === "") throw new Error(`image: the link '${input.path}' is empty`);
      links[input.path] = input.link;
      continue;
    }
    const hash = createHash("sha256").update(input.data).digest("hex");
    if (input.data.length <= BUNDLE_UP_TO) contents.set(hash, input.data);
    if (!written.has(hash)) written.set(hash, writeBlob(blobs, hash, input.data));
    const packed = written.get(hash);
    files[input.path] = { hash, size: input.data.length, mode: input.mode, ...(packed === undefined ? {} : { packed }) };
  }
  const bundled: Record<string, ImageBundle> = {};
  const roots = [...bundles].sort((a, b) => a.length - b.length);
  for (const [path, file] of Object.entries(files)) {
    if (file.size > BUNDLE_UP_TO) continue;
    const root = roots.find((r) => path.startsWith(`${r}/`));
    if (root !== undefined) file.bundle = root;
  }
  for (const root of [...new Set(Object.values(files).map((f) => f.bundle).filter((b) => b !== undefined))].sort()) {
    const data = new Uint8Array(bundleMembers(files, root).reduce((n, [, size]) => n + size, 0));
    let at = 0;
    for (const [hash, size] of bundleMembers(files, root)) { data.set(contents.get(hash)!, at); at += size; }
    const hash = createHash("sha256").update(data).digest("hex");
    if (!written.has(hash)) written.set(hash, writeBlob(blobs, hash, data));
    const packed = written.get(hash);
    bundled[root] = { hash, size: data.length, ...(packed === undefined ? {} : { packed }) };
  }
  // The pieces, the deepest first: each list is written once the pieces below it have their hashes.
  const all = [...Object.keys(files), ...Object.keys(links)];
  checkGroups(groups, all, Object.keys(bundled), kept);
  const pieceDirs = choosePieces(all, Object.keys(bundled), kept, rules, new Set([...Object.keys(groups), ...(rules.alone ?? [])]), new Set(Object.keys(groups)));
  const pieces: Record<string, ImagePiece> = {};
  const innermost = (path: string) => { let best = ""; for (const dir of pieceDirs) if (path.startsWith(`${dir}/`) && dir.length > best.length) best = dir; return best; };
  const lists = new Map<string, ImageList>([["", { files: {}, links: {}, bundles: {}, pieces: {} }], ...pieceDirs.map((d) => [d, { files: {}, links: {}, bundles: {}, pieces: {} }] as [string, ImageList])]);
  for (const path of Object.keys(files)) lists.get(innermost(path))!.files[path] = files[path]!;
  for (const path of Object.keys(links)) lists.get(innermost(path))!.links[path] = links[path]!;
  for (const dir of Object.keys(bundled)) lists.get(pieceDirs.includes(dir) ? dir : innermost(dir))!.bundles[dir] = bundled[dir]!;
  for (const dir of [...pieceDirs].sort((a, b) => b.split("/").length - a.split("/").length || (a < b ? -1 : 1))) {
    const list = lists.get(dir)!;
    const piece: ImagePieceList = { format: 5, piece: dir, ...list, pieces: sortedKeys(list.pieces) };
    const data = new TextEncoder().encode(JSON.stringify(piece));
    const hash = createHash("sha256").update(data).digest("hex");
    if (!written.has(hash)) written.set(hash, writeBlob(blobs, hash, data));
    const packed = written.get(hash);
    const group = groups[dir] ? { group: groups[dir].group, mode: groups[dir].mode ?? 0o750 } : {};
    pieces[dir] = lists.get(innermost(dir))!.pieces[dir] = { hash, size: data.length, ...(packed === undefined ? {} : { packed }), ...group };
  }
  const groupMap = groupBlobs(groups, files, bundled, pieces);
  const along = startLists(extras.along ?? {}, files, links, bundled, pieces, groups, (data) => {
    const hash = createHash("sha256").update(data).digest("hex");
    if (!written.has(hash)) written.set(hash, writeBlob(blobs, hash, data, false));
    return hash;
  });
  // Every link must lead to a file or directory in the image: not into /home, /tmp, /dev or /proc,
  // which other filing systems hold, and not to nothing.
  const names = new Set(Object.keys(files));
  const dirs = new Set<string>([""]);
  for (const path of [...names, ...Object.keys(links)]) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  for (const path of names) if (dirs.has(path)) throw new Error(`image: '${path}' is a file and has things in it`);
  for (const [path, target] of Object.entries(links)) {
    if (dirs.has(path)) throw new Error(`image: the link '${path}' has things in it`);
    if (resolveIn(path, target, names, dirs, links) === null) throw new Error(`image: the link '${path}' -> '${target}' does not lead to anything in the image`);
  }
  const whole = { entries: all.length, bytes: Object.values(files).reduce((n, f) => n + f.size, 0) };
  const top = lists.get("")!;
  const later = { ...(extras.built !== undefined ? { built: extras.built } : {}), ...(Object.keys(along).length ? { along: sortedKeys(along) } : {}) };
  const manifest: ImageManifest = { format: 5, whole, ...top, pieces: sortedKeys(top.pieces), ...later };
  writeFileSync(join(outDir, "manifest.json.part"), `${JSON.stringify(manifest)}\n`);
  renameSync(join(outDir, "manifest.json.part"), join(outDir, "manifest.json"));
  const wanted = new Set(["FORMAT", ...[...written].map(([hash, packed]) => (packed === undefined ? hash : `${hash}.gzip`))]);
  for (const name of readdirSync(blobs)) if (!wanted.has(name)) unlinkSync(join(blobs, name));
  return { format: 5, whole, files, links, bundles: bundled, pieces: sortedKeys(pieces), ...later, groupMap };
}

/**
 * A group's directory must be a directory of the image that may be a piece of its own, and none inside another's or a bundle's.
 * (It may be an application's directory itself, which then only the group's members see and set up, but nothing inside one.)
 */
function checkGroups(groups: Readonly<Record<string, ImageGroup>>, paths: readonly string[], bundles: readonly string[], kept: readonly string[]): void {
  const under = (path: string, dir: string) => path.startsWith(`${dir}/`);
  for (const [dir, g] of Object.entries(groups)) {
    const why = !/^[a-z][a-z0-9_-]{0,31}$/.test(g.group) ? `'${g.group}' is not a group's name`
      : g.mode !== undefined && (!Number.isInteger(g.mode) || g.mode < 0 || g.mode > 0o7777) ? "its mode is not one"
      : (dir === "usr/systems" || under(dir, "usr/systems")) && dir !== `usr/systems/${g.group}` ? `/usr/systems holds one directory a group, named as it (usr/systems/${g.group})`
      : !paths.some((p) => under(p, dir)) ? "it is not a directory of the image, or is empty"
      : dir.split("/").slice(0, -1).some((p) => p.startsWith("!")) || kept.some((k) => dir === k || under(dir, k) || under(k, dir)) ? "boot reads there (inside an application's directory, or one boot keeps)"
      : bundles.some((b) => under(dir, b) || b === dir) ? "it is inside a bundle's directory (or is one), whose blob is not the group's"
      : Object.keys(groups).some((other) => other !== dir && (under(dir, other) || under(other, dir))) ? "another group's directory is inside it or around it"
      : "";
    if (why) throw new Error(`image: the group directory '${dir}' cannot be: ${why}`);
  }
}

/**
 * The gate's map: every blob a group's directory names (its piece, the pieces in it, its files'
 * blobs and its bundles'), less those anything outside every group's directory names too.
 */
function groupBlobs(groups: Readonly<Record<string, ImageGroup>>, files: Record<string, ImageFile>, bundles: Record<string, ImageBundle>, pieces: Record<string, ImagePiece>): ImageGroupMap {
  const owner = (path: string) => Object.keys(groups).find((dir) => path === dir || path.startsWith(`${dir}/`));
  const named = new Map<string, Set<string>>();
  const open = new Set<string>();
  const note = (path: string, hash: string) => {
    const dir = owner(path);
    if (dir === undefined) { open.add(hash); return; }
    let set = named.get(hash);
    if (!set) named.set(hash, (set = new Set()));
    set.add(groups[dir]!.group);
  };
  for (const [path, f] of Object.entries(files)) note(path, f.hash);
  for (const [dir, b] of Object.entries(bundles)) note(dir, b.hash);
  for (const [dir, p] of Object.entries(pieces)) note(dir, p.hash);
  const blobs: Record<string, string[]> = {};
  for (const [hash, set] of [...named].sort(([a], [b]) => (a < b ? -1 : 1))) if (!open.has(hash)) blobs[hash] = [...set].sort();
  return { format: 1, blobs };
}

/**
 * The start lists' blobs (see ImageExtras), each written by `put`, which gives its hash: by the first 16 hex digits of
 * the program's hash, the list's. (Two programs alike share one list: the first one's.)
 */
function startLists(lists: Readonly<Record<string, readonly string[]>>, files: Record<string, ImageFile>, links: Record<string, string>, bundles: Record<string, ImageBundle>, pieces: Record<string, ImagePiece>, groups: Readonly<Record<string, ImageGroup>>, put: (data: Uint8Array) => string): Record<string, string> {
  const inGroup = (path: string) => Object.keys(groups).some((dir) => path === dir || path.startsWith(`${dir}/`));
  const out: Record<string, string> = {};
  for (const [program, entries] of Object.entries(lists).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const own = files[program];
    if (!own || inGroup(program) || out[own.hash.slice(0, 16)]) continue;
    const seen = new Set<string>([own.hash]);
    const blobs: StartListEntry[] = [];
    let bytes = 0;
    for (const entry of entries) {
      let ref: { hash: string; size: number; packed?: number } | undefined;
      if (entry.endsWith("/*")) ref = bundles[entry.slice(0, -2)];
      else if (entry.endsWith("/")) { const dir = entry.slice(0, -1); ref = program.startsWith(entry) ? undefined : pieces[dir]; }
      else if (links[entry] === undefined) { const f = files[entry]; ref = f?.bundle !== undefined ? bundles[f.bundle] : f; }
      const at = entry.replace(/\/\*?$/, "");
      if (!ref || inGroup(at) || ref.size > ALONG_UP_TO || seen.has(ref.hash)) continue;
      if (bytes + ref.size > ALONG_BYTES) break;
      bytes += ref.size;
      seen.add(ref.hash);
      blobs.push(ref.packed === undefined ? [ref.hash, ref.size] : [ref.hash, ref.size, ref.packed]);
    }
    if (blobs.length) out[own.hash.slice(0, 16)] = put(new TextEncoder().encode(JSON.stringify({ format: 1, blobs })));
  }
  return out;
}
type StartListEntry = [string, number] | [string, number, number];

/** The same record with its keys in order (so the bytes written do not depend on the order pieces were made in). */
function sortedKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
