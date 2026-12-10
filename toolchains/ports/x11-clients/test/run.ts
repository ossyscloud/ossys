// The X client test: the client libraries and the first X
// programs, built with ossys-cc, run inside OSSys on the whole stack in Node against Xvfb (the headless
// server). It installs the staged tree (.cache/ports/x11/root: the programs in /usr/bin and
// their data in /usr/share/X11), Xvfb and its keymap, xcheck.c (an Xlib program that reads pixels back with
// GetImage and drives input through XTEST) and a few tools, then runs test.sh beside this file in bash
// and reports its "ok"/"FAIL" lines. Needs the X recipes built first (x11-clients/build-all.sh, after the
// server's). In the build environment:
//
//   node toolchains/ports/x11-clients/test/run.ts
//
// X_TIMEOUT (seconds, default 300) bounds the whole run; X_SCRIPT names another bash script to run in
// test.sh's place (for trying things out with everything installed).
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { boot, install, root } from "../../../../packages/personalities/conformance/harness.ts";
import type { Stack } from "../../../../packages/personalities/test/stack.ts";

const here = new URL(".", import.meta.url);
const ports = new URL(".cache/ports/", root);
const dev = new URL("dev/", ports);
const staged = new URL("x11/root/", ports);
const built = new URL(".cache/programs/x11-clients/", root);
mkdirSync(built, { recursive: true });
const cc = new URL("toolchains/musl/ossys-cc", root).pathname;
const pc = new URL("toolchains/ports/xorgproto/pkg-config", root).pathname;
const pcEnv = { ...process.env, PKG_CONFIG_LIBDIR: `${new URL("lib/pkgconfig", dev).pathname}:${new URL("share/pkgconfig", dev).pathname}` };
const libs = execFileSync(pc, ["--static", "--cflags", "--libs", "x11", "xtst"], { env: pcEnv }).toString().trim().split(/\s+/);

const xcheck = new URL("xcheck.wasm", built);
execFileSync(cc, ["-O2", "-Wall", `-I${new URL("include", dev).pathname}`, `-L${new URL("lib", dev).pathname}`, "-o", xcheck.pathname,
  new URL("xcheck.c", here).pathname, ...libs], { stdio: "inherit" });
const xstart = new URL("xstart.wasm", built);
execFileSync(cc, ["-O2", "-Wall", `-I${new URL("packages/c/include", root).pathname}`, "-o", xstart.pathname,
  new URL("toolchains/ports/xorg-server/test/xstart.c", root).pathname, new URL("packages/c/ossys.c", root).pathname], { stdio: "inherit" });

/** Creates each directory of a path relative to the root (ignoring those that exist). */
async function dirs(s: Stack, path: string): Promise<void> {
  let at = "";
  for (const part of path.split("/").filter(Boolean)) {
    at = at ? `${at}/${part}` : part;
    await s.root.createDirAtAsync(at, 0o755).catch(() => {});
  }
}

/** Copies a host directory into the stack at `to`, recursively, symbolic links as links; returns the bytes copied. */
async function tree(s: Stack, from: string, to: string, keep: (name: string) => boolean = () => true): Promise<number> {
  await dirs(s, to);
  let bytes = 0;
  for (const name of readdirSync(from)) {
    const p = `${from}/${name}`;
    const st = lstatSync(p);
    if (st.isSymbolicLink()) {
      const made = await s.root.symlinkAtAsync(readlinkSync(p), `${to}/${name}`);
      if (!made.ok) throw new Error(`symlink ${to}/${name}: ${made.error}`);
    } else if (st.isDirectory()) bytes += await tree(s, p, `${to}/${name}`, keep);
    else if (st.isFile() && keep(p)) {
      const b = readFileSync(p);
      await install(s, `${to}/${name}`, b, st.mode & 0o111 ? 0o755 : 0o644);
      bytes += b.length;
    }
  }
  return bytes;
}

const s = await boot();
const out = new URL("out/bin/", ports);
const coreutils = readFileSync(new URL("coreutils", out));
for (const name of ["sleep", "mkdir", "ls", "cat", "rm", "head", "tail", "wc", "sha256sum", "seq", "sort", "uname", "cp", "stat", "cut"]) {
  await install(s, `bin/${name}`, coreutils);
}
for (const name of ["grep", "sed"]) await install(s, `bin/${name}`, readFileSync(new URL(name, out)));
await install(s, "bin/Xvfb", readFileSync(new URL("bin/Xvfb", dev)));
await install(s, "bin/xstart", readFileSync(xstart));
await install(s, "bin/xcheck", readFileSync(xcheck));
await dirs(s, "tmp");
await s.root.createDirAtAsync("tmp", 0o777).catch(() => {});

// The staged tree: what the image would carry.
const sizes: string[] = [];
for (const name of readdirSync(new URL("usr/bin", staged))) {
  const st = lstatSync(new URL(`usr/bin/${name}`, staged));
  sizes.push(st.isSymbolicLink() ? `${name} (link)` : `${name} ${st.size}`);
}
console.log(`programs (bytes): ${sizes.join(", ")}`);
const shareBytes = await tree(s, new URL("usr/share", staged).pathname, "usr/share");
const binBytes = await tree(s, new URL("usr/bin", staged).pathname, "usr/bin");
console.log(`staged tree: ${binBytes} bytes of programs, ${shareBytes} bytes of data`);
await dirs(s, "usr/share/X11/xkb/compiled");
await install(s, "usr/share/X11/xkb/compiled/ossys.xkm", readFileSync(new URL("share/X11/xkb/compiled/ossys.xkm", dev)), 0o644);

// The keymap sources for xkbcomp (xkeyboard-config is not ported: the build machine's copy, only the
// parts the US keymap reads), and the keymap description the server's recipe compiles.
const xkb = "/usr/share/X11/xkb";
if (existsSync(`${xkb}/symbols/us`)) {
  let n = 0;
  for (const d of ["keycodes", "types", "compat"]) n += await tree(s, `${xkb}/${d}`, `usr/share/X11/xkb/${d}`);
  n += await tree(s, `${xkb}/symbols`, "usr/share/X11/xkb/symbols", (p) => !p.slice(`${xkb}/symbols/`.length).includes("/"));
  await dirs(s, "usr/share/X11/xkb/geometry");
  await install(s, "usr/share/X11/xkb/geometry/pc", readFileSync(`${xkb}/geometry/pc`), 0o644);
  console.log(`xkb sources for the test: ${n} bytes`);
}
await install(s, "tmp/ossys.xkb", new TextEncoder().encode(`xkb_keymap {
  xkb_keycodes { include "evdev+aliases(qwerty)" };
  xkb_types { include "complete" };
  xkb_compat { include "complete" };
  xkb_symbols { include "pc+us+inet(evdev)" };
  xkb_geometry { include "pc(pc105)" };
};
`), 0o644);
// For twm's fork check: F1 starts a program (f.exec runs it with system(), a fork and exec of /bin/sh -c,
// and waits: hence the "&").
await install(s, "tmp/twmrc", new TextEncoder().encode(`"F1" = : all : f.exec "/usr/bin/xclock -title forked -geometry 100x100+1100+60 &"\n`), 0o644);
await install(s, "tmp/test.sh", readFileSync(process.env.X_SCRIPT ?? new URL("test.sh", here)), 0o644);

const t = performance.now();
const raw = await s.run("/bin/bash /tmp/test.sh", Number(process.env.X_TIMEOUT ?? 300) * 1000);
const text = raw.replaceAll("\r\n", "\n").trimEnd();
console.log(text);
console.log(`[whole run ${Math.round(performance.now() - t)} ms]`);
const oks = (text.match(/^ok /gm) ?? []).length;
const fails = (text.match(/^FAIL /gm) ?? []).length;
const done = /^test\.sh: finished/m.test(text);
console.log(`${oks} ok, ${fails} failed${done ? "" : ", did not finish"}`);
const passed = done && fails === 0 && oks > 0;
console.log(passed ? "PASS" : "FAIL");
process.exit(passed ? 0 : 1);
