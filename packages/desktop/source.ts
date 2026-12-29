/**
 * "Source code" (ADR 0111): the page `source.html`, made by the page's build from the image's
 * `/usr/share/doc/SOURCES.json` (written by the licences recipe from what each recipe fetched,
 * `toolchains/ports/licences/sources.ts`), so that it names exactly what the image was built from and cannot go stale.
 * A short head says where the source is (the public repositories, cloned and built: the build fetches each archive from
 * upstream and checks its SHA-256; no site keeps a mirror, ADR 0111's note of 24 Dec 2026) and how to rebuild; then,
 * component by component, every recipe, linked to its component's repository at the pinned commit, with its licence,
 * patches and the upstream archives it fetched (address and SHA-256); then Debian's source packages for Linux's system
 * files. The same look and rules as What's new (changelog.ts): every piece of text escaped, its style inline, no
 * script, nothing loaded, and links only to `https:` addresses, but for an upstream address, which is shown as the
 * recipe fetches it (`http:` too: two of Debian's pool and dash's). It names no site.
 */
import { escapeHtml, linkTarget, ownPolicy, STYLE } from "./changelog.ts";

export const SOURCE_TITLE = "Source code of OSSys";

/** What SOURCES.json holds (format 1). */
interface Fetched { file: string; cache: string; url: string; sha256: string; size: number; binary?: boolean; optional?: string; name: string; version: string }
interface Recipe { recipe: string; component: string; path: string; licence: string; fetched: Fetched[]; patches: string[] }
export interface Sources {
  format: number;
  components: Record<string, { repository: string; commit: string | null; licence: string }>;
  recipes: Recipe[];
  debian: { snapshot: string; sources: { name: string; version: string; dsc: string }[] } | null;
}

/** The list, or null if it is not one this page understands. */
export function parseSources(text: string | null): Sources | null {
  if (!text) return null;
  try {
    const s = JSON.parse(text) as Sources;
    return s && s.format === 1 && Array.isArray(s.recipes) && typeof s.components === "object" ? s : null;
  } catch { return null; }
}

/** The base's repository (the OSSys project's, as the head names it). */
const BASE_REPOSITORY = "https://github.com/ossyscloud/ossys";

const link = (url: string, words = url): string => {
  const href = linkTarget(url);
  return href ? `<a href="${escapeHtml(href)}" rel="noopener noreferrer">${escapeHtml(words)}</a>` : `<code>${escapeHtml(words)}</code>`;
};
/** An upstream address, a link if it is `https:` or `http:` (as the recipe fetches it) with no user or password in it. */
const upstream = (url: string): string => {
  try {
    const u = new URL(url);
    if ((u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password) return `<a href="${escapeHtml(u.href)}" rel="noopener noreferrer">${escapeHtml(url)}</a>`;
  } catch { /* not an address */ }
  return `<code>${escapeHtml(url)}</code>`;
};
const code = (s: string) => `<code>${escapeHtml(s)}</code>`;
const size = (n: number) => n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MiB` : `${Math.max(1, Math.round(n / 1024))} KiB`;

/** What each component holds, in a few words. */
const HOLDS: Record<string, string> = {
  ossys: "the base: the kernel, the desktop, the build scripts, the C library's port, the compiler wrappers, and the recipes of the permissively licensed programs",
  "ossys-gnu": "the GNU tools, git, Lynx, NeoMutt, Perl, nxproxy, xplanet",
  webdog: "WebDog (based on NetSurf) and ELinks",
  "ossys-lgpl": "GTK 3 and 2, GLib, mpv, FluidSynth, GnuTLS, gnuplot, Graphviz, calc",
  "ossys-gtk-apps": "Geany, Mousepad, AbiWord, Gnumeric, Claws Mail, HexChat",
  "ossys-games": "Chocolate Doom, LinCity-NG, LinCity, OpenTTD, Freeciv, Widelands, Yamagi Quake II, Vanilla Conquer, Open Annihilation",
  "ossys-agpl": "MuPDF and Ghostscript",
  "ossys-iconsets": "the Elementary icon set",
  "ossys-riscos": "the RISC OS personality",
  "ossys-bbc": "the BBC Micro personality",
  "ossys-dos": "DOSBox Staging, for the MS-DOS personality",
  "ossys-office": "LibreOffice",
  "ossys-graphics": "Inkscape and GIMP",
  "ossys-linux": "the recipe for Linux's system files (Debian's packages)",
};

function head(version: string, s: Sources | null): string {
  const tag = version ? `v${version}` : "v<version>";
  const rows = Object.entries(s?.components ?? {}).map(([name, c]) =>
    `<tr><td>${c.repository ? link(c.repository, name) : escapeHtml(name)}</td><td>${escapeHtml(c.licence)}</td><td>${c.commit ? c.repository ? link(`${c.repository}/tree/${c.commit}`, c.commit.slice(0, 12)) : code(c.commit.slice(0, 12)) : "in the base's tree"}</td><td>${escapeHtml(HOLDS[name] ?? "")}</td></tr>`).join("\n");
  return `<h1>${escapeHtml(SOURCE_TITLE)}</h1>
<p>OSSys is free software. Its base is under the BSD 3-Clause licence. Many of the programs it carries are under the GNU General Public License (GPL), the GNU Lesser General Public License (LGPL) or the GNU Affero General Public License (AGPL), versions 2 and 3, or under other free licences. If you received OSSys from a website, you received copies of those programs, and you are entitled to their complete corresponding source code under the same licences. This page says where it is and how to rebuild OSSys from it. It is made from the build's own records of what was fetched, so it names exactly what this version was built from.</p>
<h2 id="running">What you are running</h2>
<p>This is OSSys ${escapeHtml(version || "(a development build)")}. The exact commits it was built from are in the file ${code("/sys/components")} inside OSSys (open it in the Filer, or type ${code("cat /sys/components")} in a Terminal). The licence of every part is listed in ${code("/usr/share/doc/LICENCES")}, and each program's folder in ${code("/usr/share/doc")} (or an application's ${code("doc")} folder) holds its licence and a ${code("SOURCE")} note naming the exact upstream release, its SHA-256 checksum, the changes made to it, and where OSSys's recipe for it is kept. The list this page is made from is ${code("/usr/share/doc/SOURCES.json")}.</p>
<h2 id="what">What the source is</h2>
<p>The source is got by cloning the OSSys project's public repositories and building them (the commands are under "How to rebuild" below): the build fetches every upstream release from its own address and checks it against its SHA-256 before using it. For each release, the complete corresponding source is:</p>
<ol>
<li><strong>The base repository</strong>, ${code("ossys")}, in the OSSys project's organisation (${link("https://github.com/ossyscloud")}), at the tag ${code(tag)} (releases are tagged from 1.4 on). It holds the build scripts every program was built with: the C library's port, the compiler wrappers, the toolchain's pinned versions and the steps after linking, and ${code("components.json")}, which pins each component below at a commit.</li>
<li><strong>Each component repository</strong>, at the commit the base's ${code("components.json")} names for that release. Each holds the recipes, the patches and the files compiled with each program, and a ${code("NOTICE")} saying which file is under which licence.
<table>
<thead><tr><th>Component</th><th>Licence</th><th>Commit</th><th>Holds</th></tr></thead>
<tbody>
${rows}
</tbody>
</table></li>
<li><strong>The upstream releases</strong> each recipe names by address and SHA-256, listed below with each one's address and checksum. Building from the repositories fetches each of them from that address and checks it against its SHA-256, which names the exact file: a copy got from anywhere else is the same release if its SHA-256 is the same.</li>
<li><strong>Debian's source packages</strong> for Linux's system files (${code("/usr/systems/linux")}), named in ${code("/usr/systems/linux/usr/share/doc/PACKAGES")} and listed at the end of this page.</li>
</ol>
<p>A copy of the build scripts is also inside OSSys, at ${code("/usr/share/doc/ossys-source/ossys-ports.tar.xz")}. OpenGFX's source is kept by the OSSys project too, at ${link("https://github.com/ossyscloud/OpenGFX")}.</p>
<h2 id="rebuild">How to rebuild</h2>
<p>On Debian or Ubuntu:</p>
<pre>git clone ${escapeHtml(BASE_REPOSITORY)} ossys &amp;&amp; cd ossys
git checkout ${escapeHtml(tag)}
scripts/setup-dev.sh          # the build environment: compilers, Node, pnpm, wasi-sdk, Binaryen
pnpm install
pnpm components fetch         # each component at the commit components.json pins
pnpm ports                    # fetch each upstream release, check its SHA-256, build every ported program (several hours the first time)
pnpm image                    # pack the system image
pnpm build                    # build the page</pre>
<p>${code("OSSYS_COMPONENT_<NAME>=<dir>")} builds with your own checkout of a component in place of the pinned one, so you can change a program and rebuild. ${code("pnpm dev")} serves the result on your own computer. To build from your own copies of the upstream releases, put them in ${code(".cache/ports/")} before ${code("pnpm ports")}: each recipe checks a file there by its SHA-256 and does not download it again.</p>
<h2 id="lgpl">Libraries under the LGPL</h2>
<p>Programs in OSSys are WebAssembly modules, and most libraries are linked into them statically. Where an LGPL library is linked into a program under another licence (for example libsmartcols in ${code("column")}, and cairo, Pango and GLib in gnuplot and Graphviz), the source of both the program and the library, with the scripts above, is in the repositories and at the addresses listed here, so you can change the library and link the program again with it.</p>
<h2 id="agpl">Programs under the AGPL</h2>
<p>MuPDF (in ${code("mutool")} and the PDF application) and Ghostscript are under the GNU Affero General Public License, version 3 or later. OSSys's version of MuPDF is modified (its viewer added as a ${code("mutool")} command). If you use them through a website, the website offers you their source through this page (OSSys's modified MuPDF is in the ossys-agpl repository, at the commit below), as section 13 of that licence asks. If you change them and let others use your version over a network, you must offer them its source in the same way.</p>
<h2 id="data">Games and other data</h2>
<p>Freedoom, OpenGFX, OpenSFX, OpenMSX and the data of LinCity-NG, Freeciv and Widelands are free data under their own licences (see each game's ${code("doc")} folder). Yamagi Quake II, Vanilla Conquer and Open Annihilation come with no game data: you supply your own copy of the original game's files.</p>
<h2 id="page">The page itself</h2>
<p>The page's own code and its dependencies' licences are listed in <a href="THIRD-PARTY-NOTICES.txt">THIRD-PARTY-NOTICES.txt</a>, beside this page.</p>`;
}

function parts(s: Sources, version: string): string {
  const out: string[] = ['<h2 id="parts">The parts, component by component</h2>'];
  const byComponent = new Map<string, Recipe[]>();
  for (const r of s.recipes) byComponent.set(r.component, [...(byComponent.get(r.component) ?? []), r]);
  for (const [component, recipes] of byComponent) {
    const c = s.components[component];
    const base = component === "ossys";
    const where = base ? link(BASE_REPOSITORY, "the base repository") : c?.repository ? link(c.repository, component) : escapeHtml(component);
    // (Where a recipe is, at the commit this build pinned: a component's tree at its commit; the base's at this release's tag.)
    const at = base ? (version ? `v${version}` : "") : c?.commit ?? "";
    const repository = base ? BASE_REPOSITORY : c?.repository ?? "";
    const recipeLink = (path: string) => repository && at ? link(`${repository}/tree/${at}/${path}`, path) : code(path);
    out.push(`<h3 id="${escapeHtml(component)}">${escapeHtml(base ? "The base" : component)}</h3>`);
    out.push(`<p>Recipes in ${where}${at ? ` at ${code(at)}` : base ? "" : ", in the base's tree"}.</p>`);
    out.push("<table class=\"parts\">\n<thead><tr><th>Recipe</th><th>Licence</th><th>Upstream archives</th></tr></thead>\n<tbody>");
    for (const r of recipes) {
      const archives = r.fetched.filter((f) => !f.binary && !f.optional);
      const optional = r.fetched.filter((f) => f.optional);
      const binaries = r.fetched.filter((f) => f.binary).length;
      const list = archives.length
        ? `<ul>${archives.map((f) => `<li>${escapeHtml(f.name)}${f.version ? ` ${escapeHtml(f.version)}` : ""}: ${f.url ? upstream(f.url) : code(f.file)}<br><small>SHA-256 ${code(f.sha256)}, ${size(f.size)}</small></li>`).join("")}</ul>`
        : optional.length ? "" : "OSSys's own: nothing fetched";
      const extra = optional.map((f) => `<p><small>${escapeHtml(f.optional!)} (${code(f.file)}, SHA-256 ${code(f.sha256)})</small></p>`).join("");
      const patches = r.patches.length ? `<br><small>patches: ${r.patches.map(code).join(", ")}</small>` : "";
      out.push(`<tr><td>${recipeLink(r.path)}${patches}</td><td>${escapeHtml(r.licence)}</td><td>${list}${extra}${binaries ? `<p><small>and ${binaries} of Debian's binary packages, unchanged: their sources are listed below</small></p>` : ""}</td></tr>`);
    }
    out.push("</tbody>\n</table>");
  }
  if (s.debian?.sources.length) {
    out.push(`<h2 id="debian">Debian's source packages</h2>`);
    out.push(`<p>Linux's system files (${code("/usr/systems/linux")}) are Debian 13's packages, unchanged, from the dated snapshot ${code(s.debian.snapshot)} of Debian's archive. Each package's source is its source package's ${code(".dsc")} there, beside which are the upstream sources and Debian's changes:</p>`);
    out.push(`<ul class="debian">${s.debian.sources.map((d) => `<li>${link(d.dsc, `${d.name} ${d.version}`)}</li>`).join("")}</ul>`);
  }
  return out.join("\n");
}

const PAGE_STYLE = `${STYLE}
main { max-width: 64em; }
table { border-collapse: collapse; width: 100%; margin: .6em 0 1em; font-size: .9em; }
th, td { text-align: left; vertical-align: top; padding: .35em .5em; border-bottom: 1px solid var(--rule); }
th { color: var(--soft); font-weight: 600; }
td ul { margin: 0; padding-left: 1.1em; }
td li { margin: .1em 0 .4em; overflow-wrap: anywhere; }
small { color: var(--soft); }
pre { font: .85em/1.45 ui-monospace, "SF Mono", Menlo, Consolas, monospace; background: var(--code); padding: .7em .9em; overflow-x: auto; }
ul.debian { columns: 18em; font-size: .9em; }
ol li { margin: .4em 0; }
`;

/** The whole page, self-contained. Without the list (no image built), its head and a line saying so. */
export function sourceHtml(sources: Sources | null, version: string): string {
  const body = sources ? parts(sources, version) : "<p><strong>The list of parts is not in this build</strong>: it is made from the system image, which was not built before the page.</p>";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${ownPolicy(PAGE_STYLE)}">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(SOURCE_TITLE)}</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<main>
${head(version, sources)}
${body}
</main>
</body>
</html>
`;
}

/** The page shown for it offline when the service worker has no copy (sw.js carries this text). */
export const SOURCE_OFFLINE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escapeHtml(SOURCE_TITLE)}</title>
<style>body { font: 16px/1.55 system-ui, sans-serif; max-width: 42em; margin: 2em auto; padding: 0 1.1em; }</style></head>
<body><h1>${escapeHtml(SOURCE_TITLE)}</h1><p>This page is not available offline. It opens once this browser is online again.</p></body></html>
`;
