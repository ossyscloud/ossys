#!/usr/bin/env bash
# The one true awk (onetrueawk/awk, BSD-style licence; the second edition's line, tag 20261106),
# installed as /bin/awk. Unpatched.
#
# The tarball ships awkgram.y but not the generated parser, and the build machine may have no yacc.
# So the recipe builds byacc (public domain; a host tool, 20260126) into .cache/ports first, runs
# it, builds the host tool maketab (it writes the table of token names, proctab.c) with the host
# compiler, and compiles the rest with ossys-cc.
#
# Built with -ossys-sjlj: awk's setjmp and longjmp (run.c: exit, and exit within END) are WebAssembly
# exceptions and the program has no Asyncify. It never forks: system() and pipes (popen) are posix_spawn.
#
# awk waiting on its input (a terminal or a pipe) can be frozen at its wait for a suspended session:
# it is linked keeping its function names (awk in the source directory), and
# packages/cli/src/freeze-build.ts makes the installed one with the wait-path list awk.freeze beside this file
# (Asyncify on those functions only). The list is recorded again with packages/cli/src/freeze-list.ts, as its
# header says.
# The list is switched off for now (9 Dec 2026): it is kept as awk.freeze.off, and with no awk.freeze freeze-build.ts
# installs awk as before, without a list (its cost in use is not yet weighed; rename it to put it back).
source "$(dirname "$0")/../lib.sh"
linked="$ports/20261106/awk"
finish() { node "$repo/packages/cli/src/freeze-build.ts" "$linked" "$(port awk)/awk.freeze" "$out/bin/awk"; }
up_to_date awk && [ -x "$out/bin/awk" ] && [ -f "$linked" ] && { finish; exit 0; }

yacc="$ports/byacc-host/yacc"
if [ ! -x "$yacc" ]; then
  ysrc="$(fetch https://invisible-mirror.net/archives/byacc/byacc-20260126.tgz b618c5fb44c2f5f048843db90f7d1b24f78f47b07913c8c7ba8c942d3eb24b00)"
  (cd "$ysrc" && quietly configure.log env CC=gcc ./configure && quietly build.log make -j"$(nproc)")
  mkdir -p "$ports/byacc-host"
  install -m 755 "$ysrc/yacc" "$yacc"
fi

src="$(fetch https://github.com/onetrueawk/awk/archive/refs/tags/20261106.tar.gz 1b354fe6fa0089a959ef912085e7a064236d15a7d3c9e6ce86456c3b87d3f464)"
cd "$src"
quietly yacc.log "$yacc" -d -b awkgram awkgram.y
quietly maketab.log gcc -O1 maketab.c -o maketab
./maketab awkgram.tab.h > proctab.c
quietly build.log "$CC" -ossys-sjlj -O2 -o awk awkgram.tab.c b.c lex.c lib.c main.c parse.c proctab.c run.c tran.c math.c -lm
finish
mark_built awk
echo "port: awk 20261106"
