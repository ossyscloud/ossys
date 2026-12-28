// matplotlib's list of the image's fonts, made at build time (fontlist.sh beside this file): matplotlib, built for
// OSSys, is run on the whole stack in Node with the fonts where the image has them, and the list its font manager
// writes is copied out with the names of the system's font files it found, for the image's /usr/share/matplotlib.
//
//   node toolchains/ports/matplotlib/fontlist.ts <out>
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pythonFiles } from "../../../packages/personalities/test/python-port.ts";
import { bootStack, type Stack } from "../../../packages/personalities/test/stack.ts";

/** FsOpenFlags (packages/abi; not reachable from here by its package name). */
const FsOpenFlags = { read: 1, write: 2, create: 4, truncate: 16 } as const;

const out = process.argv[2];
if (!out) throw new Error("usage: fontlist.ts <out>");

async function readBack(s: Stack, path: string): Promise<Uint8Array> {
  const f = await s.root.openAtAsync(path, FsOpenFlags.read, 0);
  if (!f.ok) throw new Error(`fontlist: no ${path} (${f.error})`);
  const chunks: Uint8Array[] = [];
  for (;;) { const r = await f.value.readAsync(1 << 20); if (!r.ok || r.value.length === 0) break; chunks.push(r.value); }
  await f.value.dropAsync();
  return Buffer.concat(chunks);
}

// (No list of the image's there: this is the scan that makes one.)
const files = pythonFiles({});
for (const name of Object.keys(files)) if (name.startsWith("usr/share/matplotlib/")) delete files[name];
const s = await bootStack(files);
const script = [
  "import json, os",
  "os.environ['MPLCONFIGDIR'] = '/tmp/mpl'",
  "import matplotlib.font_manager as f",
  "m = f.fontManager",
  "names = f._ossys_system_fonts()",
  "json.dump(names, open('/tmp/mpl/files', 'w'))",
  "print('fontlist', f.FontManager.__version__, len(m.ttflist), len(m.afmlist), len(names))",
].join("\n");
const f = await s.root.openAtAsync("tmp/fontlist.py", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
if (!f.ok) throw new Error(f.error);
await f.value.writeAsync(new TextEncoder().encode(`${script}\n`));
await f.value.dropAsync();
const said = await s.run("/bin/python /tmp/fontlist.py", 600_000);
const found = /^fontlist (\S+) (\d+) (\d+) (\d+)$/m.exec(said);
if (!found || Number(found[2]) === 0) throw new Error(`fontlist failed:\n${said}`);
mkdirSync(out, { recursive: true });
writeFileSync(join(out, `fontlist-v${found[1]}.json`), await readBack(s, `tmp/mpl/fontlist-v${found[1]}.json`));
writeFileSync(join(out, `fontlist-v${found[1]}.files`), await readBack(s, "tmp/mpl/files"));
console.log(`port: matplotlib's font list ${found[1]}: ${found[2]} fonts and ${found[3]} AFM files, ${found[4]} of them the system's`);
process.exit(0);
