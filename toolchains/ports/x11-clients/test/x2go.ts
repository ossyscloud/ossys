// The x2go front end's test (programs/system/x2go.c), inside OSSys on the whole stack in Node. There is
// no X2Go server and none is contacted: ssh is a stand-in (x2go-fake-ssh) that answers the x2go* commands
// with canned text and plays the far end of the forwarded connection; nxproxy is first a stand-in
// (x2go-fake-nxproxy), then the real one from the nx-libs port when it is built. The checks are in
// x2go.sh beside this file. In the build environment, after `pnpm programs` (or the ossys-cc line below):
//
//   node toolchains/ports/x11-clients/test/x2go.ts
//
// X_TIMEOUT (seconds, default 300) bounds the whole run; X_SCRIPT names another bash script to run in x2go.sh's place.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { boot, install, root } from "../../../../packages/personalities/conformance/harness.ts";

const here = new URL(".", import.meta.url);
const out = new URL(".cache/ports/out/bin/", root);
const built = new URL(".cache/programs/system/x2go.wasm", root);
execFileSync(new URL("toolchains/musl/ossys-cc", root).pathname,
  ["-O2", "-Wall", "-Wextra", "-Werror", "-Wl,--strip-all", "-o", built.pathname, new URL("programs/system/x2go.c", root).pathname], { stdio: "inherit" });

mkdirSync(new URL(".cache/programs/x11-clients/", root), { recursive: true });
const s = await boot();
const coreutils = readFileSync(new URL("coreutils", out));
for (const name of ["sleep", "mkdir", "cat", "rm", "head", "tail", "wc", "seq", "cut", "tr", "timeout", "env"]) await install(s, `bin/${name}`, coreutils);
for (const name of ["grep", "sed"]) await install(s, `bin/${name}`, readFileSync(new URL(name, out)));
await install(s, "bin/x2go", readFileSync(built));
await s.root.createDirAtAsync("tmp", 0o777).catch(() => {});
await install(s, "usr/bin/x2go-fake-ssh", readFileSync(new URL("x2go-fake-ssh", here)));
await install(s, "usr/bin/x2go-fake-nxproxy", readFileSync(new URL("x2go-fake-nxproxy", here)));
await install(s, "usr/bin/x2go-fake-xserver", readFileSync(new URL("x2go-fake-xserver", here)));
// For the last part: the real nxproxy, and Xvfb for it to find (with its keymap and xstart, as run.ts has them).
const dev = new URL(".cache/ports/dev/", root);
const nxproxy = new URL("bin/nxproxy", dev);
if (existsSync(nxproxy) && existsSync(new URL("bin/Xvfb", dev))) {
  await install(s, "usr/bin/nxproxy", readFileSync(nxproxy));
  await install(s, "bin/Xvfb", readFileSync(new URL("bin/Xvfb", dev)));
  for (const d of ["usr/share", "usr/share/X11", "usr/share/X11/xkb", "usr/share/X11/xkb/compiled"]) await s.root.createDirAtAsync(d, 0o755).catch(() => {});
  await install(s, "usr/share/X11/xkb/compiled/ossys.xkm", readFileSync(new URL("share/X11/xkb/compiled/ossys.xkm", dev)), 0o644);
  const xstart = new URL(".cache/programs/x11-clients/xstart.wasm", root);
  execFileSync(new URL("toolchains/musl/ossys-cc", root).pathname, ["-O2", "-Wall", `-I${new URL("packages/c/include", root).pathname}`, "-o", xstart.pathname,
    new URL("toolchains/ports/xorg-server/test/xstart.c", root).pathname, new URL("packages/c/ossys.c", root).pathname], { stdio: "inherit" });
  await install(s, "bin/xstart", readFileSync(xstart));
} else console.log("(no nxproxy or Xvfb: build components/ossys-gnu/ports/nx-libs and xorg-server for the last part)");
await install(s, "tmp/x2go.sh", readFileSync(process.env.X_SCRIPT ?? new URL("x2go.sh", here)), 0o644);

const t = performance.now();
const text = (await s.run("/bin/bash /tmp/x2go.sh", Number(process.env.X_TIMEOUT ?? 300) * 1000)).replaceAll("\r\n", "\n").trimEnd();
console.log(text);
console.log(`[whole run ${Math.round(performance.now() - t)} ms]`);
const oks = (text.match(/^ok /gm) ?? []).length;
const fails = (text.match(/^FAIL /gm) ?? []).length;
const done = /^x2go\.sh: finished/m.test(text);
console.log(`${oks} ok, ${fails} failed${done ? "" : ", did not finish"}`);
const passed = done && fails === 0 && oks > 0;
console.log(passed ? "PASS" : "FAIL");
process.exit(passed ? 0 : 1);
