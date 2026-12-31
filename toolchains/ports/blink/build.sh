#!/usr/bin/env bash
# Blink (ISC), Justine Tunney's x86-64 Linux emulator: /usr/bin/blink runs a Linux x86-64 program (static, or
# dynamic with its loader and libraries from /usr/systems/linux and the user's ~/linux, or under a root the user gives with BLINK_OVERLAYS), also when the program is
# started by its own path (the personality linux-x86_64, personality.json here), held to that personality's reach. Licence: ISC, as OSSys's
# own may be (in the base); the zlib it builds from its own tree (third_party/libz) is under zlib's licence. Both
# texts, our patches and SOURCE are in /usr/share/doc/blink. Pinned at a commit (the 1.1.0 release is two years
# and 66 commits older).
#
# Built with threads (a guest's threads are Blink's) and with Asyncify (a guest's fork is Blink's fork), without the
# linear mapping (a guest's addresses are 64-bit, OSSys's 32: -DNOLINEAR, as if -m were always given, and the
# linear mapping's code is left out). Configure is not run: it runs the programs it probes with, which would need OSSys at build
# time; config.h is the answer it gave under OSSys (12 Dec 2026), written here. Our patches (patches/, in order):
#   killed-waits         a thread blocked in epoll_pwait went back into it at every interrupt, so one asked to
#                        exit (exit_group in another thread) never did, and blink was killed after two seconds
#                        with status 137 (Blink's own fault, natively too): an interrupt now ends the wait if
#                        the thread has been asked to exit
#   lazy-file-mappings   without the linear mapping a private file mapping was one host mmap a 4 KiB page, made at
#                        once: reserved now, and each page read from the file when first touched (a 300 MB program
#                        passed Linux's mapping limit natively, and OSSys's mmap of a file is a copy); a page read by
#                        a thread that lost the race to map it is cleared before it is freed, as free pages must be
#                        zero (one handed out later as a page table made a threaded program's mmap wait for ever)
#   madvise-dontneed     madvise(MADV_DONTNEED) was ignored: a private page now reads as zeros again, or as the file
#                        (Bun's allocators count on it: a Bun program faulted at start on stale memory, also natively)
#   eventfd              eventfd and eventfd2 emulated with a pipe (OSSys has none; Bun needs them)
#   fionbio              FIONBIO sets non-blocking mode or clears it as its argument says (it always set it:
#                        OpenSSL's s_client, clearing it, had its connect fail with EINPROGRESS)
#   futex                futexes as Linux has them: each waiter queued on its word with its bitset, so a wake
#                        wakes only waiters whose bitsets meet its own, oldest first, and returns how many it
#                        woke (Blink's wake of more than one woke every waiter, and it had no bitsets);
#                        FUTEX_WAIT_BITSET (an absolute time on CLOCK_MONOTONIC, or CLOCK_REALTIME) and
#                        FUTEX_WAKE_BITSET, which glibc's waits use (pthread_join spun, logging a line a try);
#                        FUTEX_REQUEUE and FUTEX_CMP_REQUEUE (musl's condition variables), FUTEX_WAKE_OP (older
#                        glibc's); ENOSYS, as Linux, for the priority-inheriting operations
#   oss-ioctls           the Open Sound System's ioctls (type 'P': SNDCTL_DSP_SPEED, _SETFMT, _CHANNELS, _GETOSPACE, ...) were
#                        "missing ioctl" (EINVAL): each now goes to the host as it is, its argument copied by the direction and
#                        size its number carries, so a program can play through OSSys's /dev/dsp
#   peercred             getsockopt(SO_PEERCRED) was EINVAL (Blink did not translate it): tmux refused each client
#                        with "access not allowed"
#   pop-evq              pop to a memory operand computes the operand's address after the stack pointer is raised
#                        (pop 0x88(%rsp) stores above the slot it popped); Blink took the address and the pop as two
#                        arguments of one call, which clang evaluates left to right, so the address came out 8 bytes
#                        low (V8's tail calls left a stale return address: Debian's nodejs ended with SIGSEGV at start)
#   preadv2              preadv2 and pwritev2 take Linux's six arguments (the offset in two words, the flags
#                        sixth: the offset's high word was taken for the flags, so an offset of -1 was EINVAL),
#                        and RWF_NOWAIT is EOPNOTSUPP, as Linux for a file that cannot honour it (Bun reads its
#                        terminal so, and on EINVAL stopped reading it: a Bun program took no key)
#   pty-ioctls           TIOCGPTN, TIOCSPTLCK (which openpty and forkpty ask of /dev/ptmx) and TIOCSCTTY were
#                        "missing ioctl" (EINVAL): tmux could not make a window
#   select-hup           select took only POLLIN, POLLOUT and POLLPRI from the host's poll: the end of a pipe is
#                        POLLHUP alone, so a program in select for it waited for ever (man-db's pipeline never
#                        finished); as Linux's select, a hangup or an error is readable and an error writable
#   siginfo              Blink's handler takes three arguments: installed with SA_SIGINFO (a call through a pointer
#                        of the wrong type traps in WebAssembly: SIGINT or SIGTERM ended blink with a trap)
#   sigsuspend           sigsuspend waits with the host mask the guest's mask makes, not the one in force: a handler
#                        run from inside a call that blocks every host signal (epoll_pwait) waited with all of them
#                        blocked, never woken by tkill (JavaScriptCore stops and restarts a thread with a signal
#                        and sigsuspend: a Bun program's main thread, idle in epoll_pwait, stopped for good)
#   sse-compares         cmpsd, cmpss, cmppd and cmpps stored -1.0 (or 0.0) where the processor stores a mask of all
#                        ones (or none), and predicates 5 and 6 (not less than, not less than or equal) were
#                        false for a number that is not one, where they are true: sox's min and max of its
#                        input rates (compiled to cmpsd, andpd, orpd) differed for one file and it stopped with
#                        "Input files must have the same sample-rate"
#   stop-signals         the host's mask of the stop signals a terminal sends (SIGTSTP, SIGTTIN, SIGTTOU) follows the
#                        guest's, both ways: Blink blocked them on the host when the guest did and never opened them
#                        again, so after a guest's first block (glibc's fork blocks every signal for a moment) neither
#                        it nor any child was stopped by Ctrl-Z, and a guest's own handler for one never ran. One host
#                        call a rt_sigprocmask, as before, and a second only when one is to be opened; also at a
#                        handler's return and at exec, where the guest's mask changes without that call
#   system-files         with no BLINK_OVERLAYS, OSSys's own tree first, then the user's $HOME/linux (where apt
#                        installs Debian's packages), then /usr/systems/linux (Linux's system files in the image,
#                        the group linux's: a dynamic program's loader and libraries; component ossys-linux), each
#                        taken as given rather than looked up at start (Blink's default, ":o", looked
#                        for ./o at every start), and passed over quietly, once found absent, for the rest of the
#                        run; a dynamic program whose loader is not found then says so in one plain line
#   unmarked             a program with no execute bit: the system asked (access, X_OK), only then, as OSSys's own
#                        start is, so one in a Dropbox or a host folder (no modes kept from one session to the
#                        next) still runs after a reload (Blink looked at the bits alone)
#   wasm-64bit-atomics   64-bit guest accesses without the bus lock, as on 64-bit hosts (a locked instruction that
#                        stored through it deadlocked)
#   waits-wake           poll and select looked at each descriptor, then slept 50 ms (kPollingMs) before looking
#                        again, so every wait not over at once took 50 ms: each round trip of an X client (an
#                        XOpenDisplay was 0.33 s of them) and of anything else that waits on a socket or a pipe.
#                        Where every descriptor is the host's, the 50 ms is now spent in the host's poll of them
#                        all, which returns as soon as one is ready; signals are still looked for at least every
#                        50 ms, as before
#   wasmjit              the hooks of our translator to WebAssembly (src/wasmjit.c, ours, ISC as Blink): it runs
#                        each instruction; its page table follows Blink's TLB; translations are dropped where Blink
#                        would drop its own code cache, and when executable code is made writable
#   where-chdir         an absolute chdir looks in each root in turn, as open does (a directory that exists only in
#                        $HOME/linux, as /usr/share/man, could not be entered), and getcwd names it as the guest sees it
#   write-roots          creating a file where a directory is missing was EROFS (the last root, read-only, said so
#                        after the first said ENOENT): now ENOENT, so a program makes the directory and tries again
#                        (git clone failed at its first reflog, tmux at its socket)
#   x86-shared-memory    memory shared between the Linux programs of one confinement tree (src/shm.c, ours, ISC as
#                        Blink; ADR 0109): mmap(MAP_SHARED) of anonymous memory, of /dev/zero and of files, /dev/shm
#                        (a directory of the tree's own under /tmp), System V's shmget, shmat, shmdt and shmctl, and
#                        futexes in shared memory across processes. Each shared page is a page of a region of
#                        OSSys's shared buffer (the Sync module's, kept within the tree's scope) whose entry has
#                        PAGE_U clear, so that only an access that fails the test every access makes comes to
#                        shm.c (nothing is added to an access to private memory); there a run of the thread's
#                        takes the tree's lock and keeps it across instructions, each page it touches copied once
#                        and put in the thread's TLB as an ordinary page, until its next system call or until a
#                        waiter asks (SIGSTKFLT, Blink's own: the guest's signal 16 is not delivered), when the pages
#                        are written back, so that the tree's shared instructions are atomic and in one order (ADR
#                        0137). Blink made each shared page a host mmap of its own, shared with nobody on OSSys. A
#                        fork's child with a System V segment attached makes one call that lists the segments, so that
#                        the Sync module knows its scope and the X server finds the segment it inherited by its pid
#                        (MIT-SHM from a child that made no System V call of its own was refused)
#   x86-trace            ptrace between Linux programs (src/ptrace.c, ours, ISC as Blink; ADR 0140), which Blink
#                        answered "not implemented": a traced program stops itself where Linux would stop it (a
#                        system call's entry and exit, a signal, exec, fork, exit) and answers its tracer from a
#                        table in a shared region of the tree's (its key ends in a secret made before a process's
#                        first fork, which only a tracer and what it starts know); the tracer's wait4 reports those stops, of a
#                        child or of a child's child. PTRACE_TRACEME, SETOPTIONS, SYSCALL, CONT, DETACH, KILL,
#                        GETREGS, GETREGSET, PEEKDATA, GETEVENTMSG, GETSIGINFO, GET_SYSCALL_INFO and
#                        process_vm_readv of a tracee: what strace asks, with -f. wait4 takes __WALL. The host's
#                        SIGRTMAX-1 is Blink's own (a tracee tells its parent that it is a tracer by it): the
#                        guest's signal 60 is not delivered. An untraced program's system call tests one flag at
#                        its entry and one at its exit, and Blink installs one more handler at its start
#   x86-tracing-gdb      what a debugger asks of ptrace (stage 2 of ADR 0140, in src/ptrace.c; after x86-trace, and
#                        apart from it): PEEKUSER and POKEUSER, POKETEXT and POKEDATA (a breakpoint written into
#                        code drops the translations to WebAssembly), SETREGS, SETREGSET, GETFPREGS, SETFPREGS and
#                        the floating-point set, SINGLESTEP, SIGCHLD to the tracer at a stop, and /proc/<pid>/auxv
#                        of a stopped tracee for its tracer (a failed open of /proc asks ptrace.c). A step keeps
#                        m->attention set, and CheckForSignals, where the instruction loop goes then, runs one
#                        instruction as the interpreter does: nothing is added to the loop or to translated code.
#                        A traced program that gives a signal its default action still has it caught, for its
#                        tracer to see (sigaction); the start notes where the auxiliary vector is. gdb 13 runs a
#                        single-threaded program it starts; no hardware breakpoints, no threads, no attaching
#   z-own-home           for Linux programs the user has confined, and no others (ADR 0169): a home of their own,
#                        ~/linux/home (made the first time), as HOME, since the filing system lets them change no name in
#                        the user's home that begins with a dot; a script given to blink by name started as a program
#                        here starts it, its #! OSSys's own sh too; and "blink -c", whose status says whether they are
#                        confined. Told by one refused call; unconfined, all is as it was
#
# Blink's own JIT writes x86-64 or Arm64 machine code, so here it is off; src/wasmjit.c (compiled in with -DWASMJIT,
# linked with ossys-cc -ossys-jit, ossys/code.h) translates hot runs of instructions to WebAssembly instead.
source "$(dirname "$0")/../lib.sh"
here="$(port blink)"
up_to_date blink "$repo/.cache/sysroot-threads/.built-from" "$here"/patches/*.patch "$here"/src/* "$repo/packages/c/include/ossys/code.h" "$here/personality.json" && [ -x "$out/usr/bin/blink" ] && exit 0

commit=4dfd6160ee6f668dc0b86efe5f70f799e384603e
src="$(fetch https://github.com/jart/blink/archive/$commit.tar.gz ca3d723eed4bee7f0349c3dda0cb2a8d9941f888b117a75b2fb4964239a45d65)"
cd "$src"
cp "$here"/src/wasmjit.c "$here"/src/wasmjit.h "$here"/src/shm.c "$here"/src/shm.h "$here"/src/ptrace.c "$here"/src/ptrace.h blink/
for p in "$here"/patches/*.patch; do patch -p1 -s < "$p"; done

cat > config.h <<'EOF'
#ifndef BLINK_CONFIG_H_
#define BLINK_CONFIG_H_
#define DISABLE_JIT
#define DISABLE_VFS
#define DISABLE_NANFIX
#define HAVE_FORK
#define HAVE_SYNC
#define HAVE_DUP3
#define HAVE_PIPE2
#define HAVE_WAIT4
#define HAVE_PREADV
#define HAVE_MKFIFO
#define HAVE_WCWIDTH
#define HAVE_SYSINFO
#define HAVE_FEXECVE
#define HAVE_SCHED_H
#define HAVE_MEMCCPY
#define HAVE_SEEKDIR
#define HAVE_MKFIFOAT
#define HAVE_REALPATH
#define HAVE_SETREUID
#define HAVE_FDATASYNC
#define HAVE_STRCHRNUL
#define HAVE_VASPRINTF
#define HAVE_SETRESUID
#define HAVE_GETRANDOM
#define HAVE_SETGROUPS
#define HAVE_GETENTROPY
#define HAVE_SENDTO_ZERO
#define HAVE_F_GETOWN_EX
#define HAVE_DEV_URANDOM
#define HAVE_SCHED_YIELD
#define HAVE_EPOLL_PWAIT1
#define HAVE_GETDOMAINNAME
#define HAVE_MAP_ANONYMOUS
#define HAVE_CLOCK_SETTIME
#define HAVE_SYS_GETRANDOM
#define HAVE_SCM_CREDENTIALS
#define HAVE_STRUCT_TIMEZONE
#define HAVE_SCHED_GETAFFINITY
#define HAVE_SYS_MOUNT_H
#define HAVE_PTHREAD_SETCANCELSTATE
#endif
EOF
cat > config.mk <<EOF
CC = $CC
AR = $AR
MODE ?=
TMPDIR = $src/o/tmp
PREFIX = /usr
CFLAGS = -fno-common -pthread -O2
CPPFLAGS = -DNOLINEAR -DWASMJIT -I$repo/packages/c/include -D_FILE_OFFSET_BITS=64 -D_DEFAULT_SOURCE -D_BSD_SOURCE -D_GNU_SOURCE
UOPFLAGS = -fno-stack-protector -fno-sanitize=all -O2
TARGET_ARCH =
LDFLAGS = -pthread -ossys-jit
LDLIBS = -lrt -lm
HOST_OS = OSSys
HOST_ARCH = wasm32
HOST_SYSTEM = Linux
CONFIG_HOSTNAME = $(hostname)
CONFIG_COMMAND = true
CONFIG_ARGUMENTS = -DCONFIG_ARGUMENTS="\"--disable-jit\""
BLINK_UNAME_V = -DBLINK_UNAME_V="\"OSSys\""
ZLIB = o/\$(MODE)/third_party/libz/zlib.a
EOF
mkdir -p o/tmp
quietly build.log make -j"$(nproc)" BUILD_TIMESTAMP= BLINK_COMMITS= BLINK_GITSHA=-DBLINK_GITSHA='"\"'$commit'\""' o//blink/blink
# Marked as the confined personality linux-x86_64's program: a custom section "ossys.confine" holding its name,
# appended (26 bytes: the name's length, 13, the name, then "linux-x86_64"). The kernel holds blink, and so every
# Linux program, to that personality's reach (personality.json), however blink is started.
printf '\000\032\015ossys.confinelinux-x86_64' >> o//blink/blink
install -D -m 755 o//blink/blink "$out/usr/bin/blink"
# The personality linux-x86_64: a 64-bit x86-64 ELF file started by path (./prog, execve, posix_spawn) is started as
# blink <path> <arguments>, confined (since 22 Dec 2026; ADR 0098).
install -D -m 644 "$here/personality.json" "$out/usr/lib/personalities/linux-x86_64.json"

doc="$out/usr/share/doc/blink"
rm -rf "$doc" && mkdir -p "$doc/ossys/patches" "$doc/ossys/src"
install -m 644 LICENSE "$doc/LICENSE"
install -m 644 third_party/libz/LICENSE "$doc/zlib-LICENSE"
install -m 644 "$here/build.sh" "$doc/ossys/build.sh"
install -m 644 "$here"/patches/*.patch "$doc/ossys/patches/"
install -m 644 "$here"/src/* "$doc/ossys/src/"
cat > "$doc/SOURCE" <<EOT
Blink, the x86-64 Linux emulator: https://github.com/jart/blink at commit $commit
(https://github.com/jart/blink/archive/$commit.tar.gz, SHA-256
ca3d723eed4bee7f0349c3dda0cb2a8d9941f888b117a75b2fb4964239a45d65). ISC licence (LICENSE); its bundled zlib under
zlib's licence. Built for OSSys by ossys/build.sh with threads, with the changes in ossys/patches (each says why)
and our translator to WebAssembly, shared memory and ptrace, ossys/src (ISC licence, as Blink),
linked with musl (/usr/share/doc/musl); Asyncify and a loop check for signals added after linking (ossys-cc).
EOT
mark_built blink
echo "port: blink: $(( $(stat -c %s "$out/usr/bin/blink") / 1024 )) KiB"
