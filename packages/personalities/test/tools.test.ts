// The everyday tools ported beside coreutils (less, ncurses' tput and clear, which, file, tree, column, bzip2, xz, zip,
// unzip; NeoMutt and Alpine), each run once on the whole stack in Node. The components' tools are tested by their
// components (components/<name>/tests/tools.test.ts): ossys-gnu's diffutils, patch, procps, psmisc, rsync, wget, Lynx
// and xplanet; ossys-lgpl's calc, gnuplot and Graphviz; ossys-agpl's Ghostscript, with qpdf and lpr.
// Skipped if they are not built (pnpm ports).
import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { bootStack, type Stack } from "./stack.ts";

const out = new URL("../../../.cache/ports/out/", import.meta.url);
const ready = ["usr/bin/less", "usr/bin/diff", "usr/bin/file", "usr/bin/top", "usr/bin/killall", "bin/xz", "bin/bzip2", "usr/bin/zip", "usr/bin/rsync", "usr/bin/wget"]
  .every((p) => existsSync(new URL(p, out)));

const BIN = ["bzip2", "bunzip2", "bzcat", "xz", "unxz", "xzcat"];
const USR_BIN = ["less", "lessecho", "diff", "cmp", "diff3", "sdiff", "patch", "clear", "tput", "tset", "which", "file", "tree", "column",
  "pgrep", "pkill", "pidof", "top", "watch", "killall", "pstree", "zip", "unzip", "zipinfo", "rsync", "wget"];
// The terminal mail readers and Lynx, each tested only if built.
const MAIL_WEB = ["usr/bin/alpine", "usr/bin/pico", "usr/bin/neomutt", "usr/bin/lynx", "etc/lynx.cfg"];
const built = (p: string) => existsSync(new URL(p, out));

function files(): Record<string, URL> {
  const f: Record<string, URL> = {};
  for (const name of ["bash", "sh", "grep", "sed", "awk", "tar", "gzip"]) f[`bin/${name}`] = new URL(`bin/${name}`, out);
  for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) f[`bin/${name}`] = new URL("bin/coreutils", out);
  for (const name of [...BIN, "ps"]) f[`bin/${name}`] = new URL(`bin/${name}`, out);
  for (const name of USR_BIN) f[`usr/bin/${name}`] = new URL(`usr/bin/${name}`, out);
  f["usr/share/misc/magic.mgc"] = new URL("usr/share/misc/magic.mgc", out);
  for (const p of [...MAIL_WEB]) if (existsSync(new URL(p, out))) f[p] = new URL(p, out);
  return f;
}

let s: Stack;

beforeAll(async () => {
  if (!ready) return;
  s = await bootStack(files(), {}, { mounts: "/=memfs /dev=devfs /proc=procfs" });
}, 120_000);

/** Runs a script with bash from the Supervisor and returns what it printed. */
async function bash(script: string, on: Stack = s, timeout = 60_000): Promise<string> {
  const f = await on.root.openAtAsync("tmp/script.sh", FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o644);
  if (!f.ok) throw new Error(f.error);
  await f.value.writeAsync(new TextEncoder().encode(`cd /tmp\n${script}\n`));
  await f.value.dropAsync();
  return on.run("/bin/bash /tmp/script.sh", timeout);
}

describe.skipIf(!ready)("the everyday tools", () => {
  it("less shows a short file and leaves (-F), and pages nothing into a pipe; tput and clear know the terminal", async () => {
    const shown = await bash("seq 1 3 > f; less -FX f; echo end; seq 1 2 | less | cat; tput cols; tput colors; clear | od -An -c | tr -s ' ' | head -1");
    // (On the terminal less adds its escapes, keypad mode and the end of each line's attributes.)
    expect(shown.replaceAll("\x1b", "~").replace(/~(\[[0-9;?]*[a-zA-Z]|[=>])|\r/g, "")).toBe("1\n2\n3\nend\n1\n2\n80\n256\n 033 [ H 033 [ 2 J 033 [ 3 J\n");
  }, 60_000);

  it("which, file, tree and column", async () => {
    expect(await bash([
      "which less tar; mkdir -p t/d; echo hi > t/a.txt; printf '\\x89PNG\\r\\n\\x1a\\n' > t/d/p.png; echo '#!/bin/sh' > t/s",
      "file t/a.txt t/d t/s /bin/xz | tr -s ' '; tree --noreport t | sed 's/\\xc2\\xa0/ /g'; printf 'name size\\nalpha 1\\nb 22\\n' | column -t",
    ].join("\n"))).toBe("/usr/bin/less\n/bin/tar\nt/a.txt: ASCII text\nt/d: directory\nt/s: POSIX shell script, ASCII text executable\n/bin/xz: WebAssembly (wasm) binary version 0x1 (MVP module)\nt\n├── a.txt\n├── d\n│   └── p.png\n└── s\nname   size\nalpha  1\nb      22\n");
  }, 60_000);

  it("bzip2, xz, tar -j and -J, zip and unzip round trips", async () => {
    expect(await bash([
      "mkdir -p ar/d; seq 1 2000 > ar/n; echo hi > ar/d/h; ln -s n ar/l",
      "bzip2 -k ar/n && xz -k ar/n && bzcat ar/n.bz2 | cmp - ar/n && xz -dc ar/n.xz | cmp - ar/n && echo compressed; rm ar/n.bz2 ar/n.xz",
      "tar -cjf a.tbz ar && tar -cJf a.txz ar && mkdir j J && tar -xjf a.tbz -C j && tar -xJf a.txz -C J && diff -r ar j/ar && diff -r ar J/ar && echo tar",
      "zip -qry a.zip ar && mkdir z && unzip -q a.zip -d z && diff -r ar z/ar && readlink z/ar/l && zipinfo -1 a.zip | sort | head -2",
    ].join("\n"))).toBe("compressed\ntar\nn\nar/\nar/d/\n");
  }, 60_000);

  it.skipIf(!built("usr/bin/neomutt") || !built("usr/bin/alpine"))("neomutt and alpine say their versions, and neomutt shows and keeps a mailbox on the terminal", async () => {
    const shown = await bash([
      "neomutt -v | head -1; alpine -v 2>&1 | head -1",
      "printf 'From a@b Mon Jan  1 00:00:00 2026\\nFrom: a@b\\nSubject: Hello there\\n\\nbody\\n\\n' > mb",
      "HOME=/tmp TERM=xterm neomutt -n -F /dev/null -f /tmp/mb -e 'set folder=/tmp' -e 'push q'; echo status=$?; grep -c '^Status: O' mb",
    ].join("\n"));
    expect(shown).toMatch(/^NeoMutt 20260616\n[\s\S]*Alpine 2\.26[\s\S]*Hello there[\s\S]*1 kept, 0 deleted[\s\S]*status=0\n1\n$/);
  }, 60_000);
});
