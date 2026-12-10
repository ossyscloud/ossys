// THIRD-PARTY-NOTICES.txt, served beside the page and beside the sandbox (packages/desktop/vite.config.ts,
// packages/sandbox/vite.config.ts): OSSys's own licence, then every work of others a bundle carries, each with its
// copyright and licence text. Made at build time from what the bundle was made of (the package each of its modules,
// workers' included, belongs to: a dependency's own LICENSE, or a NOTICE of one of our packages, such as
// packages/node's), so it cannot drift from what is shipped. The development servers serve one made from the packages
// the code depends on instead, which a build checks covers what it found. Nothing fetches the file: the About box
// (!Tasks' Info) names it. Node's own modules only: loaded by both Vite configurations, and this directory has no
// node_modules.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

export const NOTICES_FILE = "THIRD-PARTY-NOTICES.txt";

const repo = realpathSync(new URL("../..", import.meta.url).pathname);

interface Package { name: string; version: string; license: string }

function readPackage(dir: string): Package | null {
  try {
    const json = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Partial<Package>;
    return typeof json.name === "string" ? { name: json.name, version: String(json.version ?? ""), license: String(json.license ?? "") } : null;
  } catch { return null; }
}

const isThirdParty = (dir: string): boolean => dir.split(sep).includes("node_modules");

/** The package a module of a bundle belongs to: the nearest directory above it with a named package.json, never the repository's root. */
function packageOf(id: string): string | null {
  if (id.startsWith("\0")) return null;
  const file = id.split("?")[0]!;
  if (!file.startsWith("/")) return null;
  let dir: string;
  try { dir = dirname(realpathSync(file)); } catch { return null; }
  for (; dir !== repo && dir !== dirname(dir); dir = dirname(dir)) if (readPackage(dir)) return dir;
  return null;
}

/** A dependency's licence files (LICENSE, LICENCE, COPYING, NOTICE, with or without .md or .txt), or our package's NOTICE. */
function noticeFiles(dir: string): string[] {
  const names = readdirSync(dir).filter((n) => isThirdParty(dir) ? /^(?:licen[cs]e|copying|notice)(?:\.md|\.txt)?$/i.test(n) : n === "NOTICE");
  return names.sort().map((n) => join(dir, n));
}

/** The packages with something to say: every third-party one, and ours that have a NOTICE. */
function speaking(dirs: Iterable<string>): string[] {
  return [...new Set(dirs)].filter((d) => isThirdParty(d) || existsSync(join(d, "NOTICE"))).sort();
}

/** The packages a build's modules belong to (each a module's id, as a chunk's `moduleIds` gives it). */
export function packagesOfModules(ids: Iterable<string>): string[] {
  const dirs = new Set<string>();
  for (const id of ids) { const dir = packageOf(id); if (dir) dirs.add(dir); }
  return speaking(dirs);
}

/** For a development server: the packages `roots` (directories of the repository) depend on at run time, followed through their dependencies. */
export function packagesOfDependencies(roots: string[]): string[] {
  const seen = new Set<string>();
  const visit = (dir: string): void => {
    if (seen.has(dir)) return;
    seen.add(dir);
    let deps: Record<string, string> = {};
    try { deps = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {}; } catch { /* none */ }
    for (const name of Object.keys(deps)) {
      // (Where Node would find it: this package's node_modules, else one above it.)
      for (let at = dir; ; at = dirname(at)) {
        const there = join(at, "node_modules", name);
        if (existsSync(join(there, "package.json"))) { visit(realpathSync(there)); break; }
        if (at === dirname(at)) break;
      }
    }
  };
  for (const root of roots) visit(join(repo, root));
  return speaking(seen);
}

/** Packages a build found that the development server's list (`declared`) leaves out: the two must agree. */
export function missingFrom(declared: string[], found: string[]): string[] {
  const have = new Set(declared);
  return found.filter((d) => !have.has(d)).map((d) => relative(repo, d));
}

interface Output { type: string; moduleIds?: string[] }
interface Bundling { emitFile(file: object): unknown; error(message: string): never }
interface Server { middlewares: { use(path: string, f: (req: { url?: string }, res: { setHeader(n: string, v: string): void; end(s: string): void }, next: () => void) => void): void } }

/**
 * The Vite plugins for a configuration's notices: `plugin` for its own build (and its development server), `worker`
 * for its workers' builds (`worker.plugins`), whose modules it counts too. `what` names the code; `roots` are the
 * directories whose dependencies the development server's file is made from.
 */
export function noticesPlugins(what: string, roots: string[]) {
  const ids = new Set<string>();
  const collect = (bundle: Record<string, Output>): void => {
    for (const out of Object.values(bundle)) if (out.type === "chunk") for (const id of out.moduleIds ?? []) ids.add(id);
  };
  return {
    worker: () => [{ name: "ossys-notices-worker", apply: "build" as const, generateBundle(_options: unknown, bundle: Record<string, Output>) { collect(bundle); } }],
    plugin: {
      name: "ossys-notices",
      configureServer(server: Server) {
        server.middlewares.use(`/${NOTICES_FILE}`, (req, res, next) => {
          if (!/^\/?(?:\?.*)?$/.test(req.url ?? "")) return next();
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache");
          res.end(noticesText(what, packagesOfDependencies(roots)));
        });
      },
      // (Before the service worker's plugin, which lists the build's files: so the notices are among them.)
      generateBundle(this: Bundling, _options: unknown, bundle: Record<string, Output>) {
        collect(bundle);
        const found = packagesOfModules(ids);
        const missing = missingFrom(packagesOfDependencies(roots), found);
        if (missing.length) this.error(`${NOTICES_FILE}: the development server's list (dependencies of ${roots.join(", ")}) leaves out ${missing.join(", ")}`);
        this.emitFile({ type: "asset", fileName: NOTICES_FILE, source: noticesText(what, found) });
      },
    },
  };
}

/** The file's text: `what` names the code it is for ("the page", "the sandbox"). */
export function noticesText(what: string, dirs: string[]): string {
  const rule = "=".repeat(78);
  const entries = dirs.map((dir) => {
    const pkg = readPackage(dir)!;
    const files = noticeFiles(dir);
    if (files.length === 0) throw new Error(`${pkg.name} is in the build but has no licence file to give in ${NOTICES_FILE}`);
    const title = isThirdParty(dir) ? `${pkg.name} ${pkg.version}${pkg.license ? ` (${pkg.license})` : ""}` : `${relative(repo, dir)} (parts of it are others' work)`;
    return { title, text: files.map((f) => readFileSync(f, "utf8").trimEnd()).join("\n\n") };
  });
  return [
    `Notices for the code of ${what} of OSSys (${NOTICES_FILE})`,
    "",
    "OSSys is under the BSD 3-Clause licence, below. The code served here also carries the works of others",
    "listed next, each under its own licence, whose text follows.",
    "",
    ...entries.map((e) => `  ${e.title}`),
    "",
    "The programs in OSSys's system image carry their own notices in its /usr/share/doc (/usr/share/doc/LICENCES",
    "lists them).",
    "",
    rule, "OSSys", rule, "", readFileSync(join(repo, "LICENSE"), "utf8").trimEnd(), "",
    ...entries.flatMap((e) => [rule, e.title, rule, "", e.text, ""]),
  ].join("\n");
}
