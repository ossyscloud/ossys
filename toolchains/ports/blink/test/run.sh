#!/usr/bin/env bash
# The test of the Blink port: Linux x86-64 programs run by /usr/bin/blink inside OSSys (`ossys run`, on the whole
# stack in Node), after `pnpm ports blink`. In the build environment:
#
#   toolchains/ports/blink/test/run.sh
#
# The guests are built here by the build machine's gcc (an x86-64 Linux one), never kept in the repository: a static
# hello, procs.c (fork, pipe, exec, SA_SIGINFO, threads, mappings), a dynamic hello with the build machine's own
# glibc loader and libc under a root given by BLINK_OVERLAYS, and Alpine's busybox (dynamic, musl), from Alpine's
# mini root file system (pinned). futex.c: FUTEX_WAIT_BITSET's absolute timeouts, its wake, and glibc's pthread_join on
# it, with nothing in blink's log. alu.c's checksum, from loops hot enough to be translated to WebAssembly, must be
# the one it prints natively, with translation, with every path translated at once and without translation. A program
# started by its own path (./hello, in a pipeline with an OSSys program) runs through the personality linux-x86_64,
# which needs the image built after the port (OSSYS_RISCOS_MODULES=1 pnpm image). Then blink sent SIGTERM ends with
# 143, not a trap. Prints a line a check, and
# "PASS" or "FAIL" last.
set -uo pipefail
repo="$(cd "$(dirname "$0")/../../../.." && pwd)"
here="$repo/toolchains/ports/blink/test"
t="$repo/.cache/blink-test"
blink="$repo/.cache/ports/out/usr/bin/blink"
[ -x "$blink" ] || { echo "blink is not built: pnpm ports blink" >&2; exit 1; }
rm -rf "$t/root" && mkdir -p "$t/root/lib64" "$t/root/lib/x86_64-linux-gnu" "$t/alpine"
cp "$blink" "$t/blink"
gcc -O2 -static -o "$t/hello" "$here/hello.c" && gcc -O2 -static -pthread -o "$t/procs" "$here/procs.c" && gcc -O2 -o "$t/hello-dyn" "$here/hello.c" && gcc -O2 -static -o "$t/alu" "$here/alu.c" && gcc -O2 -static -pthread -o "$t/futex" "$here/futex.c" || exit 1
cp -L /lib64/ld-linux-x86-64.so.2 "$t/root/lib64/" && cp -L /lib/x86_64-linux-gnu/libc.so.6 "$t/root/lib/x86_64-linux-gnu/"
tarball="$t/alpine-minirootfs-3.25.0-x86_64.tar.gz"
[ -f "$tarball" ] || curl -fsSL -o "$tarball" https://dl-cdn.alpinelinux.org/alpine/v3.25/releases/x86_64/alpine-minirootfs-3.25.0-x86_64.tar.gz
echo "2ca566adec81d9e0002c2a50366c3a139236bfc9b5763165fd02809613bab568  $tarball" | sha256sum -c - >/dev/null || exit 1
tar -xzf "$tarball" -C "$t/alpine" 2>/dev/null

fails=0
run() { node "$repo/packages/cli/src/main.ts" run --mount "$t:/x86" "$@" 2>&1 < /dev/null; }
check() { # check <name> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1"; echo "  expected: $(printf '%q' "$2")"; echo "  got:      $(printf '%q' "$3")"; fails=$((fails + 1)); fi
}
check "static hello" "hello from x86-64, argc=2 there" "$(run /x86/blink /x86/hello there)"
check "fork, pipe, exec, SA_SIGINFO, threads, mappings" "ok fork and pipe: read 4 'ping', child status 3
exec'd with an argument
ok exec, status 7
ok SA_SIGINFO handler: signal 10
ok four threads counted 4000
ok 64 MiB mapped and touched: 16384 pages
ok its own file mapped: ELF" "$(run /x86/blink /x86/procs)"
check "dynamic hello (glibc's loader under BLINK_OVERLAYS)" "hello from x86-64, argc=1" "$(run --env BLINK_OVERLAYS=/x86/root: /x86/blink /x86/hello-dyn)"
check "Alpine's busybox (dynamic, musl): a pipeline in its sh" "2
hello" "$(run --env BLINK_OVERLAYS=/x86/alpine: /x86/blink /x86/alpine/bin/busybox sh -c 'echo one two | wc -w; echo hello | cat')"
rm -f "$t/futex.log"
check "FUTEX_WAIT_BITSET and FUTEX_WAKE_BITSET" "ok absolute timeout on CLOCK_MONOTONIC expired
ok absolute timeout on CLOCK_REALTIME expired
ok a zero bitset is EINVAL
ok FUTEX_WAKE_BITSET woke a waiter in another thread
ok pthread_join waited for a thread that slept 0.2 s" "$(run --env BLINK_LOG_FILENAME=/x86/futex.log /x86/blink /x86/futex)"
check "and glibc's waits logged nothing (pthread_join no longer spins on an unsupported futex)" 0 "$(cat "$t/futex.log" 2>/dev/null | grep -c futex)"
alu="$("$t/alu")"
check "translated arithmetic, flags and branches" "$alu" "$(run /x86/blink /x86/alu)"
check "the same, every path translated" "$alu" "$(run --env BLINK_WASMJIT_HOT=1 /x86/blink /x86/alu)"
check "the same, interpreted" "$alu" "$(run --env BLINK_WASMJIT=0 /x86/blink /x86/alu)"
check "./hello by the personality linux-x86_64, piped to wc" "5" "$(run /bin/sh -c 'cd /x86 && ./hello a | wc -w')"
run /x86/blink /x86/procs sleep > /dev/null & pid=$!
sleep 4; kill -TERM "$pid"; wait "$pid"; st=$?
check "SIGTERM ends it with 143" 143 "$st"
[ "$fails" = 0 ] && echo PASS || echo FAIL
[ "$fails" = 0 ]
