// The components: the parts of OSSys kept in repositories of their own, each under its own licence, that
// the base builds with. The root `components.json` names each one (its repository, the commit it is pinned at, its
// licence, whether the base needs it, the components it builds on); each component's own `component.json` says what it
// holds: its recipes in build order, its applications, the image's directories fetched together (bundles), its icon
// sets and its tests. Read by `pnpm components` and `pnpm ports` (scripts/components.ts) and by the image builder (cli.ts).
//
// Where a component is: a directory named by OSSYS_COMPONENT_<NAME> (its name in capitals, "-" as "_") if set, a local
// checkout used in place of the pin; else, while its entry has no commit, its `path` in this tree (components/<name>);
// else .cache/components/<name>, where `pnpm components fetch` puts the pinned commit.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** An entry of the root components.json. */
export interface ComponentEntry {
  repository: string;
  /** The pinned commit; null while the component lives in this tree. */
  commit: string | null;
  licence: string;
  required: boolean;
  /** The components it builds on ("ossys" is the base, always there). */
  needs: string[];
  /** While it is in this tree: its directory, relative to the base's root. */
  path?: string;
}

/** A component's own component.json. */
export interface ComponentManifest {
  name: string;
  licence: string;
  required: boolean;
  needs: string[];
  /** Its recipes in build order: a name runs ports/<name>/build.sh, "name/script.sh" that script. */
  ports: string[];
  /** Its applications, as their paths under /apps (e.g. "Games/!Doom"), each a directory of its apps/. */
  apps: string[];
  /**
   * A file of the ports' output (.cache/ports/out) its applications stand on (`apps-need`), for a component whose recipe
   * is built only when asked for: while the file is not there the image has none of its applications, so nothing claims
   * a file type for a program that is absent. Or, for a component that holds several such programs, an object naming
   * the file each application stands on (`{ "Graphics/!Inkscape": "apps/Graphics/!Inkscape/bin/inkscape" }`): an
   * application it does not name stands on nothing and is always in the image.
   */
  appsNeed?: string | Record<string, string>;
  /** Directories of the image whose small files are fetched together. */
  bundles: string[];
  /** Icon sets: directories <name>/ holding !Sprites (and doc/), as /usr/iconsets/<name>. */
  iconsets: string[];
  /** Directories of the image whose applications the Filer sets up only when a viewer shows them (the directories in them may be pieces). */
  viewed: string[];
  /**
   * Directories of the image that are a group's (as OSSYS_IMAGE_GROUPS declares them), by their path in the image:
   * the group, where a recipe staged their files (`from`, relative to .cache/ports, never under its out/), and their
   * mode. One whose `from` is absent or empty is left out of the image: its recipe staged nothing this time.
   */
  imageGroups: Record<string, ComponentImageGroup>;
  /**
   * Its tests, relative to its directory: its own (tests/*.test.ts, tests/*.spec.ts) and its recipes' (ports/<name>/test/run.ts).
   * (The file may also hold `tested-with`, the base commit they last passed against: `pnpm components check <name> --record`.)
   */
  tests: string[];
}

/** A component's directory of the image for a group. */
export interface ComponentImageGroup {
  group: string; from: string; mode?: string;
  /** Paths in it (a directory's ending in "/") whose contents may be anyone's, such as licence texts the rest of the image carries too: a release does not require them to be the group's alone. */
  public?: string[];
}

export interface Component {
  name: string;
  entry: ComponentEntry;
  /** Where it is, if it is there (absolute), else null. */
  dir: string | null;
  /** Where it was looked for. */
  wanted: string;
  /** How it was found: the pin's place, this tree, or a local override. */
  source: "tree" | "pin" | "override";
  manifest: ComponentManifest | null;
}

/**
 * The components whose tests a run of the base's Vitest and Playwright takes in (`components/<name>/tests`, beside the
 * base's own): every component that is there, or, when OSSYS_COMPONENT_TESTS is set, only those it names (separated by
 * spaces or commas; empty: none). `pnpm check` names the components whose files changed, `pnpm components check <name>`
 * the one, and `pnpm check:full` sets OSSYS_FULL, which takes them all. Each with the directory of its tests.
 */
export function componentTests(repo: string, env: NodeJS.ProcessEnv = process.env): { name: string; dir: string }[] {
  const named = env.OSSYS_FULL || env.OSSYS_COMPONENT_TESTS === undefined ? null : env.OSSYS_COMPONENT_TESTS.split(/[\s,]+/).filter(Boolean);
  // (A required component's absence is not this function's business: the base's own tests run without it.)
  return readComponents(repo, env, false)
    .filter((c) => c.dir && existsSync(join(c.dir, "tests")) && (!named || named.includes(c.name)))
    .map((c) => ({ name: c.name, dir: join(c.dir!, "tests") }));
}

/** The base's own recipe list (toolchains/ports/ports.json): `ports` first, then the components', then `last`. */
export interface BasePorts { ports: string[]; last: string[] }

export const overrideVariable = (name: string): string => `OSSYS_COMPONENT_${name.toUpperCase().replace(/-/g, "_")}`;

/** The entries of components.json, in the file's order (keys starting with "$" are comments). */
export function readEntries(repo: string): [string, ComponentEntry][] {
  const file = join(repo, "components.json");
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const all = (parsed.components && typeof parsed.components === "object" ? parsed.components : parsed) as Record<string, ComponentEntry>;
  return Object.entries(all).filter(([name]) => !name.startsWith("$"));
}

/**
 * Every component with where it is and what it holds, in build order: each after the components it needs, otherwise in
 * components.json's order. Throws if a required component is absent, if a component needs one that is absent or
 * unknown, or if the needs go round in a circle. With `strict` false, an absent component is only reported as absent
 * (dir null), whether required or needed by another.
 */
export function readComponents(repo: string, env: NodeJS.ProcessEnv = process.env, strict = true): Component[] {
  const found: Component[] = readEntries(repo).map(([name, entry]) => {
    const override = env[overrideVariable(name)];
    const source = override ? "override" : entry.commit ? "pin" : "tree";
    const wanted = override ? resolve(repo, override) : entry.commit ? join(repo, ".cache/components", name) : join(repo, entry.path ?? join("components", name));
    const there = existsSync(join(wanted, "component.json"));
    const manifest = there ? readManifest(wanted) : null;
    if (manifest && manifest.name !== name) throw new Error(`components: ${wanted}/component.json names itself ${manifest.name}, not ${name}`);
    return { name, entry, dir: there ? wanted : null, wanted, source, manifest };
  });
  const byName = new Map(found.map((c) => [c.name, c]));
  for (const c of strict ? found : []) {
    if (!c.dir && c.entry.required) throw new Error(`components: ${c.name} is required and is not in ${c.wanted}${c.entry.commit ? " (run: pnpm components fetch)" : ""}`);
    if (!c.dir) continue;
    for (const need of c.entry.needs) {
      if (need === "ossys") continue;
      const other = byName.get(need);
      if (!other) throw new Error(`components: ${c.name} needs ${need}, which components.json does not name`);
      if (!other.dir) throw new Error(`components: ${c.name} needs ${need}, which is not in ${other.wanted}`);
    }
  }
  const ordered: Component[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (c: Component, path: string[]) => {
    if (state.get(c.name) === "done") return;
    if (state.get(c.name) === "visiting") throw new Error(`components: their needs go round: ${[...path, c.name].join(" -> ")}`);
    state.set(c.name, "visiting");
    for (const need of c.entry.needs) { const other = byName.get(need); if (other) visit(other, [...path, c.name]); }
    state.set(c.name, "done");
    ordered.push(c);
  };
  for (const c of found) visit(c, []);
  return ordered;
}

/** The file of the ports' output one of a component's applications stands on (its `apps-need`), if any. */
export function appNeeds(m: ComponentManifest, app: string): string | undefined {
  return typeof m.appsNeed === "string" ? m.appsNeed : m.appsNeed?.[app];
}

export function readManifest(dir: string): ComponentManifest {
  const m = JSON.parse(readFileSync(join(dir, "component.json"), "utf8")) as Partial<ComponentManifest>;
  return { name: m.name ?? "", licence: m.licence ?? "", required: m.required ?? false, needs: m.needs ?? [], ports: m.ports ?? [], apps: m.apps ?? [], appsNeed: (m as { "apps-need"?: string | Record<string, string> })["apps-need"], bundles: m.bundles ?? [], iconsets: m.iconsets ?? [], viewed: m.viewed ?? [], imageGroups: (m as { "image-groups"?: Record<string, ComponentImageGroup> })["image-groups"] ?? {}, tests: m.tests ?? [] };
}

export function readBasePorts(repo: string): BasePorts {
  const b = JSON.parse(readFileSync(join(repo, "toolchains/ports/ports.json"), "utf8")) as Partial<BasePorts>;
  return { ports: b.ports ?? [], last: b.last ?? [] };
}

/** The directories recipes are found in (OSSYS_PORTS_PATH): the base's, then each present component's ports/. */
export function portsPath(repo: string, components: Component[]): string[] {
  return [join(repo, "toolchains/ports"), ...components.filter((c) => c.dir && existsSync(join(c.dir, "ports"))).map((c) => join(c.dir!, "ports"))];
}

/** One step of `pnpm ports`: the script to run and whose it is. */
export interface PortStep { component: string; entry: string; script: string }

/** What `pnpm ports` runs, in order: the base's recipes, each present component's, then the base's last ones. */
export function portSteps(repo: string, components: Component[]): PortStep[] {
  const base = readBasePorts(repo);
  const step = (component: string, dir: string, entry: string): PortStep => ({ component, entry, script: join(dir, entry.includes("/") ? entry : `${entry}/build.sh`) });
  const baseDir = join(repo, "toolchains/ports");
  return [
    ...base.ports.map((e) => step("ossys", baseDir, e)),
    ...components.flatMap((c) => (c.dir && c.manifest ? c.manifest.ports.map((e) => step(c.name, join(c.dir!, "ports"), e)) : [])),
    ...base.last.map((e) => step("ossys", baseDir, e)),
  ];
}
