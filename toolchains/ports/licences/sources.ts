// What each recipe fetched, gathered into one list: /usr/share/doc/SOURCES.json, from which the page's build makes the
// Source code page (packages/desktop/source.ts, ADR 0111). Run by the licences recipe (build.sh beside this file), after every other recipe:
//
//   node toolchains/ports/licences/sources.ts <output.json>
//
// For each recipe along OSSYS_PORTS_PATH (the base's and each present component's; not `common` or `licences`):
//   - the archives it fetched: every SHA-256 its files name (build.sh, the scripts and lists beside it) that is the
//     SHA-256 of a file in the build's download cache (.cache/ports, its debian/, .cache/riscos/dl). Its address is
//     the one lib.sh noted when the recipe fetched it (.cache/ports/sources/<recipe>.tsv: fetch, fetch_file, or the
//     recipe's own `curl -o`), else the one the recipe's text names for that file (its simple NAME=value variables
//     filled in): a recipe built before fetches were noted needs no rebuild to be listed. A SHA-256 named with no such
//     file is listed apart (`unmatched`): one fetched only in a case not taken, or not an archive's;
//   - its licence: the line for it in its NOTICE's "Programs' licences, by recipe" (the base's NOTICE, or its
//     component's), which every recipe must have (this fails otherwise, so a new port cannot ship without one);
//   - its patches: the *.patch and *.diff files beside it;
//   - its component, with the repository and pinned commit components.json names.
// A .deb (Debian's binary packages, ossys-linux's) is listed as fetched but marked `binary`: its source is the Debian
// source package `debian` names. Nothing is fetched and nothing is written but the output.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";

const root = process.env.OSSYS_ROOT ?? process.cwd();
const ports = join(root, ".cache/ports");
const pinned = JSON.parse(readFileSync(join(root, "components.json"), "utf8")) as Record<string, { repository?: string; commit?: string | null; licence?: string } | string>;

// `--notes <dir>`: every SOURCE note under <dir> (the staged tree, .cache/ports/out) is given, as its last lines, where
// OSSys's recipe it names is kept: its component's repository and the commit components.json pins (ADR 0072), or the
// base's. Replaced each time, so a note its recipe wrote again gets them again; nothing else of it is touched.
const NOTES_MARK = "---- Where OSSys's recipe for this is kept";
if (process.argv[2] === "--notes") {
  const dir = process.argv[3]!;
  let n = 0;
  for (const f of existsSync(dir) ? walk(dir).filter((p) => basename(p) === "SOURCE") : []) {
    const text = readFileSync(f, "utf8"), at = text.indexOf(`\n${NOTES_MARK}`);
    const body = (at >= 0 ? text.slice(0, at) : text).replace(/\n*$/, "\n");
    const named = /components\/([a-z0-9-]+)\/ports\/([a-z0-9-]+)/.exec(body);
    const c = named ? pinned[named[1]!] : undefined;
    const where = named && typeof c === "object" && c?.repository
      ? `OSSys's recipe named above (components/${named[1]}/ports/${named[2]}), with its patches and files, is in the repository\n  ${c.repository}\nat the commit ${c.commit ?? "(not yet pinned: the base's own tree)"}, which the base's components.json pins for this image\n(/sys/components lists every component and commit).`
      : "OSSys's recipe for this (toolchains/ in the archive /usr/share/doc/ossys-source/ossys-ports.tar.xz) is in OSSys's\nbase repository, <repository URL> (the OSSys project's, https://github.com/ossyscloud), at the commit\n/sys/components names first; a release from 1.4 on is tagged v<version> there.";
    const next = `${body}\n${NOTES_MARK}\n${where}\n`;
    if (next !== text) { writeFileSync(f, next); n++; }
  }
  console.log(`sources: where the recipe is kept, added to ${n} SOURCE notes`);
  process.exit(0);
}
const output = process.argv[2];
if (!output) { console.error("usage: sources.ts <output.json> | --notes <dir>"); process.exit(2); }

/** Where downloads are kept: these directories' files (not their subdirectories). */
const CACHES = [ports, join(ports, "debian"), join(root, ".cache/riscos/dl")];
const SKIP = new Set(["common", "licences", "lib.sh", "ports.json"]);

interface Fetched { file: string; cache: string; url: string; sha256: string; size: number; noted: boolean; binary?: boolean; optional?: string; name: string; version: string }
interface Recipe { recipe: string; component: string; path: string; licence: string; fetched: Fetched[]; patches: string[]; unmatched: string[] }

// ---- The download cache, by SHA-256 (kept in .cache/ports/sources/.hashes.json by name, size and time).
const hashesFile = join(ports, "sources/.hashes.json");
const known = existsSync(hashesFile) ? JSON.parse(readFileSync(hashesFile, "utf8")) as Record<string, string> : {};
const fresh: Record<string, string> = {};
const bySha = new Map<string, string>();
const hashOf = (path: string) => new Promise<string>((resolve, reject) => {
  const h = createHash("sha256");
  createReadStream(path).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex"))).on("error", reject);
});
// (And the headers gles fetches one by one into .cache/ports/khronos-<commits>/.)
const singles = existsSync(ports) ? readdirSync(ports).filter((n) => n.startsWith("khronos-")).flatMap((n) => walk(join(ports, n))) : [];
for (const dir of [...CACHES, ""]) {
  if (dir && !existsSync(dir)) continue;
  for (const path of dir ? readdirSync(dir).sort().filter((n) => !n.startsWith(".")).map((n) => join(dir, n)) : singles.sort()) {
    const st = statSync(path);
    if (!st.isFile() || st.size === 0) continue;
    const key = `${relative(root, path)}\t${st.size}\t${Math.floor(st.mtimeMs)}`;
    const sha = known[key] ?? await hashOf(path);
    fresh[key] = sha;
    if (!bySha.has(sha)) bySha.set(sha, path);
  }
}
mkdirSync(dirname(hashesFile), { recursive: true });
writeFileSync(hashesFile, JSON.stringify(fresh));

// ---- The components, and each recipe's licence from its NOTICE.
const components: Record<string, { repository: string; commit: string | null; licence: string }> = {};
for (const [name, c] of Object.entries(pinned)) if (typeof c === "object" && c) components[name] = { repository: c.repository ?? "", commit: c.commit ?? null, licence: c.licence ?? "" };

/** A NOTICE's "Programs' licences, by recipe": recipe name to licence. */
function licencesIn(notice: string): Map<string, string> {
  const found = new Map<string, string>();
  if (!existsSync(notice)) return found;
  const lines = readFileSync(notice, "utf8").split("\n");
  let at = lines.findIndex((l) => l.trim() === "Programs' licences, by recipe");
  if (at < 0) return found;
  for (at++; at < lines.length; at++) {
    const m = /^ {4}(\S+) {2,}(\S.*)$/.exec(lines[at]!);
    if (m) found.set(m[1]!, m[2]!.trim());
    else if (/^\S/.test(lines[at]!) && found.size) break;
  }
  return found;
}

// ---- A recipe's text, with its simple variables filled in, and the addresses it names.
function textFiles(dir: string, depth = 0): string[] {
  const all: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name), st = statSync(path);
    if (st.isDirectory()) { if (depth < 3 && name !== "test" && name !== "node_modules") all.push(...textFiles(path, depth + 1)); continue; }
    if (st.size < 2_000_000 && /(^build\.sh$|\.(sh|lock|ts|py|txt|json|mk|in)$|^[a-z-]+$)/.test(name)) all.push(path);
  }
  return all;
}
function filled(text: string): string {
  const vars = new Map<string, string>();
  for (const m of text.matchAll(/(?:^|[\s;(])([A-Za-z_][A-Za-z0-9_]*)=("[^"$`\n]*"|'[^'\n]*'|[^\s"'$`;)]+)/gm)) {
    if (!vars.has(m[1]!)) vars.set(m[1]!, m[2]!.replace(/^["']|["']$/g, ""));
  }
  for (let round = 0; round < 3; round++) {
    for (const [k, v] of vars) text = text.replaceAll(`\${${k}}`, v).replace(new RegExp(`\\$${k}(?![A-Za-z0-9_])`, "g"), v);
  }
  return text;
}
const decoded = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/** A release's name and version, from its file's name, or its address where the name says too little. */
function release(file: string, url: string): { name: string; version: string } {
  if (/\.(h|txt|otf|ttf)$/.test(file) || /-LICENSE$/.test(file)) return { name: file, version: "" };
  const deb = /^(.+?)_([^_]+)\.debian\.tar\.\w+$/.exec(file);
  if (deb) return { name: `${deb[1]} (Debian's changes)`, version: deb[2]! };
  const dated = /^(.+?)-(\d{4}-\d{2}-\d{2})\.\w+$/.exec(file);
  if (dated) return { name: dated[1]!, version: dated[2]! };
  const stem = file.replace(/\.(orig\.)?(tar\.(gz|xz|bz2|zst)|tgz|tbz2|zip|tar|deb|whl|pem)$/i, "").replace(/\.orig$/, "").replace(/\.v(?=\d)/, "-");
  const repo = /github\.com\/[^/]+\/([^/]+)\//.exec(url)?.[1] ?? /codeberg\.org\/[^/]+\/([^/]+)\//.exec(url)?.[1] ?? "";
  if (/^v?\d/.test(stem) || /^[0-9a-f]{40}$/.test(stem)) return { name: repo || stem, version: stem.replace(/^v(?=\d)/, "") };
  const m = /^(.*?)[-_]v?(\d[\w.+~]*(?:-\d[\w.+~]*)?)(?:[-_.](?:src|source|stable|all|b2-nodocs|py3-none-any|py2\.py3-none-any|Source|data|sources))*$/.exec(stem)
    ?? /^([A-Za-z][A-Za-z-]*?)(\d[\w.]*)$/.exec(stem);
  return m ? { name: m[1]!, version: m[2]! } : { name: stem, version: "" };
}

// ---- Archives a recipe may use but nothing shipped is made from, by SHA-256: listed with what they are for, not as an
// upstream release (they have no address to fetch from). RISC OS Open's IOMD development source tree: since the
// ossys-riscos component's commit ee11c54 the add-on's licence texts are kept in its ports/riscos/notices, and the
// archive, put in .cache/riscos/dl by hand, gives only the 26-bit test programs of the personality's tests.
const OPTIONAL: Record<string, string> = {
  "2d40f7b082323f15951becb4f018f9c010a88bda07bd9ce40e0e97bbc658cfaf": "RISC OS Open's development source tree (IOMD), optional: used only for the 26-bit test programs of the personality's tests, put in the build's cache by hand; nothing in OSSys is made from it",
};

// ---- Each recipe.
const recipes: Recipe[] = [];
const missingLicence: string[] = [];
// (As lib.sh has it: unset, the base's recipes and every components/<name>/ports of this tree.)
const path = (process.env.OSSYS_PORTS_PATH || [join(root, "toolchains/ports"), ...readdirSync(join(root, "components")).sort().map((c) => join(root, "components", c, "ports"))].join(":")).split(":").filter(Boolean);
let debian: { snapshot: string; sources: { name: string; version: string; dsc: string }[] } | null = null;
for (const dir of path) {
  if (!existsSync(dir)) continue;
  const top = dirname(dir);
  const isBase = dir === join(root, "toolchains/ports");
  const component = isBase ? "ossys" : (() => { try { return (JSON.parse(readFileSync(join(top, "component.json"), "utf8")) as { name?: string }).name ?? basename(top); } catch { return basename(top); } })();
  const licences = licencesIn(join(isBase ? root : top, "NOTICE"));
  for (const recipe of readdirSync(dir).sort()) {
    const here = join(dir, recipe);
    if (SKIP.has(recipe) || !statSync(here).isDirectory() || !existsSync(join(here, "build.sh")) && !readdirSync(here).some((f) => f.endsWith(".sh"))) continue;
    if (recipes.some((r) => r.recipe === recipe)) continue; // (the first along the path is the one run)
    const files = textFiles(here);
    const texts = files.map((f) => ({ f, text: filled(readFileSync(f, "utf8")) }));
    const named = new Set<string>();
    for (const { text } of texts) for (const m of text.matchAll(/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/g)) named.add(m[0]);
    const urls: { url: string; f: string; line: number }[] = [];
    for (const { f, text } of texts) text.split("\n").forEach((l, i) => { for (const m of l.matchAll(/https?:\/\/[^\s"'`)<>|\\]+/g)) urls.push({ url: m[0].replace(/[.,;:]+$/, ""), f, line: i }); });
    const notes = new Map<string, string>();
    const notesFile = join(ports, "sources", `${recipe}.tsv`);
    if (existsSync(notesFile)) for (const line of readFileSync(notesFile, "utf8").split("\n")) {
      const [url, sha] = line.split("\t");
      if (url && sha) notes.set(sha, url);
    }
    const fetched: Fetched[] = [], unmatched: string[] = [];
    for (const sha of [...named].sort()) {
      const cached = bySha.get(sha);
      if (!cached) { unmatched.push(sha); continue; }
      const file = basename(cached);
      let url = notes.get(sha) ?? "";
      const noted = !!url;
      if (!url) {
        // (The address whose last part is the file's name; else the nearest to where the SHA-256 is named.)
        url = urls.find((u) => decoded(basename(u.url.split(/[?#]/)[0]!)) === file || basename(u.url.split(/[?#]/)[0]!) === file)?.url ?? "";
        if (!url) {
          const where = texts.flatMap(({ f, text }) => text.split("\n").map((l, i) => l.includes(sha) ? { f, i } : null).filter((x) => x !== null));
          let best: { url: string; d: number } | null = null;
          for (const w of where) for (const u of urls) {
            if (u.f !== w.f) continue;
            const d = Math.abs(u.line - w.i) + (u.line > w.i ? 0.5 : 0);
            if (d <= 6 && (!best || d < best.d)) best = { url: u.url, d };
          }
          url = best?.url ?? "";
        }
        if (!url) url = fromTemplate(texts, sha, file) ?? "";
      }
      fetched.push({ file, cache: relative(join(root, ".cache"), cached), url, sha256: sha, size: statSync(cached).size, noted, ...(file.endsWith(".deb") ? { binary: true } : {}), ...(OPTIONAL[sha] ? { optional: OPTIONAL[sha] } : {}), ...release(file, url) });
    }
    const patches = files.concat(walk(here)).filter((f, i, a) => /\.(patch|diff)$/.test(f) && a.indexOf(f) === i).map((f) => relative(here, f)).sort();
    const licence = licences.get(recipe) ?? "";
    if (!licence) missingLicence.push(`${component}: ${recipe}`);
    recipes.push({ recipe, component, path: relative(isBase ? root : top, here), licence, fetched, patches, unmatched });
    // (Debian's packages: the exact source of each, as the lock names it.)
    const lock = join(here, "packages.lock");
    if (existsSync(lock) && recipe === "linux-root") {
      const lines = readFileSync(lock, "utf8").split("\n");
      const snapshot = lines.find((l) => l.startsWith("snapshot "))?.split(" ")[1] ?? "";
      const seen = new Map<string, { name: string; version: string; dsc: string }>();
      for (const l of lines) {
        const w = l.split(" ");
        if (w.length >= 7 && !l.startsWith("#")) seen.set(w[6]!, { name: w[4]!, version: w[5]!, dsc: `https://snapshot.debian.org/archive/debian/${snapshot}/${w[6]}` });
      }
      debian = { snapshot, sources: [...seen.values()].sort((a, b) => a.name.localeCompare(b.name)) };
      // (Each .deb's address, from the same lines.)
      const debs = new Map(lines.map((l) => l.split(" ")).filter((w) => w.length >= 7).map((w) => [w[3]!, `https://snapshot.debian.org/archive/debian/${snapshot}/${w[2]}`]));
      for (const f of fetched) if (!f.url && debs.has(f.sha256)) f.url = debs.get(f.sha256)!;
    }
  }
}
/**
 * An address made from one the recipe writes with variables it does not set plainly: words of the line naming the
 * SHA-256 given to the names a `read -r` there takes them into (gles' headers); or a template whose directory is
 * plain and whose last part, its variables taken as anything, matches the file's name (`$tar.tar.gz`).
 */
function fromTemplate(texts: { f: string; text: string }[], sha: string, file: string): string | null {
  for (const { text } of texts) {
    const templates = [...text.matchAll(/https?:\/\/[^\s"'`)<>|\\]*\$[^\s"'`)<>|\\]*/g)].map((m) => m[0]);
    if (!templates.length) continue;
    const line = text.split("\n").find((l) => l.includes(sha));
    if (!line) continue;
    const words = line.replace(/["']/g, " ").trim().split(/\s+/);
    for (const r of text.matchAll(/read -r ([A-Za-z_][A-Za-z0-9_ ]*?) *<<</g)) {
      const names = r[1]!.split(/\s+/);
      const at = words.indexOf(sha), from = at - names.indexOf("sum") ;
      if (at < 0 || from < 0) continue;
      for (const t of templates) {
        const got = t.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (all, k: string) => names.includes(k) ? words[from + names.indexOf(k)] ?? all : all);
        if (!got.includes("$") && got.endsWith(`/${file}`)) return got;
      }
    }
    for (const t of templates) {
      const cut = t.lastIndexOf("/") + 1, head = t.slice(0, cut), tail = t.slice(cut);
      if (head.includes("$")) continue;
      const pattern = new RegExp(`^${tail.split(/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`);
      if (pattern.test(file)) return head + file;
    }
  }
  return null;
}
function walk(dir: string): string[] {
  const all: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) all.push(...walk(p)); else all.push(p);
  }
  return all;
}

// (An archive one recipe fetched and another only reads, as tmux reads ncurses': the address the first one gives.)
const addressOf = new Map(recipes.flatMap((r) => r.fetched.filter((f) => f.url).map((f) => [f.sha256, f.url] as const)));
for (const r of recipes) for (const f of r.fetched) if (!f.url && addressOf.has(f.sha256)) Object.assign(f, { url: addressOf.get(f.sha256)! }, release(f.file, addressOf.get(f.sha256)!));
if (missingLicence.length) {
  console.error(`sources: no licence for these recipes in their NOTICE's "Programs' licences, by recipe":\n  ${missingLicence.join("\n  ")}`);
  process.exit(1);
}
const list = { format: 1, components, recipes, debian };
writeFileSync(output, JSON.stringify(list, null, 1) + "\n");
const archives = recipes.reduce((n, r) => n + r.fetched.filter((f) => !f.binary && !f.optional).length, 0);
const unnoted = recipes.reduce((n, r) => n + r.fetched.filter((f) => !f.noted).length, 0);
const nourl = recipes.flatMap((r) => r.fetched.filter((f) => !f.url && !f.optional).map((f) => `${r.recipe}: ${f.file}`));
console.log(`sources: ${recipes.length} recipes, ${archives} archives (${unnoted} not yet noted by lib.sh, their addresses read from the recipes), ${recipes.reduce((n, r) => n + r.unmatched.length, 0)} SHA-256 named with no file in the cache${debian ? `, ${(debian as { sources: unknown[] }).sources.length} Debian source packages` : ""}`);
if (nourl.length) console.log(`sources: no address found for ${nourl.join(", ")}`);
