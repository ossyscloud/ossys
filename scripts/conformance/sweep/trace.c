/* ptrace: a parent tracing the child it forks (ADR 0150, stage 1). The tracee is this program again. */
#include "probe.h"
#include <spawn.h>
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
  for (;;) pause();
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
  return 0;
}
