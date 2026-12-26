#!/usr/bin/env bash
# The test of the Blink port: Linux x86-64 programs run by /usr/bin/blink inside OSSys (`ossys run`, on the whole
# stack in Node), after `pnpm ports blink`. In the build environment:
#
#   toolchains/ports/blink/test/run.sh
#
# The guests are built here by the build machine's gcc (an x86-64 Linux one), never kept in the repository: a static
# hello, procs.c (fork, pipe, exec, SA_SIGINFO, threads, mappings), a dynamic hello with the build machine's own
# glibc loader and libc under a root given by BLINK_OVERLAYS, and Alpine's busybox (dynamic, musl), from Alpine's
# mini root file system (pinned). futex.c: glibc's waits (pthread_join of a thread that sleeps 2 s, using no processor time
# meanwhile; timed condition waits, sem_timedwait, timed mutex and rwlock locks) and the futex calls (absolute
# timeouts on both clocks, bitsets that do and do not match, exact wake counts, EAGAIN, EINTR, FUTEX_CMP_REQUEUE,
# FUTEX_WAKE_OP), its output the same as natively, with nothing about futexes in blink's log. calls.c: calls blink had wrong,
# as natively: a thread stopped and restarted by signals (JavaScriptCore's collector), computing, in a futex wait and
# in epoll_wait; preadv2 at the current position (both of which Bun asks for); FIONBIO set and cleared. exitwait.c: exit_group with another thread in an endless epoll_pwait ends blink at once with the program's status. pread.c: two processes sharing a descriptor, each preading its own block in a loop (a pread's seek, read and seek back were three calls another process could come between: Debian's bash, forking, faulted at a bad return address, its code page filled from the wrong place). chdir.c: chdir into a directory that only a later root has. select.c: select on a pipe whose writer has exited reports it readable (the end of a pipe is POLLHUP alone: man-db's pipeline waited for ever). dup3.c: six threads each opening a directory, a file in it and dup3ing the file onto the directory's number, as Blink's overlay open does (dup3 closed the old file before it set the new one, and another thread took the free number: GTK 4's start, many threads reading files, ended with "mmap() crisis: EBADF"). oss.c: the OSS ioctls of /dev/dsp (SNDCTL_DSP_*) are passed to the host (EINVAL before). pop.c: `pop 0x8(%rsp)` stores where x86 does (V8's tail calls use it). sse.c: the compares of SSE (sox's \"Input files must have the same sample-rate\" came from cmpsd storing -1.0, not a mask). pwrite.c: the same for pwrite, whose seek, write and seek back were three calls too. shm.c: memory shared between processes (ADR 0109), as natively: a million increments by two processes under a process-shared mutex, lock xadd and lock cmpxchg from two processes, a sem_t ping-pong, a System V segment between parent and child, shm_open with two mappers (kept by its name until shm_unlink), a futex wake across processes, a MAP_SHARED file written by a child and seen by read after msync and munmap. shmrun.c: runs of shared instructions (ADR 0137): two processes, and two threads, handing turns over through shared memory while spinning with no system call (with `pause` and without, 4 KiB and 1 MiB a turn, every byte of the other's last turn checked), one segment attached at two addresses, a child's writes seen after its exit, a child killed while its run holds the lock, a child stopped by SIGTSTP in its run (which gives the lock up first), also interpreted (where only the waiter's signal ends a spinning run); and the same hand-over with a program of OSSys's own (shmnative.c, built by ossys-cc) that reads and writes the segment under the tree's lock. alu.c's checksum, from loops hot enough to be translated to WebAssembly, must be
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
gcc -O2 -static -o "$t/hello" "$here/hello.c" && gcc -O2 -static -pthread -o "$t/procs" "$here/procs.c" && gcc -O2 -o "$t/hello-dyn" "$here/hello.c" && gcc -O2 -static -o "$t/alu" "$here/alu.c" && gcc -O2 -static -pthread -o "$t/futex" "$here/futex.c" && gcc -O2 -static -pthread -o "$t/calls" "$here/calls.c" && gcc -O2 -static -pthread -o "$t/exitwait" "$here/exitwait.c" && gcc -O2 -static -o "$t/pread" "$here/pread.c" && gcc -O2 -static -o "$t/pwrite" "$here/pwrite.c" && gcc -O2 -static -o "$t/pop" "$here/pop.c" && gcc -O2 -static -o "$t/chdir" "$here/chdir.c" && gcc -O2 -static -o "$t/select" "$here/select.c" && gcc -O2 -static -pthread -o "$t/dup3" "$here/dup3.c" && gcc -O2 -static -o "$t/oss" "$here/oss.c" && gcc -O0 -static -o "$t/sse" "$here/sse.c" && gcc -O2 -static -pthread -o "$t/shm" "$here/shm.c" && gcc -O2 -static -pthread -o "$t/shmrun" "$here/shmrun.c" && "$repo/toolchains/musl/ossys-cc" -O2 -I"$repo/packages/c/include" -o "$t/shmnative" "$here/shmnative.c" || exit 1
mkdir -p "$t/root2/only2/sub" && echo "from root2" > "$t/root2/only2/file"
cp -L /lib64/ld-linux-x86-64.so.2 "$t/root/lib64/" && cp -L /lib/x86_64-linux-gnu/libc.so.6 "$t/root/lib/x86_64-linux-gnu/"
tarball="$t/alpine-minirootfs-3.25.0-x86_64.tar.gz"
[ -f "$tarball" ] || curl -fsSL -o "$tarball" https://dl-cdn.alpinelinux.org/alpine/v3.25/releases/x86_64/alpine-minirootfs-3.25.0-x86_64.tar.gz
echo "2ca566adec81d9e0002c2a50366c3a139236bfc9b5763165fd02809613bab568  $tarball" | sha256sum -c - >/dev/null || exit 1
tar -xzf "$tarball" -C "$t/alpine" 2>/dev/null

fails=0
# (Mounted under /tmp, which Blink's reach has: Blink is confined as Linux's program, ADR 0098.)
run() { node "$repo/packages/cli/src/main.ts" run --mount "$t:/tmp/x86" "$@" 2>&1 < /dev/null; }
check() { # check <name> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1"; echo "  expected: $(printf '%q' "$2")"; echo "  got:      $(printf '%q' "$3")"; fails=$((fails + 1)); fi
}
check "static hello" "hello from x86-64, argc=2 there" "$(run /tmp/x86/blink /tmp/x86/hello there)"
check "fork, pipe, exec, SA_SIGINFO, threads, mappings" "ok fork and pipe: read 4 'ping', child status 3
exec'd with an argument
ok exec, status 7
ok SA_SIGINFO handler: signal 10
ok four threads counted 4000
ok 64 MiB mapped and touched: 16384 pages
ok its own file mapped: ELF" "$(run /tmp/x86/blink /tmp/x86/procs)"
check "dynamic hello (glibc's loader under BLINK_OVERLAYS)" "hello from x86-64, argc=1" "$(run --env BLINK_OVERLAYS=/tmp/x86/root: /tmp/x86/blink /tmp/x86/hello-dyn)"
check "Alpine's busybox (dynamic, musl): a pipeline in its sh" "2
hello" "$(run --env BLINK_OVERLAYS=/tmp/x86/alpine: /tmp/x86/blink /tmp/x86/alpine/bin/busybox sh -c 'echo one two | wc -w; echo hello | cat')"
rm -f "$t/futex.log"
futex="$("$t/futex")"
case "$futex" in *FAIL*) echo "FAIL futex natively:"; echo "$futex"; fails=$((fails + 1)) ;; esac
check "futexes: glibc's waits and the futex calls, as natively" "$futex" "$(run --env BLINK_LOG_FILENAME=/tmp/x86/futex.log /tmp/x86/blink /tmp/x86/futex)"
check "and nothing about futexes in blink's log" 0 "$(cat "$t/futex.log" 2>/dev/null | grep -c futex)"
calls="$("$t/calls")"
check "calls blink had wrong: a thread stopped and restarted by signals, preadv2, FIONBIO, as natively" "$calls" "$(run /tmp/x86/blink /tmp/x86/calls)"
start=$(date +%s%N); run /tmp/x86/blink /tmp/x86/exitwait; st=$?; took=$(( ($(date +%s%N) - start) / 1000000 < 1800 ))
check "exit_group ends a thread blocked in epoll_pwait: status 3, not SIGKILL's 137 after two seconds" "3 1" "$st $took"
check "pread on a descriptor a parent and its child share, each reading its own block (3000 times), as natively" "$("$t/pread")" "$(run /tmp/x86/blink /tmp/x86/pread)"
check "pwrite on a descriptor a parent and its child share, each writing its own block, the position kept, an appending file's pwrite at its end, as natively" "$("$t/pwrite")" "$(run /tmp/x86/blink /tmp/x86/pwrite)"
check "dup3 onto a number another thread may take (six threads, Blink's overlay open), as natively" "$("$t/dup3")" "$(run /tmp/x86/blink /tmp/x86/dup3)"
check "OSS ioctls reach the host (ENOTTY on a file, not Blink's EINVAL), as natively" "$("$t/oss" | head -3)" "$(run /tmp/x86/blink /tmp/x86/oss | head -3)"
check "SSE compares (cmpsd, cmpss, cmppd, cmpps with each predicate, on numbers and a NaN) store masks, as natively" "$("$t/sse")" "$(run /tmp/x86/blink /tmp/x86/sse)"
check "pop to a memory operand addressed by rsp stores above the popped slot, as natively" "$("$t/pop")" "$(run /tmp/x86/blink /tmp/x86/pop)"
check "chdir into a directory only a later root has, getcwd as the guest sees it, a relative open there" "chdir /only2: 0
getcwd: /only2
file: from root2
chdir sub: 0
getcwd: /only2/sub
chdir ..: 0
getcwd: /only2
chdir /: 0
getcwd: /
chdir /nowhere: -1 No such file or directory
chdir /only2/file: -1 No such file or directory" "$(run --env BLINK_OVERLAYS=:/tmp/x86/root2 /tmp/x86/blink /tmp/x86/chdir)"
sel="$("$t/select")"
check "select on a pipe whose writer has exited: end of file reported (POLLHUP alone); poll of negative and closed descriptors; as natively" "$sel" "$(run /tmp/x86/blink /tmp/x86/select)"
alu="$("$t/alu")"
check "translated arithmetic, flags and branches" "$alu" "$(run /tmp/x86/blink /tmp/x86/alu)"
check "the same, every path translated" "$alu" "$(run --env BLINK_WASMJIT_HOT=1 /tmp/x86/blink /tmp/x86/alu)"
check "the same, interpreted" "$alu" "$(run --env BLINK_WASMJIT=0 /tmp/x86/blink /tmp/x86/alu)"
shm="$("$t/shm")"
case "$shm" in *FAIL*) echo "FAIL shm natively:"; echo "$shm"; fails=$((fails + 1)) ;; esac
check "shared memory between processes (a million increments under a process-shared mutex, lock xadd and cmpxchg, sem_t, System V, shm_open, a futex, a file written back), as natively" "$shm" "$(run /tmp/x86/blink /tmp/x86/shm)"
shmrun="$("$t/shmrun")"
case "$shmrun" in *FAIL*) echo "FAIL shmrun natively:"; echo "$shmrun"; fails=$((fails + 1)) ;; esac
check "runs of shared instructions: processes and threads spinning on shared memory with no system call, with and without pause, one segment at two addresses, a child's writes at its exit, a child killed in a run, one stopped by SIGTSTP in a run, as natively" "$shmrun" "$(run /tmp/x86/blink /tmp/x86/shmrun)"
check "the same, interpreted (a spinning run then ends only at the waiter's signal)" "$shmrun" "$(run --env BLINK_WASMJIT=0 /tmp/x86/blink /tmp/x86/shmrun)"
check "and with a program of OSSys's own reading and writing the segment under the tree's lock" "ok with a program of OSSys's own, 50 rounds of 65536 bytes each way: count 100, status 0" "$(run /tmp/x86/blink /tmp/x86/shmrun native /tmp/x86/shmnative)"
check "./hello by the personality linux-x86_64, piped to wc" "5" "$(run /bin/sh -c 'cd /tmp/x86 && ./hello a | wc -w')"
# the ossys command itself in the background (not the function run, whose subshell a signal would end alone)
node "$repo/packages/cli/src/main.ts" run --mount "$t:/tmp/x86" /tmp/x86/blink /tmp/x86/procs sleep > /dev/null 2>&1 < /dev/null & pid=$!
sleep 4; kill -TERM "$pid"; wait "$pid"; st=$?
check "SIGTERM ends it with 143" 143 "$st"
[ "$fails" = 0 ] && echo PASS || echo FAIL
[ "$fails" = 0 ]
