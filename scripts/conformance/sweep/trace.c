/* ptrace: a parent tracing the child it forks, and attaching to a program that runs (ADR 0150). The tracee is this
   program again. The conformance stack grants this program ossys:kernel/attach (harness.ts); started again as "x",
   it is a program without the grant. */
#include "probe.h"
#include <spawn.h>
#include <sys/prctl.h>
#include <sys/uio.h>
#include "../../../packages/c/include/ossys/ptrace.h"
#include "../../../packages/c/include/ossys/shared.h"
extern char **environ;

static volatile int word = 0x1234;
static char text[8] = "hello";
static volatile int got1, got2;
static void on1(int s) { (void)s; got1 = 1; }
static void on2(int s) { (void)s; got2 = 1; }
static void leave42(int s) { (void)s; _exit(42); }

/* What the traced program does. */
static int tracee(const char *what) {
  if (!strcmp(what, "calls")) {
    signal(SIGUSR1, on1); signal(SIGUSR2, on2);
    getppid();
    long r = syscall(SYS_write, 77, text, 5); /* no such descriptor: the tracer changes the result to 5 */
    raise(SIGUSR1);                           /* the tracer keeps this one from it */
    raise(SIGUSR2);                           /* and lets this one through */
    return (got1 ? 1 : 0) | (got2 ? 2 : 0) | (word == 0x5678 ? 4 : 0) | (!memcmp(text, "HELLO", 5) ? 8 : 0) | (r == 5 ? 16 : 0);
  }
  if (!strcmp(what, "forks")) { int s = 0; pid_t p = fork(); if (p == 0) { getppid(); _exit(7); } waitpid(p, &s, 0); return WEXITSTATUS(s) == 7 ? 3 : 100; }
  if (!strcmp(what, "spawns")) {
    char self[256] = "", *args[] = { "x", "leaves", 0 }; int s = 0; pid_t p = 0;
    readlink("/proc/self/exe", self, sizeof self - 1);
    if (posix_spawn(&p, self, 0, 0, args, environ)) return 101;
    waitpid(p, &s, 0); return WEXITSTATUS(s) == 5 ? 4 : 100;
  }
  if (!strcmp(what, "leaves")) return 5;
  signal(SIGUSR1, leave42);
  signal(SIGUSR2, SIG_IGN);
  /* A program that runs, to be attached to ("private": it has said that nobody may): descriptor 5 hears that it is ready. */
  if (!strcmp(what, "ticks") || !strcmp(what, "private")) {
    if (what[0] == 'p' && prctl(PR_SET_DUMPABLE, 0)) return 97;
    if (prctl(PR_GET_DUMPABLE) != (what[0] == 't')) return 96;
    write(5, "r", 1); close(5);
    for (;;) { usleep(10000); getppid(); }
  }
  for (;;) pause();
}

/* Starts a program that runs untraced, `what` of this one under another name, and waits until it is ready. */
static pid_t run(const char *what) {
  int pp[2]; char c = 0; pipe(pp);
  pid_t p = fork();
  if (p == 0) { close(pp[0]); if (pp[1] != 5) { dup2(pp[1], 5); close(pp[1]); } execl("/proc/self/exe", "x", what, (char *)0); _exit(99); }
  close(pp[1]); read(pp[0], &c, 1); close(pp[0]);
  return c == 'r' ? p : -1;
}
/* Ends such a program by the signal whose handler leaves with 42: whether it did, which says it ran on untraced. */
static int ends42(pid_t p) { int st = -1; kill(p, SIGUSR1); return waitpid(p, &st, 0) == p && WIFEXITED(st) && WEXITSTATUS(st) == 42; }
/* In a child: `request` of `p`, and the errno it got (0: it was let). */
static int tries(int request, pid_t p) {
  int st = -1; pid_t c = fork();
  if (c == 0) { errno = 0; _exit(ptrace(request, p, 0, 0) < 0 ? errno : 0); }
  waitpid(c, &st, 0);
  return WIFEXITED(st) ? WEXITSTATUS(st) : -1;
}

/* Starts the tracee: it says PTRACE_TRACEME and execs. With `first`, it stops itself before the exec, for options to be set. */
static pid_t start(const char *what, int first) {
  pid_t p = fork();
  if (p == 0) {
    if (ptrace(PTRACE_TRACEME, 0, 0, 0) < 0) _exit(98);
    if (first) raise(SIGSTOP);
    execl("/proc/self/exe", "x", what, (char *)0);
    _exit(99);
  }
  return p;
}

#define STOPPED(st, sig) (WIFSTOPPED(st) && (st) >> 8 == (sig))

/* A process that is nobody's tracer tries what a tracer may, of tracee `p` (stopped): each refusal is a bit. `known`:
   it is its tracer's own fork, which was told where the table is. A stranger also looks where the table once was. */
static int outsider(pid_t p, int known) {
  char buf[4]; struct iovec mine = { buf, 4 }, its = { (void *)&word, 4 }; int bits = 0;
  errno = 0; if (ptrace(PTRACE_CONT, p, 0, 0) < 0 && errno == ESRCH) bits |= 1;
  errno = 0; if (ptrace(PTRACE_PEEKDATA, p, (void *)&word, 0) == -1 && errno == ESRCH) bits |= 2;
  errno = 0; if (process_vm_readv(p, &mine, 1, &its, 1, 0) < 0 && errno == EPERM) bits |= 4;
  errno = 0; if (process_vm_writev(p, &mine, 1, &its, 1, 0) < 0 && errno == EPERM) bits |= 8;
  if (!known) {
    int h = (int)syscall(OSSYS_SYS_SHARED, 7, ".ptrace", 64 + 32 * 5120, 0), found = 0;
    for (int i = 0; h >= 0 && i < 32; i++) if (ossys_shared_load32(h, 64 + i * 5120) == p) found = 1;
    if (!found) bits |= 16;
  }
  return bits;
}

/* Follows tracee `p` and the child it makes to their ends, the child by its system calls: what was seen. */
struct followed { int events, sigstop, calls, execs, child, parent; pid_t pid; unsigned long msg; };
static struct followed follow(pid_t p, int event) {
  struct followed f = { 0, 0, 0, 0, -1, -1, 0, 0 }; int st;
  ptrace(PTRACE_CONT, p, 0, 0);
  for (int n = 0; n < 400 && (f.parent == -1 || f.child == -1); n++) {
    pid_t w = waitpid(-1, &st, __WALL);
    if (w <= 0) break;
    int sig = WIFSTOPPED(st) && (st >> 8 & 0x7f) != SIGTRAP ? WSTOPSIG(st) : 0;
    if (w == p) {
      if (!WIFSTOPPED(st)) { f.parent = st; continue; }
      if (st >> 8 == (SIGTRAP | event << 8)) { ptrace(PTRACE_GETEVENTMSG, p, 0, &f.msg); f.events++; }
      ptrace(PTRACE_CONT, p, 0, sig);
    } else {
      if (!WIFSTOPPED(st)) { f.child = st; continue; }
      if (!f.pid) { f.pid = w; f.sigstop = STOPPED(st, SIGSTOP); sig = 0; }
      else if (st >> 8 == (SIGTRAP | 0x80)) f.calls++;
      else if (st >> 8 == (SIGTRAP | PTRACE_EVENT_EXEC << 8)) f.execs++;
      ptrace(PTRACE_SYSCALL, w, 0, sig);
    }
  }
  return f;
}

/* Goes on by `request` and waits: the status. */
static int go(pid_t p, int request, int sig) {
  int st = -1;
  if (ptrace(request, p, 0, sig) < 0) return -errno;
  if (waitpid(p, &st, __WALL) != p) return -1000;
  return st;
}

int main(int argc, char **argv) {
  if (argc > 2 && !strcmp(argv[1], "attacher")) { errno = 0; return ptrace(PTRACE_ATTACH, atoi(argv[2]), 0, 0) < 0 ? errno : 0; }
  if (argc > 2) return outsider(atoi(argv[2]), 0);
  if (argc > 1) return tracee(argv[1]);
  int st; long r; pid_t p;
  struct user_regs_struct regs; struct iovec set = { &regs, sizeof regs };
  struct __ptrace_syscall_info info;

  AREA("ptrace");
  /* Refusals. */
  errno = 0; r = ptrace(PTRACE_ATTACH, 1, 0, 0); PROBE("attach-EPERM", r < 0 && errno == EPERM, "r %ld errno %d", r, errno);
  errno = 0; r = ptrace(PTRACE_SEIZE, 1, 0, 0); PROBE("seize-EPERM", r < 0 && errno == EPERM, "r %ld errno %d", r, errno);
  errno = 0; r = ptrace(PTRACE_CONT, getppid(), 0, 0); PROBE("not-a-tracee-ESRCH", r < 0 && errno == ESRCH, "r %ld errno %d", r, errno);

  /* TRACEME and exec: SIGTRAP's stop. Then its system calls. */
  p = start("calls", 0);
  r = waitpid(p, &st, 0); PROBE("traceme-exec-sigtrap", r == p && STOPPED(st, SIGTRAP), "r %ld st %x", r, st);
  r = ptrace(PTRACE_SETOPTIONS, p, 0, PTRACE_O_TRACESYSGOOD | PTRACE_O_TRACEEXIT); PROBE("setoptions", r == 0, "errno %d", errno);
  errno = 0; r = ptrace(PTRACE_SETOPTIONS, p, 0, 0x40000000); PROBE("setoptions-EINVAL", r < 0 && errno == EINVAL, "r %ld errno %d", r, errno);
  { int n = 0, ok = 0;
    /* (Up to getppid's entry: the C library's start makes calls of its own.) */
    for (; n < 200; n++) {
      st = go(p, PTRACE_SYSCALL, 0);
      if (!STOPPED(st, SIGTRAP | 0x80)) break;
      memset(&info, 0, sizeof info); r = ptrace(PTRACE_GET_SYSCALL_INFO, p, sizeof info, &info);
      if (r > 0 && info.op == PTRACE_SYSCALL_INFO_ENTRY && info.entry.nr == SYS_getppid) { ok = 1; break; }
    }
    PROBE("syscall-entry-info", ok && info.arch == AUDIT_ARCH_OSSYS_WASM32 && info.stack_pointer != 0, "after %d stops: st %x r %ld op %d nr %d", n, st, r, info.op, (int)info.entry.nr);
    st = go(p, PTRACE_SYSCALL, 0);
    memset(&info, 0, sizeof info); r = ptrace(PTRACE_GET_SYSCALL_INFO, p, sizeof info, &info);
    PROBE("syscall-exit-info", STOPPED(st, SIGTRAP | 0x80) && info.op == PTRACE_SYSCALL_INFO_EXIT && info.exit.rval == getpid() && !info.exit.is_error,
      "st %x op %d rval %d", st, info.op, (int)info.exit.rval);
    memset(&regs, 0, sizeof regs); r = ptrace(PTRACE_GETREGSET, p, NT_PRSTATUS, &set);
    PROBE("regset-at-exit", r == 0 && set.iov_len == sizeof regs && regs.nr == SYS_getppid && regs.ret == getpid() && regs.sp != 0 && regs.pc != 0, "r %ld len %d nr %lu ret %ld pc %#lx", r, (int)set.iov_len, regs.nr, regs.ret, regs.pc); }
  /* The write: its arguments, the tracee's memory read and written, the call's result changed. */
  st = go(p, PTRACE_SYSCALL, 0);
  memset(&regs, 0, sizeof regs); set.iov_len = sizeof regs; ptrace(PTRACE_GETREGSET, p, NT_PRSTATUS, &set);
  PROBE("regset-arguments", STOPPED(st, SIGTRAP | 0x80) && regs.nr == SYS_write && regs.args[0] == 77 && regs.args[1] == (unsigned long)text && regs.args[2] == 5,
    "st %x nr %lu args %lu %#lx %lu", st, regs.nr, regs.args[0], regs.args[1], regs.args[2]);
  { char buf[8] = ""; struct iovec mine = { buf, 5 }, its = { (void *)regs.args[1], 5 };
    r = process_vm_readv(p, &mine, 1, &its, 1, 0); PROBE("process_vm_readv", r == 5 && !memcmp(buf, "hello", 5), "r %ld errno %d '%s'", r, errno, buf);
    memcpy(buf, "HELLO", 5); r = process_vm_writev(p, &mine, 1, &its, 1, 0); PROBE("process_vm_writev", r == 5, "r %ld errno %d", r, errno);
    errno = 0; r = process_vm_readv(getppid(), &mine, 1, &its, 1, 0); PROBE("process_vm_readv-other-EPERM", r < 0 && errno == EPERM, "r %ld errno %d", r, errno); }
  errno = 0; r = ptrace(PTRACE_PEEKDATA, p, (void *)&word, 0); PROBE("peekdata", r == 0x1234 && errno == 0, "r %#lx errno %d", r, errno);
  r = ptrace(PTRACE_POKEDATA, p, (void *)&word, 0x5678); PROBE("pokedata", r == 0 && ptrace(PTRACE_PEEKTEXT, p, (void *)&word, 0) == 0x5678 && word == 0x1234, "r %ld errno %d", r, errno);
  errno = 0; r = ptrace(PTRACE_PEEKUSER, p, 0, 0); PROBE("peekuser-EIO", r < 0 && errno == EIO, "r %ld errno %d", r, errno);
  st = go(p, PTRACE_SYSCALL, 0);
  set.iov_len = sizeof regs; ptrace(PTRACE_GETREGSET, p, NT_PRSTATUS, &set);
  { long was = regs.ret; regs.ret = 5; r = ptrace(PTRACE_SETREGSET, p, NT_PRSTATUS, &set); PROBE("setregset-result", r == 0 && was == -EBADF, "r %ld errno %d was %ld", r, errno, was); }
  /* A signal's stop: kept from the tracee, then passed on. */
  st = go(p, PTRACE_CONT, 0);
  { siginfo_t si; memset(&si, 0, sizeof si); r = ptrace(PTRACE_GETSIGINFO, p, 0, &si);
    PROBE("signal-stop", STOPPED(st, SIGUSR1) && r == 0 && si.si_signo == SIGUSR1 && si.si_pid == p, "st %x r %ld signo %d pid %d", st, r, si.si_signo, (int)si.si_pid); }
  st = go(p, PTRACE_CONT, 0); PROBE("signal-stop-second", STOPPED(st, SIGUSR2), "st %x", st);
  /* The exit's event, and then the exit: the tracee's own account of what happened to it. */
  st = go(p, PTRACE_CONT, SIGUSR2);
  { unsigned long msg = 0; r = ptrace(PTRACE_GETEVENTMSG, p, 0, &msg);
    PROBE("exit-event", STOPPED(st, SIGTRAP | PTRACE_EVENT_EXIT << 8) && r == 0 && msg == 30 << 8, "st %x r %ld msg %#lx", st, r, msg); }
  st = go(p, PTRACE_CONT, 0);
  PROBE("signal-suppressed-and-passed", WIFEXITED(st) && (WEXITSTATUS(st) & 3) == 2, "st %x", st);
  PROBE("tracee-saw-the-changes", WIFEXITED(st) && WEXITSTATUS(st) == 30, "st %x", st);
  errno = 0; r = ptrace(PTRACE_CONT, p, 0, 0); PROBE("gone-ESRCH", r < 0 && errno == ESRCH, "r %ld errno %d", r, errno);

  /* The exec's event; a running tracee refuses requests; SIGSTOP from its tracer; detach, after which it runs free. */
  p = start("waits", 1);
  r = waitpid(p, &st, 0); PROBE("own-sigstop-stop", r == p && STOPPED(st, SIGSTOP), "r %ld st %x", r, st);
  ptrace(PTRACE_SETOPTIONS, p, 0, PTRACE_O_TRACEEXEC);
  st = go(p, PTRACE_CONT, 0); PROBE("exec-event", STOPPED(st, SIGTRAP | PTRACE_EVENT_EXEC << 8), "st %x", st);
  errno = 0; r = ptrace(PTRACE_SINGLESTEP, p, 0, 0); PROBE("singlestep-without-stop-points-EIO", r < 0 && errno == EIO, "r %ld errno %d", r, errno);
  ptrace(PTRACE_CONT, p, 0, 0);
  usleep(200000);
  errno = 0; r = ptrace(PTRACE_PEEKDATA, p, (void *)&word, 0); PROBE("running-ESRCH", r < 0 && errno == ESRCH, "r %ld errno %d", r, errno);
  r = waitpid(p, &st, WNOHANG); PROBE("running-wnohang-0", r == 0, "r %ld st %x", r, st);
  kill(p, SIGUSR2); /* which it ignores: a stop all the same */
  r = waitpid(p, &st, 0); PROBE("ignored-signal-stop", r == p && STOPPED(st, SIGUSR2), "r %ld st %x", r, st);
  ptrace(PTRACE_CONT, p, 0, SIGUSR2);
  kill(p, SIGSTOP);
  r = waitpid(p, &st, 0); PROBE("tracer-sigstop-stop", r == p && STOPPED(st, SIGSTOP), "r %ld st %x", r, st);
  r = ptrace(PTRACE_DETACH, p, 0, 0); PROBE("detach", r == 0, "errno %d", errno);
  errno = 0; r = ptrace(PTRACE_CONT, p, 0, 0); PROBE("detached-ESRCH", r < 0 && errno == ESRCH, "r %ld errno %d", r, errno);
  kill(p, SIGUSR1); /* its handler, with no stop on the way: it exits 42 */
  r = waitpid(p, &st, 0); PROBE("detached-runs-free", r == p && WIFEXITED(st) && WEXITSTATUS(st) == 42, "r %ld st %x", r, st);

  /* SIGKILL ends a stopped tracee. */
  p = start("waits", 0);
  waitpid(p, &st, 0);
  kill(p, SIGKILL);
  r = waitpid(p, &st, 0); PROBE("sigkill-of-stopped", r == p && WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL, "r %ld st %x", r, st);
  p = start("waits", 0);
  waitpid(p, &st, 0);
  r = ptrace(PTRACE_KILL, p, 0, 0);
  PROBE("ptrace-kill", r == 0 && waitpid(p, &st, 0) == p && WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL, "r %ld st %x", r, st);

  /* Nobody but its tracer: a stranger (another program, which finds no table by any name) and the tracer's own fork are refused, and it is as it was. */
  p = start("waits", 0);
  waitpid(p, &st, 0);
  { char n[16]; int s1 = -1, s2 = -1; pid_t o;
    snprintf(n, sizeof n, "%d", (int)p);
    if ((o = fork()) == 0) { execl("/proc/self/exe", "x", "outsider", n, (char *)0); _exit(0); }
    waitpid(o, &s1, 0);
    if ((o = fork()) == 0) _exit(outsider(p, 1));
    waitpid(o, &s2, 0);
    PROBE("stranger-refused", WIFEXITED(s1) && WEXITSTATUS(s1) == 31, "st %x", s1);
    PROBE("tracers-fork-refused", WIFEXITED(s2) && WEXITSTATUS(s2) == 15, "st %x", s2);
    /* Another tracee of the same tracer: each has a slot of its own, and is refused its sibling's memory and commands. */
    if ((o = fork()) == 0) { if (ptrace(PTRACE_TRACEME, 0, 0, 0) < 0) _exit(98); _exit(outsider(p, 1)); }
    waitpid(o, &s2, 0);
    PROBE("sibling-tracee-refused", WIFEXITED(s2) && WEXITSTATUS(s2) == 15, "st %x", s2);
    errno = 0; r = ptrace(PTRACE_PEEKDATA, p, (void *)&word, 0); PROBE("tracee-untouched", r == 0x1234 && errno == 0 && waitpid(p, &st, WNOHANG) == 0, "r %#lx errno %d", r, errno); }
  ptrace(PTRACE_KILL, p, 0, 0); waitpid(p, &st, 0);

  /* A fork's event, and the child followed: it stops before it runs, its calls and its end are its tracer's to see. */
  p = start("forks", 1);
  waitpid(p, &st, 0);
  ptrace(PTRACE_SETOPTIONS, p, 0, PTRACE_O_TRACEFORK | PTRACE_O_TRACESYSGOOD);
  { struct followed f = follow(p, PTRACE_EVENT_FORK);
    PROBE("fork-event", f.events == 1 && f.msg > 1 && f.msg == (unsigned long)f.pid && WIFEXITED(f.parent) && WEXITSTATUS(f.parent) == 3, "seen %d msg %lu child %d st %x", f.events, f.msg, (int)f.pid, f.parent);
    PROBE("fork-followed-sigstop", f.sigstop, "child %d", (int)f.pid);
    PROBE("fork-followed-calls", f.calls >= 2, "%d", f.calls);
    PROBE("fork-followed-exit", WIFEXITED(f.child) && WEXITSTATUS(f.child) == 7, "st %x", f.child); }
  /* posix_spawn is Linux's vfork and exec: the event, and the program followed from its start. */
  p = start("spawns", 1);
  waitpid(p, &st, 0);
  ptrace(PTRACE_SETOPTIONS, p, 0, PTRACE_O_TRACEVFORK | PTRACE_O_TRACEEXEC | PTRACE_O_TRACESYSGOOD);
  { struct followed f = follow(p, PTRACE_EVENT_VFORK);
    PROBE("spawn-vfork-event", f.events == 1 && f.msg == (unsigned long)f.pid && WIFEXITED(f.parent) && WEXITSTATUS(f.parent) == 4, "seen %d msg %lu child %d st %x", f.events, f.msg, (int)f.pid, f.parent);
    PROBE("spawn-followed-sigstop-exec", f.sigstop && f.execs == 1 && f.calls >= 2, "sigstop %d execs %d calls %d", f.sigstop, f.execs, f.calls);
    PROBE("spawn-followed-exit", WIFEXITED(f.child) && WEXITSTATUS(f.child) == 5, "st %x", f.child); }

  /* PTRACE_O_EXITKILL: the tracer ends, and its tracee with it. */
  { int pp[2]; pipe(pp);
    pid_t tracer = fork();
    if (tracer == 0) {
      pid_t t = start("waits", 0); int s;
      waitpid(t, &s, 0);
      ptrace(PTRACE_SETOPTIONS, t, 0, PTRACE_O_EXITKILL);
      ptrace(PTRACE_CONT, t, 0, 0);
      write(pp[1], &t, sizeof t);
      _exit(0);
    }
    pid_t t = 0; read(pp[0], &t, sizeof t); waitpid(tracer, &st, 0);
    int n = 0; while (n < 100 && kill(t, 0) == 0) { usleep(50000); n++; }
    PROBE("exitkill", t > 0 && n < 100, "tracee %d still there", (int)t); close(pp[0]); close(pp[1]); }

  /* Attaching to a program that runs: SIGSTOP's stop, its memory, its calls, a second tracer refused, and on its way again. */
  p = run("ticks");
  r = ptrace(PTRACE_ATTACH, p, 0, 0); PROBE("attach", r == 0 && waitpid(p, &st, __WALL) == p && STOPPED(st, SIGSTOP), "r %ld errno %d st %x", r, errno, st);
  { char buf[8] = ""; struct iovec mine = { buf, 5 }, its = { text, 5 };
    errno = 0; r = ptrace(PTRACE_PEEKDATA, p, (void *)&word, 0);
    PROBE("attach-reads-memory", r == 0x1234 && errno == 0 && process_vm_readv(p, &mine, 1, &its, 1, 0) == 5 && !memcmp(buf, "hello", 5), "r %#lx errno %d '%s'", r, errno, buf); }
  ptrace(PTRACE_SETOPTIONS, p, 0, PTRACE_O_TRACESYSGOOD);
  { int n = 0, ok = 0;
    for (; n < 100 && !ok; n++) {
      st = go(p, PTRACE_SYSCALL, 0);
      if (!STOPPED(st, SIGTRAP | 0x80)) break;
      memset(&info, 0, sizeof info); r = ptrace(PTRACE_GET_SYSCALL_INFO, p, sizeof info, &info);
      ok = r > 0 && info.op == PTRACE_SYSCALL_INFO_ENTRY && info.entry.nr == SYS_getppid;
    }
    PROBE("attach-syscall-stops", ok, "after %d stops: st %x r %ld op %d nr %d", n, st, r, info.op, (int)info.entry.nr); }
  r = tries(PTRACE_SEIZE, p); PROBE("attach-traced-already-EPERM", r == EPERM, "errno %ld", r);
  r = ptrace(PTRACE_DETACH, p, 0, 0);
  kill(p, SIGUSR2); usleep(100000); /* which it ignores, and no tracer sees */
  PROBE("attach-detach-runs-on", r == 0 && waitpid(p, &st, WNOHANG | __WALL) == 0 && ends42(p), "r %ld errno %d st %x", r, errno, st);

  /* PTRACE_SEIZE stops nothing; PTRACE_INTERRUPT does, with its event. A program attached to that is another's child ends in its tracer's sight. */
  { int pp[2]; pid_t mid, t = 0; pipe(pp);
    if ((mid = fork()) == 0) { t = run("ticks"); write(pp[1], &t, sizeof t); waitpid(t, &st, 0); _exit(WIFEXITED(st) ? WEXITSTATUS(st) : 1); }
    read(pp[0], &t, sizeof t); close(pp[0]); close(pp[1]);
    r = ptrace(PTRACE_SEIZE, t, 0, PTRACE_O_TRACESYSGOOD); usleep(100000);
    PROBE("seize", r == 0 && waitpid(t, &st, WNOHANG | __WALL) == 0, "r %ld errno %d st %x", r, errno, st);
    r = ptrace(PTRACE_INTERRUPT, t, 0, 0);
    PROBE("seize-interrupt", r == 0 && waitpid(t, &st, __WALL) == t && STOPPED(st, SIGTRAP | PTRACE_EVENT_STOP << 8), "r %ld errno %d st %x", r, errno, st);
    ptrace(PTRACE_CONT, t, 0, 0);
    kill(t, SIGUSR1);
    r = waitpid(t, &st, __WALL); PROBE("attached-signal-stop", r == t && STOPPED(st, SIGUSR1), "r %ld st %x", r, st);
    ptrace(PTRACE_CONT, t, 0, SIGUSR1);
    r = waitpid(t, &st, __WALL); PROBE("attached-anothers-child-end", r == t && WIFEXITED(st) && WEXITSTATUS(st) == 42, "r %ld st %x", r, st);
    r = waitpid(mid, &st, 0); PROBE("attached-parent-sees-end", r == mid && WIFEXITED(st) && WEXITSTATUS(st) == 42, "r %ld st %x", r, st); }

  /* Refused, and the program none the worse: one that said no; an attacher without the grant; a program that holds a
     grant (this one's own fork); what is no process. */
  p = run("private");
  errno = 0; r = ptrace(PTRACE_ATTACH, p, 0, 0); PROBE("attach-undumpable-EPERM", r < 0 && errno == EPERM && ends42(p), "r %ld errno %d", r, errno);
  p = run("ticks");
  { char n[16]; int s1 = -1; pid_t o;
    snprintf(n, sizeof n, "%d", (int)p);
    if ((o = fork()) == 0) { execl("/proc/self/exe", "x", "attacher", n, (char *)0); _exit(0); }
    waitpid(o, &s1, 0);
    PROBE("attach-without-grant-EPERM", WIFEXITED(s1) && WEXITSTATUS(s1) == EPERM, "st %x", s1); }
  errno = 0; r = ptrace(PTRACE_INTERRUPT, p, 0, 0); PROBE("interrupt-not-a-tracee-ESRCH", r < 0 && errno == ESRCH && ends42(p), "r %ld errno %d", r, errno);
  { int pp[2]; char c; pipe(pp);
    if ((p = fork()) == 0) { close(pp[1]); read(pp[0], &c, 1); _exit(0); }
    errno = 0; r = ptrace(PTRACE_ATTACH, p, 0, 0); PROBE("attach-granted-program-EPERM", r < 0 && errno == EPERM, "r %ld errno %d", r, errno);
    close(pp[0]); close(pp[1]); waitpid(p, &st, 0); }
  errno = 0; r = ptrace(PTRACE_ATTACH, 99999, 0, 0); PROBE("attach-nobody-ESRCH", r < 0 && errno == ESRCH, "r %ld errno %d", r, errno);
  return 0;
}
