// pnpm image: builds the system image into .cache/img (a container volume).
// The dev server serves it as /img/, standing in for the site's.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NODE_STUB } from "../../node/src/stub.ts";
import { strip } from "../../quickjs/tools/strip.ts";
import { buildImage, collect, type ImageGroup, type ImageInput } from "./build.ts";
import { appNeeds, readComponents } from "./components.ts";
import { nodeTestParts } from "./node-test.ts";
import { readStartLists } from "./start-lists.ts";
import { buildNumber, componentsText, imageTime } from "./version.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const programs = join(repo, ".cache/programs");
const out = join(repo, ".cache/img");

const inputs: ImageInput[] = collect(join(repo, "packages/image/root"));
// /sys/version says the build too, as the kernel's OSSYS_VERSION does: "OSSys 1.0.0" becomes "OSSys 1.0.0_<n>", n the build
// number of version.ts (left as it is outside a repository). /sys/components names the commits it was built from.
{
  const count = buildNumber(repo);
  const version = inputs.find((i) => i.path === "sys/version");
  if (count && version && "data" in version && version.data) version.data = Buffer.from(`${Buffer.from(version.data).toString().trimEnd()}_${count}\n`);
  inputs.push({ path: "sys/components", data: Buffer.from(componentsText(repo)), mode: 0o644 });
}
// The components the image is built with (components.json), those that are there: their applications,
// icon sets and bundles join the base's below. (One that is absent is left out; a required one absent stops the build.)
const components = readComponents(repo).filter((c) => c.dir && c.manifest);
for (const c of readComponents(repo).filter((x) => !x.dir)) console.log(`image: without ${c.name} (not in ${c.wanted}): none of its applications`);
// The icon sets the system comes with besides the themes' own: packages/iconsets/<Name>/!Sprites, and
// those of the components (ossys-iconsets: Elementary, GPL-3.0, a separate work), as /usr/iconsets/<Name>/!Sprites, a
// set's licence and source in its doc/ as /usr/share/doc/iconset-<name>. (Nothing else of the directory, such as a
// script that made the set.)
const iconsets = join(repo, "packages/iconsets");
const iconsetDirs = new Map<string, string>();
if (existsSync(iconsets)) for (const n of readdirSync(iconsets)) if (existsSync(join(iconsets, n, "!Sprites"))) iconsetDirs.set(n, join(iconsets, n));
for (const c of components) for (const n of c.manifest!.iconsets) iconsetDirs.set(n, join(c.dir!, n));
const iconsetNames = [...iconsetDirs.keys()].sort();
for (const name of iconsetNames) {
  const dir = iconsetDirs.get(name)!;
  inputs.push(...collect(join(dir, "!Sprites"), `usr/iconsets/${name}/!Sprites`, 0o644));
  if (existsSync(join(dir, "doc"))) inputs.push(...collect(join(dir, "doc"), `usr/share/doc/iconset-${name.toLowerCase()}`, 0o644));
}
if (!existsSync(programs)) throw new Error("image: no compiled programs. Run: pnpm programs");
for (const name of readdirSync(programs).filter((f) => f.endsWith(".wasm")).sort()) {
  inputs.push({ path: `bin/${basename(name, ".wasm")}`, data: readFileSync(join(programs, name)), mode: 0o755 });
}
// The POSIX builds of the same programs, plus the personality's test programs. They live
// under /bin/posix until bash and coreutils take over /bin.
const posix = join(programs, "posix");
if (existsSync(posix)) {
  for (const name of readdirSync(posix).filter((f) => f.endsWith(".wasm")).sort()) {
    inputs.push({ path: `bin/posix/${basename(name, ".wasm")}`, data: readFileSync(join(posix, name)), mode: 0o755 });
  }
}
// The SDL port's desktop test (toolchains/ports/sdl2/test/wimp.c), for the browser test of pixel surfaces and raw input:
// beside the personality's test programs, when the SDL recipe has built it.
const sdlWimp = join(programs, "sdl2/wimp.wasm");
if (existsSync(sdlWimp)) inputs.push({ path: "bin/posix/sdl2-wimp", data: readFileSync(sdlWimp), mode: 0o755 });
// Likewise SDL's helper libraries on the desktop (toolchains/ports/sdl2-libs/test/show.c), for tests/e2e/sdl.spec.ts.
const sdlShow = join(programs, "sdl2-libs/show.wasm");
if (existsSync(sdlShow)) inputs.push({ path: "bin/posix/sdl2-show", data: readFileSync(sdlShow), mode: 0o755 });
// OpenGL ES's test programs: toolchains/ports/gles/test/gltest.c, and SDL's (toolchains/ports/sdl2/test/gl.c); and SDL 3's
// (toolchains/ports/sdl3/test/show.c), for tests/e2e/sdl.spec.ts.
for (const [from, to] of [["gles/gltest.wasm", "gltest"], ["sdl2/gl.wasm", "sdl2-gl"], ["sdl3/show.wasm", "sdl3-show"]] as const) {
  const file = join(programs, from);
  if (existsSync(file)) inputs.push({ path: `bin/posix/${to}`, data: readFileSync(file), mode: 0o755 });
}
// And the X server's test client (toolchains/ports/xossys/test/xperf.c), for tests/e2e/x.spec.ts.
const xperf = join(programs, "xossys/xperf.wasm");
if (existsSync(xperf)) inputs.push({ path: "bin/posix/xperf", data: readFileSync(xperf), mode: 0o755 });
// Ported software (bash, dash, coreutils), built by toolchains/ports into .cache/ports/out.
// It takes the place of any starter program of the same name.
const ports = join(repo, ".cache/ports/out");
if (existsSync(join(ports, "bin"))) {
  const place = (input: ImageInput) => {
    const at = inputs.findIndex((i) => i.path === input.path);
    if (at >= 0) inputs.splice(at, 1);
    inputs.push(input);
  };
  // (A symbolic link a port installed is kept as one.)
  for (const name of readdirSync(join(ports, "bin")).sort()) {
    const full = join(ports, "bin", name);
    place(lstatSync(full).isSymbolicLink() ? { path: `bin/${name}`, link: readlinkSync(full, "utf8") } : { path: `bin/${name}`, data: readFileSync(full), mode: 0o755 });
  }
  // Whatever a port installed under /usr (Python's standard library; a component's personality, its program and its
  // manifest in /usr/lib/personalities, which is all the system needs to know of it).
  // (Read-only, but for the programs in /usr/bin and /usr/libexec: make, ninja and cmake; gnuplot's gnuplot_x11.)
  if (existsSync(join(ports, "usr"))) for (const input of collect(join(ports, "usr"), "usr", 0o644)) place("data" in input && /^usr\/(bin|libexec)\//.test(input.path) ? { ...input, mode: 0o755 } : input);
  // The standard library's compiled modules, which collect() leaves out with every __pycache__: these alone
  // are kept, as the Python recipe made them (toolchains/ports/python: unchecked-hash, with their sources).
  for (const input of compiledPython(join(ports, "usr/lib/python3.14"), "usr/lib/python3.14")) place(input);
  // And under /etc (curl's CA bundle, /etc/ssl/certs/ca-certificates.crt).
  if (existsSync(join(ports, "etc"))) for (const input of collect(join(ports, "etc"), "etc", 0o644)) place(input);
  // coreutils is one program under a hundred names. Identical contents are stored once. (They
  // stay names of their own, not links: a link would cost every exec of one two more calls.)
  if (existsSync(join(ports, "coreutils.names"))) {
    const coreutils = readFileSync(join(ports, "bin/coreutils"));
    for (const name of readFileSync(join(ports, "coreutils.names"), "utf8").split("\n").filter(Boolean)) place({ path: `bin/${name}`, data: coreutils, mode: 0o755 });
    // "#!/usr/bin/env python" is how scripts find their interpreter.
    place({ path: "usr/bin/env", link: "../../bin/env" });
  }
  // Likewise /usr/bin/sh, which some scripts name.
  if (existsSync(join(ports, "bin/sh"))) place({ path: "usr/bin/sh", link: "../../bin/sh" });
}
// X (toolchains/ports/xossys/build-all.sh): the X server on the desktop, xstart, twm, xterm, the clients,
// their data under /usr/share/X11, the fonts and the keymap, staged in .cache/ports/x11/root as the image
// has them. Only once Xossys is there: without the server the rest is of no use.
const x11 = join(repo, ".cache/ports/x11/root");
if (existsSync(join(x11, "usr/bin/Xossys"))) inputs.push(...collect(x11));
// The compiler (toolchains/ports/llvm/package.sh, from a build of LLVM where there is one): clang, lld and the
// binary tools as /usr/bin/llvm and links to it, flang, their configuration, the sysroot programs are built
// against and flang's runtime and modules, staged in .cache/ports/llvm/root as the image has them.
const llvm = join(repo, ".cache/ports/llvm/root");
if (existsSync(join(llvm, "usr/bin/llvm"))) inputs.push(...collect(llvm));
// lldb (toolchains/ports/lldb, over that build of LLVM), with its system-wide start-up file: staged only where it is wanted.
const lldb = join(repo, ".cache/ports/lldb/root");
if (existsSync(join(lldb, "usr/bin/lldb"))) inputs.push(...collect(lldb));
// The system's own programs (programs/system), e.g. `supervisor`.
const system = join(programs, "system");
if (existsSync(system)) {
  // (Not commands of anybody's: what starts Angus's commands, and what reads documents for it, confined whoever runs them.)
  const elsewhere: Record<string, string> = { "angus-command": "usr/libexec/angus-command", "angus-read": "usr/libexec/angus-read" };
  for (const name of readdirSync(system).filter((f) => f.endsWith(".wasm")).sort()) {
    inputs.push({ path: elsewhere[basename(name, ".wasm")] ?? `bin/${basename(name, ".wasm")}`, data: readFileSync(join(system, name)), mode: 0o755 });
  }
  // One program under several names (identical contents are stored once): lpr is lp and lpstat too; sshfs is
  // fusermount (for -u) and ssh-askpass (ssh's question in a box on the desktop).
  const names: Record<string, string[]> = { lpr: ["lp", "lpstat"], sshfs: ["fusermount", "ssh-askpass"] };
  for (const [name, others] of Object.entries(names)) {
    if (!existsSync(join(system, `${name}.wasm`))) continue;
    for (const other of others) inputs.push({ path: `bin/${other}`, data: readFileSync(join(system, `${name}.wasm`)), mode: 0o755 });
  }
}
// /usr/bin/node: a stub whose only import names the Node personality, which the kernel starts for it.
inputs.push({ path: "usr/bin/node", data: NODE_STUB, mode: 0o755 });
for (const part of nodeTestParts()) inputs.push({ ...part, mode: 0o644 }); // node:test's, read when a program asks for it
// npm (toolchains/ports/npm): /usr/lib/node_modules/npm as published, with /usr/bin/npm and npx linked to its programs,
// staged in .cache/ports/npm/root as the image has it.
const npm = join(repo, ".cache/ports/npm/root");
if (existsSync(join(npm, "usr/lib/node_modules/npm/package.json"))) inputs.push(...collect(npm));
// The bundled apps (packages/apps, and each component's apps/ for the applications its component.json names): the
// read-only /apps, as RISC OS kept its apps in ROM. An application in TypeScript ships as the JavaScript /bin/qjs runs
// (the types taken out, each line where it was); one in C as the program scripts/build-programs.sh compiled from its
// !Run.c, or from its !RunImage.c beside a !Run that is a script. Neither source is in the image.
const compiled = join(repo, ".cache/apps");
const appInputs = (from: ImageInput[]) => {
  for (const input of from) {
    if (!("data" in input)) { inputs.push(input); continue; }
    if (input.path.endsWith(".ts")) inputs.push({ path: input.path.replace(/\.ts$/, ".js"), data: new TextEncoder().encode(strip(new TextDecoder().decode(input.data))), mode: input.mode });
    else if (/\/!Run(Image)?\.c$/.test(input.path)) {
      const built = join(compiled, input.path.slice("apps/".length).replace(/\.c$/, ""));
      if (!existsSync(built)) throw new Error(`image: ${input.path} is not compiled. Run: pnpm programs`);
      inputs.push({ path: input.path.replace(/\.c$/, ""), data: readFileSync(built), mode: 0o755 });
    } else if (!/\.(c|h|cpp|freeze)$/.test(input.path)) inputs.push(input); // sources a recipe builds (Mechanism's C++) stay out too, and wait-path lists
  }
};
appInputs(collect(join(repo, "packages/apps"), "apps"));
// (An application that is also one of its component's directories for a group is taken from where its recipe staged it,
// below, or is left out: it is that group's alone.)
// (And a component whose applications stand on a program that was not built, `apps-need`, gives none of them: LibreOffice's.)
for (const c of components) {
  const all = c.manifest!.appsNeed;
  if (typeof all === "string" && !existsSync(join(ports, all))) { console.log(`image: without ${c.name}'s applications (${all} is not built)`); continue; }
  for (const app of c.manifest!.apps) {
    // (Or one application's own program, where the component says which each stands on.)
    const need = appNeeds(c.manifest!, app);
    if (need && !existsSync(join(ports, need))) { console.log(`image: without ${c.name}'s ${app} (${need} is not built)`); continue; }
    if (!c.manifest!.imageGroups[`apps/${app}`]) appInputs(collect(join(c.dir!, "apps", app), `apps/${app}`));
  }
}
// Applications a port builds (the games, e.g. components/ossys-games/ports/lincity-ng): the program and its data, staged
// under .cache/ports/out/apps beside what packages/apps or the component holds for them (their !Boot and !Run). Only
// those whose own directory is there: one whose component is absent from this build is left out, whatever the cache holds.
if (existsSync(join(ports, "apps"))) {
  const wrapped = new Set(inputs.filter((i) => i.path.startsWith("apps/")).map((i) => i.path.split("/").slice(0, i.path.split("/").findIndex((p) => p.startsWith("!")) + 1).join("/")));
  for (const input of collect(join(ports, "apps"), "apps")) {
    const parts = input.path.split("/");
    const app = parts.slice(0, parts.findIndex((p) => p.startsWith("!")) + 1).join("/");
    if (wrapped.has(app)) inputs.push(input);
  }
}
// The `ossys` Python package: the system API for Python programs. Compiled here as well, by the build
// machine's Python of the same version (the Python recipe's), with checked hashes: the package changes
// between builds of Python, so an import compares the source's hash with the one the .pyc was made from
// and compiles the source itself if they differ.
const ossysPackage = "usr/lib/python3.14/site-packages/ossys";
for (const input of collect(join(repo, "packages/python/ossys"), ossysPackage, 0o644)) {
  if (input.path.endsWith(".py")) inputs.push(input);
}
const hostPython = join(repo, ".cache/ports/python-host-3.14.10/bin/python3.14");
if (existsSync(hostPython)) {
  const scratch = mkdtempSync(join(tmpdir(), "ossys-pyc-"));
  cpSync(join(repo, "packages/python/ossys"), join(scratch, "ossys"), { recursive: true, filter: (f) => !f.includes("__pycache__") });
  execFileSync(hostPython, ["-I", "-m", "compileall", "-q", "-o", "0", "--invalidation-mode", "checked-hash", "-d", `/${ossysPackage}`, join(scratch, "ossys")]);
  inputs.push(...compiledPython(join(scratch, "ossys"), ossysPackage));
  rmSync(scratch, { recursive: true });
}
// Directories whose small files are fetched together, the first time one of them is opened (format 4):
// the compiler's headers, a few hundred files of which the first compile of a session opens, each
// otherwise a request of its own, and CMake's modules and templates (toolchains/ports/cmake: some
// hundreds read by a first configure, of 1,800). (Not Python's standard library: Python is started at
// every boot, for /sys/warm, and would bring all of it.) And what the first screen reads whole: the system's
// sprites (Classic's !Sprites, which the Wimp reads, all 134, at boot: the bundled applications' icons are among them), each theme in the image and each icon set (the page's): one fetch, one hash and one
// entry of the browser's file storage each, where each file was one of each (in Firefox the sprites' 44 held the
// Supervisor's read of /etc/boot, which the first screen waits for, up by 80 ms). And the components' (their component.json's bundles: GtkSourceView's language files, and what every
// run of Ghostscript reads, its init files, some fifty, and its colour profiles).
const bundles = ["usr/lib/ossys-sysroot/include", "usr/lib/clang", "usr/include/flang", "usr/share/cmake-4.5", "usr/themes/Classic", "usr/themes/Modern", "usr/themes/Frost",
  ...iconsetNames.map((n) => `usr/iconsets/${n}`), ...components.flatMap((c) => c.manifest!.bundles)];
/** The compiled modules (__pycache__/name.cpython-314.pyc) under `dir`, as image inputs placed under `prefix`. */
function compiledPython(dir: string, prefix: string): ImageInput[] {
  if (!existsSync(dir)) return [];
  const out: ImageInput[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (!lstatSync(full).isDirectory()) continue;
    if (name !== "__pycache__") { out.push(...compiledPython(full, `${prefix}/${name}`)); continue; }
    for (const pyc of readdirSync(full).sort()) {
      if (/\.cpython-314\.pyc$/.test(pyc)) out.push({ path: `${prefix}/__pycache__/${pyc}`, data: readFileSync(join(full, pyc)), mode: 0o644 });
    }
  }
  return out;
}
// Directories boot reads, kept in manifest.json with what is above them (format 5): the programs,
// the configuration, the system's own files (services, backdrops, warm) and the themes the page reads for the first
// screen. (Each icon set of /usr/iconsets is a piece of its own, read only when it is chosen: `alone` below.) Applications' own directories stay there too (see buildImage); any other directory of PIECE_FROM
// entries or more is a piece, fetched when first looked in.
const kept = ["bin", "etc", "sys", "usr/themes"];
// Groups' directories: what a site deploys for the members of a group the gate's admin made,
// declared in OSSYS_IMAGE_GROUPS (.cache/image-groups.json if there is one), e.g.
//   { "groups/research": { "group": "research", "from": "/srv/build/research", "mode": "0750" } }
// (`from` relative to that file). Each is a piece of its own; the gate gives it only to the group's members, by the
// map written beside the image, .cache/img-access.json, which goes to the gate, never under /img.
// A component declares its own in its component.json's `image-groups` (`from` relative to .cache/ports, where its recipe
// staged them outside out/, which is packed whole): such as /usr/systems/<name>, the system files of one personality or
// emulator, for the group of that name. One its recipe staged nothing for this time is left out.
const groupsFile = process.env.OSSYS_IMAGE_GROUPS ?? join(repo, ".cache/image-groups.json");
const groups: Record<string, ImageGroup> = {};
const addGroup = (dir: string, d: { group: string; mode?: string | number }, from: string) => {
  if (groups[dir]) throw new Error(`image: the group directory '${dir}' is declared twice`);
  const mode = typeof d.mode === "string" ? parseInt(d.mode, 8) : d.mode;
  groups[dir] = { group: d.group, ...(mode === undefined ? {} : { mode }) };
  inputs.push(...collect(from, dir));
};
if (existsSync(groupsFile)) {
  const declared = JSON.parse(readFileSync(groupsFile, "utf8")) as Record<string, { group: string; from: string; mode?: string | number }>;
  for (const [dir, d] of Object.entries(declared)) addGroup(dir, d, resolve(dirname(groupsFile), d.from));
}
for (const c of components) {
  for (const [dir, d] of Object.entries(c.manifest!.imageGroups)) {
    const staged = join(repo, ".cache/ports"), from = resolve(staged, d.from);
    if (!from.startsWith(`${staged}/`) || from === ports || from.startsWith(`${ports}/`)) throw new Error(`image: ${c.name}'s group directory '${dir}' is staged in '${d.from}', not a directory of .cache/ports outside out/`);
    if (existsSync(from) && readdirSync(from).length) addGroup(dir, d, from);
  }
}
// The start lists (packages/image/start-lists.ts): the base's, and those of the components that are here.
const along = Object.assign({}, readStartLists(join(repo, "packages/image")), ...components.map((c) => readStartLists(c.dir!)));
// When the image was built, every file's time: SOURCE_DATE_EPOCH when it is set, else the last commit's time in a
// repository, else now (version.ts's imageTime). (Two builds of one commit then give the same manifest.json.)
const { built, from: builtFrom } = imageTime();
const manifest = buildImage(inputs, out, bundles, kept, { alone: iconsetNames.map((n) => `usr/iconsets/${n}`), viewed: components.flatMap((c) => c.manifest!.viewed) }, groups, { built, along });
writeFileSync(join(out, "../img-access.json"), `${JSON.stringify(manifest.groupMap)}\n`);
if (Object.keys(groups).length) console.log(`image: ${Object.keys(groups).length} group directories, ${Object.keys(manifest.groupMap.blobs).length} blobs for their members alone (map: ${join(out, "../img-access.json")})`);
// Identical files share a blob, so sizes are counted once per distinct content.
const blobs = [...new Map(Object.values(manifest.files).map((f) => [f.hash, f])).values()];
const total = blobs.reduce((n, f) => n + f.size, 0);
const served = blobs.reduce((n, f) => n + (f.packed ?? f.size), 0);
console.log(`image: ${Object.keys(manifest.files).length} files, ${Object.keys(manifest.links).length} links, ${(total / 1024).toFixed(0)} KiB (served as ${(served / 1024).toFixed(0)} KiB) -> ${out}`);
const top = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as typeof manifest;
const listed = (l: typeof manifest) => Object.keys(l.files).length + Object.keys(l.links).length;
console.log(`image: manifest.json lists ${listed(top)} of ${manifest.whole.entries} entries, ${(statSync(join(out, "manifest.json")).size / 1024).toFixed(0)} KiB; ${Object.keys(manifest.pieces).length} pieces, fetched when their directory is first looked in`);
console.log(`image: built ${new Date(built * 1000).toISOString()} (from ${builtFrom}); ${Object.keys(manifest.along ?? {}).length} start lists of ${Object.keys(along).length} recorded`);
for (const [dir, b] of Object.entries(manifest.bundles)) console.log(`image: bundle ${dir}: ${Object.values(manifest.files).filter((f) => f.bundle === dir).length} files, ${(b.size / 1024).toFixed(0)} KiB (served as ${((b.packed ?? b.size) / 1024).toFixed(0)} KiB)`);
