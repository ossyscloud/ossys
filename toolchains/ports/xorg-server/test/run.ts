// The Xvfb kill test: starts Xvfb inside OSSys on the whole stack in
// Node (by xstart.c, which times its start-up), runs xclient.c (a raw-protocol X client) against it in
// the same instance, and reports the client's checks and figures and what the server holds. Needs the xorg-server recipe built first
// (toolchains/ports/xorg-server/build.sh, after the X library recipes). In the build environment:
//
//   node toolchains/ports/xorg-server/test/run.ts
//
// XVFB_ARGS adds arguments to the server's command line; XVFB names another build of the server to run.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { boot, install, root } from "../../../../packages/personalities/conformance/harness.ts";

const here = new URL(".", import.meta.url);
const dev = new URL(".cache/ports/dev/", root);
const built = new URL(".cache/programs/xvfb/", root);
mkdirSync(built, { recursive: true });
const cc = new URL("toolchains/musl/ossys-cc", root).pathname;
const client = new URL("xclient.wasm", built);
execFileSync(cc, ["-O2", "-Wall", "-o", client.pathname, new URL("xclient.c", here).pathname], { stdio: "inherit" });
const starter = new URL("xstart.wasm", built);
execFileSync(cc, ["-O2", "-Wall", `-I${new URL("packages/c/include", root).pathname}`, "-o", starter.pathname,
  new URL("xstart.c", here).pathname, new URL("packages/c/ossys.c", root).pathname], { stdio: "inherit" });

const xvfb = process.env.XVFB ? new URL(`file://${process.env.XVFB}`) : new URL("bin/Xvfb", dev);
console.log(`Xvfb: ${statSync(xvfb).size} bytes; xclient: ${statSync(client).size} bytes`);
const s = await boot();
const out = new URL(".cache/ports/out/", root);
const coreutils = readFileSync(new URL("bin/coreutils", out));
for (const name of ["date", "sleep", "mkdir", "ls", "cat", "grep", "rm"]) {
  if (name === "grep") await install(s, "bin/grep", readFileSync(new URL("bin/grep", out)));
  else await install(s, `bin/${name}`, coreutils);
}
await install(s, "bin/Xvfb", readFileSync(xvfb));
await install(s, "bin/xclient", readFileSync(client));
await install(s, "bin/xstart", readFileSync(starter));
await install(s, "bin/true", coreutils);
for (const dir of ["tmp", "usr/share", "usr/share/X11", "usr/share/X11/xkb", "usr/share/X11/xkb/compiled"]) {
  await s.root.createDirAtAsync(dir, 0o777).catch(() => {});
}
await install(s, "usr/share/X11/xkb/compiled/ossys.xkm", readFileSync(new URL("share/X11/xkb/compiled/ossys.xkm", dev)), 0o644);

const args = `:1 -screen 0 1280x800x24 -noreset ${process.env.XVFB_ARGS ?? ""}`;
// The server is started twice by xstart (by its path, no fork): the first start compiles the program,
// the second finds it in the kernel's compiled-program cache. The client runs against the first.
const script = `
/bin/xstart ${args} || exit 1
pid=$(cat /tmp/xvfb.pid)
/bin/xclient
rc=$?
echo "--- server /proc/$pid/status"
grep -E '^(Name|State|Vm)' /proc/$pid/status
kill $pid
while [ -e /proc/$pid/status ]; do sleep 0.05; done
echo "--- second start"
/bin/xstart ${args} || exit 1
kill $(cat /tmp/xvfb.pid)
exit $rc
`;
await install(s, "tmp/run.sh", new TextEncoder().encode(script), 0o644);
const t = performance.now();
const raw = await s.run("/bin/bash /tmp/run.sh", Number(process.env.XVFB_TIMEOUT ?? 120) * 1000);
console.log(raw.replaceAll("\r\n", "\n").trimEnd());
console.log(`[whole run ${Math.round(performance.now() - t)} ms]`);
const passed = /xclient: all passed/.test(raw);
console.log(passed ? "PASS" : "FAIL");
process.exit(passed ? 0 : 1);
