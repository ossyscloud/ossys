// The proofs of make, Ninja and CMake inside OSSys (toolchains/ports/{make,ninja,cmake}), on the whole
// stack in Node, in the build environment after their recipes and toolchains/ports/llvm/package.sh:
//
//   node toolchains/ports/cmake/test/run.ts
//
// The tree is laid out as the image has it: the compiler from .cache/ports/llvm/root, make, ninja and
// cmake in /usr/bin, CMake's data in /usr/share/cmake-4.5, bash, sh and coreutils in /bin. Then, each
// timed, in bash scripts under /tmp:
//   make:  a two-file C program from a Makefile with a pattern rule, -j2, then nothing left to do;
//   ninja: a hand-written build.ninja, then nothing left to do;
//   cmake: test/c (C: a library, a program, configure_file, add_custom_command) and test/cxx (the
//          same in C++) configured and built with the Ninja generator (the default) and with Unix
//          Makefiles, and the programs run;
//   self-hosting: zlib (the zlib port's tarball, if fetched) built by its own configure and Makefile with
//          clang and make, and its tests (example, minigzip) run by `make test`.
// Prints each step's time and output, and a summary of what passed; exits 1 if anything failed.
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { boot, install, root } from "../../../../packages/personalities/conformance/harness.ts";
import type { Stack } from "../../../../packages/personalities/test/stack.ts";

const ports = new URL(".cache/ports/", root);
const out = new URL("out/", ports);
const llvm = new URL("llvm/root/", ports);
const here = new URL("./", import.meta.url);
const series = "4.5";

async function mkdirs(s: Stack, path: string): Promise<void> {
  const parts = path.split("/").filter(Boolean);
  for (let i = 1; i <= parts.length; i++) await s.root.createDirAtAsync(parts.slice(0, i).join("/"), 0o755);
}
/** Copies a directory of the machine into the tree: files with their mode, symbolic links as links. */
async function copyTree(s: Stack, from: string, to: string): Promise<number> {
  await mkdirs(s, to);
  let n = 0;
  for (const name of readdirSync(from)) {
    const full = `${from}/${name}`;
    const at = to ? `${to}/${name}` : name;
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      const r = await s.root.symlinkAtAsync(readlinkSync(full, "utf8"), at);
      if (!r.ok) throw new Error(`symlink ${at}: ${r.error}`);
    } else if (st.isDirectory()) n += await copyTree(s, full, at);
    else { await install(s, at, readFileSync(full), st.mode & 0o777); n++; }
  }
  return n;
}

const results: [string, boolean][] = [];
async function step(s: Stack, what: string, script: string, check: (out: string) => boolean, timeoutMs = 900_000): Promise<string> {
  await install(s, "tmp/step.sh", new TextEncoder().encode(`set -e\n${script}\n`), 0o644);
  const t0 = performance.now();
  let text: string;
  try { text = await s.run("/bin/bash /tmp/step.sh", timeoutMs); } catch (e) { text = `TIMEOUT ${(e as Error).message.slice(-3000)}`; }
  const ms = Math.round(performance.now() - t0);
  text = text.replaceAll("\r\n", "\n");
  const ok = !/Return code/.test(text) && !text.startsWith("TIMEOUT") && check(text);
  results.push([`${what} (${ms} ms)`, ok]);
  console.log(`--- ${what}: ${ms} ms ${ok ? "ok" : "FAILED"}\n${text.trimEnd()}`);
  return text;
}

const haveCmake = existsSync(new URL("usr/bin/cmake", out));
if (!haveCmake) console.log("no cmake (.cache/ports/out/usr/bin/cmake): only make and ninja are tried");
for (const [what, file] of [["make", "out/usr/bin/make"], ["ninja", "out/usr/bin/ninja"], ["the compiler", "llvm/root/usr/bin/llvm"]] as const) {
  if (!existsSync(new URL(file, ports))) { console.log(`no ${what} (.cache/ports/${file}): build it first`); process.exit(1); }
}

const s = await boot();
const t0 = performance.now();
// bash, sh and coreutils under its hundred names (links to the one program, which tells them apart by name).
await install(s, "bin/coreutils", readFileSync(new URL("bin/coreutils", out)));
for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) {
  if (["echo", "cat", "true", "false", "env"].includes(name)) continue;
  await s.root.symlinkAtAsync("coreutils", `bin/${name}`);
}
for (const tool of ["grep", "sed"]) if (existsSync(new URL(`bin/${tool}`, out))) await install(s, `bin/${tool}`, readFileSync(new URL(`bin/${tool}`, out)));
const compiler = await copyTree(s, llvm.pathname.replace(/\/$/, ""), "");
for (const tool of haveCmake ? ["make", "ninja", "cmake"] : ["make", "ninja"]) await install(s, `usr/bin/${tool}`, readFileSync(new URL(`usr/bin/${tool}`, out)));
const data = haveCmake ? await copyTree(s, new URL(`usr/share/cmake-${series}`, out).pathname, `usr/share/cmake-${series}`) : 0;
for (const project of ["c", "cxx", "make", "ninja"]) await copyTree(s, new URL(project, here).pathname, `tmp/src/${project}`);
console.log(`tree laid out in ${Math.round(performance.now() - t0)} ms: the compiler ${compiler} files, CMake's data ${data} files`);

await step(s, "versions", `make --version | head -1; ninja --version; ${haveCmake ? "cmake --version | head -1; " : ""}uname -s`, (o) => /GNU Make 4\.4\.1/.test(o) && /1\.13\.2/.test(o) && (!haveCmake || /cmake version 4\.5\.1/.test(o)));
await step(s, "make -j2: a pattern rule, two files", "cp -r /tmp/src/make /tmp/m && cd /tmp/m && make -j2 && ./hello && make", (o) => o.includes("hello from make, 3") && /Nothing to be done|is up to date/.test(o));
await step(s, "ninja: a hand-written build.ninja", "cp -r /tmp/src/ninja /tmp/n && cd /tmp/n && ninja && ./hello && ninja", (o) => o.includes("hello from ninja, 3") && o.includes("no work to do"));
for (const [gen, flag, tool] of !haveCmake ? [] : [["Ninja", "", "ninja"], ["Unix Makefiles", '-G "Unix Makefiles"', "make"]] as const) {
  const dir = tool === "ninja" ? "bn" : "bm";
  await step(s, `cmake configure, C, ${gen}`, `cd /tmp/src/c && cmake -S . -B /tmp/c-${dir} ${flag}`, (o) => o.includes("Build files have been written") && o.includes("platform: ossys wasm32, ar /usr/bin/llvm-ar, shared libraries FALSE, try_run 1"));
  await step(s, `cmake --build, C, ${gen}`, `cmake --build /tmp/c-${dir} && /tmp/c-${dir}/hello`, (o) => o.includes("hello from C: greet 42, generated, version 1.2.3"));
  await step(s, `cmake configure, C++, ${gen}`, `cd /tmp/src/cxx && cmake -S . -B /tmp/cxx-${dir} ${flag}`, (o) => o.includes("Build files have been written"));
  await step(s, `cmake --build, C++, ${gen}`, `cmake --build /tmp/cxx-${dir} && /tmp/cxx-${dir}/hello`, (o) => o.includes("hello from C++: 55, generated, version 2.0"));
  await step(s, `cmake --build again (nothing to do), C++, ${gen}`, `cmake --build /tmp/cxx-${dir}`, () => true);
}
// Self-hosting (toolchains/ports/llvm/NOTES.md, stage 6): zlib by its own configure script and Makefile.
const zlib = new URL("zlib-1.4.tar.gz", ports);
if (existsSync(zlib)) {
  const n = await untar(s, gunzipSync(readFileSync(zlib)), "tmp/zlib");
  console.log(`zlib 1.4: ${n} files unpacked`);
  await step(s, "self-hosting: zlib's configure, make and make test", "cd /tmp/zlib/zlib-1.4 && CC=clang AR=llvm-ar RANLIB=true CFLAGS=-O2 ./configure --static && make -j2 && make test",
    (o) => o.includes("*** zlib test OK ***"));
} else console.log("(no .cache/ports/zlib-1.4.tar.gz: the zlib recipe fetches it)");

console.log("\nsummary:");
for (const [what, ok] of results) console.log(`  ${ok ? "ok    " : "FAILED"} ${what}`);
process.exit(haveCmake && results.every(([, ok]) => ok) ? 0 : 1);

/** Unpacks a tar archive (ustar: regular files and directories) into the tree. */
async function untar(s: Stack, tar: Uint8Array, to: string): Promise<number> {
  const text = (at: number, len: number) => Buffer.from(tar.subarray(at, at + len)).toString("utf8").replace(/\0.*$/s, "");
  let n = 0;
  for (let at = 0; at + 512 <= tar.length;) {
    const name = text(at, 100);
    if (!name) break;
    const prefix = text(at + 345, 155);
    const size = parseInt(text(at + 124, 12).trim() || "0", 8);
    const mode = parseInt(text(at + 100, 8).trim() || "644", 8);
    const type = String.fromCharCode(tar[at + 156]!);
    const path = `${to}/${prefix ? `${prefix}/` : ""}${name}`.replace(/\/$/, "");
    if (type === "5") await mkdirs(s, path);
    else if (type === "0" || type === "\0") {
      await mkdirs(s, path.slice(0, path.lastIndexOf("/")));
      await install(s, path, tar.slice(at + 512, at + 512 + size), mode & 0o777);
      n++;
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return n;
}
