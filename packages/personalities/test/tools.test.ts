// The everyday tools ported beside coreutils (less, ncurses' tput and clear, which, file, tree, column, bzip2, xz, zip,
// unzip, jq, bc and dc, tmux, perl; NeoMutt and Alpine), each run once on the whole stack in Node. The components' tools are tested by their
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
// jq, bc and dc, and tmux with the terminal descriptions it installs, each tested only if built.
const TERMINFO = ["t/tmux", "t/tmux-256color", "s/screen", "s/screen-256color"].map((t) => `usr/share/terminfo/${t}`);
// perl, with the modules of its library the test uses (each file is fetched only when read in the image too).
const PERL_LIB = ["Carp", "Digest/base", "Exporter", "Tie/Hash", "XSLoader", "bytes", "constant", "integer", "overloading", "strict", "vars",
  "warnings", "warnings/register", ...["Cwd", "Data/Dumper", "Digest/SHA", "Fcntl", "List/Util", "POSIX"].map((m) => `linux-64int/${m}`)]
  .map((m) => `usr/lib/perl5/5.44.0/${m}.pm`);
const EVERYDAY = ["usr/bin/jq", "usr/bin/bc", "usr/bin/dc", "usr/bin/tmux", ...TERMINFO, "usr/bin/perl", ...PERL_LIB];

function files(): Record<string, URL> {
  const f: Record<string, URL> = {};
  for (const name of ["bash", "sh", "grep", "sed", "awk", "tar", "gzip"]) f[`bin/${name}`] = new URL(`bin/${name}`, out);
  for (const name of readFileSync(new URL("coreutils.names", out), "utf8").split("\n").filter(Boolean)) f[`bin/${name}`] = new URL("bin/coreutils", out);
  for (const name of [...BIN, "ps"]) f[`bin/${name}`] = new URL(`bin/${name}`, out);
  for (const name of USR_BIN) f[`usr/bin/${name}`] = new URL(`usr/bin/${name}`, out);
  f["usr/share/misc/magic.mgc"] = new URL("usr/share/misc/magic.mgc", out);
  for (const p of [...MAIL_WEB, ...EVERYDAY]) if (existsSync(new URL(p, out))) f[p] = new URL(p, out);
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

  it.skipIf(!built("usr/bin/jq") || !built("usr/bin/bc"))("jq filters a document; bc and dc compute, and bc goes on after an error", async () => {
    expect(await bash([
      `echo '{"a":[1,2,{"b":"xy"}],"n":100000000000000000001}' | jq -cM '.a[2].b, ([.a[]|numbers]|add), (.a[2].b|test("^x.$")), .n, [paths|length]'`,
      "echo 'scale=20; 4*a(1); 2^100; define f(n) { if (n < 2) return 1; return n*f(n-1) }; f(25)' | bc -l",
      // (Interactive, -i, bc leaves an error by a jump back to its loop and reads on.)
      "printf '1/0\\n7%%3\\n' | bc -iq 2>&1; echo '2 3 + p 10 k 2 v p' | dc",
    ].join("\n"))).toBe('"xy"\n3\ntrue\n100000000000000000001\n[1,2,2,2,3,1]\n3.14159265358979323844\n1267650600228229401496703205376\n15511210043330985984000000\n\nMath error: divide by 0\n    0: (main)\n\n1\n5\n1.4142135623\n');
  }, 60_000);

  it.skipIf(!built("usr/bin/tmux"))("tmux: a detached session runs a command sent to it, its pane is captured, and a client attached in another pane sees it", async () => {
    const shown = await bash([
      "export HOME=/tmp TERM=xterm-256color",
      "tmux new-session -d -s t -x 60 -y 10 && tmux new-session -d -s outer -x 70 -y 12 && echo started",
      "until tmux capture-pane -p -t t | grep -q '\\$'; do sleep 0.1; done",
      "tmux send-keys -t t 'echo $((6*7)) $TERM; tput colors' Enter",
      "until tmux capture-pane -p -t t > pane && grep -q '^256' pane; do sleep 0.1; done; grep -E '^(42|256)' pane",
      // (A client attached from a pane of the other session: a terminal of its own, a pseudo-terminal.)
      "tmux send-keys -t outer 'TMUX= tmux attach -t t' Enter",
      "until [ \"$(tmux display -p -t t '#{session_attached}')\" = 1 ]; do sleep 0.1; done; tmux display -p -t t '#{window_width}x#{window_height}'",
      "tmux kill-session -t t; until tmux capture-pane -p -t outer | grep -q exited; do sleep 0.1; done; echo exited; tmux kill-server; echo killed=$?",
      "tmux ls 2>&1 | sed 's/ on .*//'",
    ].join("\n"));
    expect(shown).toBe("started\n42 tmux-256color\n256\n70x11\nexited\nkilled=0\nno server running\n");
  }, 60_000);

  it.skipIf(!built("usr/bin/perl"))("perl runs a regular expression, its static extensions and modules, and starts programs", async () => {
    expect(await bash([
      "cat > p.pl <<'EOF'",
      "use strict; use warnings; use List::Util qw(sum max); use POSIX qw(floor); use Data::Dumper; use Digest::SHA qw(sha1_hex);",
      "$Data::Dumper::Sortkeys = $Data::Dumper::Indent = 1;",
      "my %n; $n{$+{w}}++ while 'tmux 3.8a, nano 9.4, tmux again' =~ /(?<w>[a-z]+)/g;",
      "print join(',', map { \"$_=$n{$_}\" } sort keys %n), ' ', sum(1..100), ' ', max(3, 9, 4), ' ', floor(-2.5), ' ', ~0, \"\\n\";",
      "(my $s = 'Hello, World') =~ s/(\\w+)/\\U$1/g; print \"$s \", sha1_hex('abc'), \"\\n\", Dumper({ a => [1, 'two'] });",
      "my $kid = fork // die; exit 5 if !$kid; waitpid($kid, 0); print 'child ', $? >> 8, ' ', `echo backticks`;",
      "eval { die { code => 42 } }; print \"caught $@->{code}\\n\"; system('exit 3;'); print 'system ', $? >> 8, \"\\n\";",
      "EOF",
      "perl p.pl; perl -le 'print for grep { !(/^#/) } split /\\n/, qq{#x\\ny\\nz}'",
    ].join("\n"))).toBe("a=1,again=1,nano=1,tmux=2 5050 9 -3 18446744073709551615\nHELLO, WORLD a9993e364706816aba3e25717850c26c9cd0d89d\n$VAR1 = {\n  'a' => [\n    1,\n    'two'\n  ]\n};\nchild 5 backticks\ncaught 42\nsystem 3\ny\nz\n");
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
