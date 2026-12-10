// Runs a bash script on the whole stack, with the ports' tools installed (coreutils, grep, sed, awk, find, xargs, tar, gzip, and
// with PYTHON=1 or GIT=1 those too):
//   node packages/personalities/conformance/shell.ts 'ls -l /bin | head -3; nproc'
import { readdirSync, readFileSync, statSync } from "node:fs";
import { boot, install, root } from "./harness.ts";

const s = await boot();
const out = new URL(".cache/ports/out/", root);
const coreutils = readFileSync(new URL("bin/coreutils", out));
for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) await install(s, `bin/${name}`, coreutils);
await install(s, "bin/grep", readFileSync(new URL("bin/grep", out)));
for (const name of ["sed", "awk", "find", "xargs", "tar", "gzip", "gunzip", "zcat"]) await install(s, `bin/${name}`, readFileSync(new URL(`bin/${name}`, out)));
if (process.env.GIT) for (const name of ["git", "git-upload-pack", "git-receive-pack"]) await install(s, `bin/${name}`, readFileSync(new URL(`bin/${name}`, out)));
if (process.env.PYTHON) {
  await install(s, "bin/python", readFileSync(new URL("bin/python", out)));
  const copy = async (dir: URL, prefix: string) => {
    for (const name of readdirSync(dir)) {
      const url = new URL(name, dir);
      if (statSync(url).isDirectory()) { await s.root.createDirAtAsync(`${prefix}/${name}`, 0o755).catch(() => {}); await copy(new URL(`${name}/`, dir), `${prefix}/${name}`); }
      else await install(s, `${prefix}/${name}`, readFileSync(url), 0o644);
    }
  };
  for (const d of ["usr"]) { await s.root.createDirAtAsync(d, 0o755).catch(() => {}); await copy(new URL("usr/", out), "usr"); }
}
await install(s, "tmp/script.sh", new TextEncoder().encode(`${process.argv[2] ?? "true"}\n`), 0o644);
console.log(await s.run("/bin/bash /tmp/script.sh", 120_000));
process.exit(0);
