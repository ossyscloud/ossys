// build: -Ipackages/c/include
// trace: shows the system calls a program makes, each with its arguments and its result, the signals it is sent and
// how it ends. OSSys's own, on its ptrace (ossys/ptrace.h); not strace, though a line reads much as strace's does.
//
//   trace [-f] [-o file] program [argument...]
//   trace [-f] [-o file] -p pid
//
// The program is started here and traced from its exec; or, with `-p`, a program that runs is attached to
// (PTRACE_SEIZE: this program must have been granted ossys:kernel/attach, `*grant /bin/trace ossys:kernel/attach`, and
// the program not have said no) and let go again, running, when this one is interrupted. Text arguments are shown as text (a path, what was written or
// read, up to 32 bytes), flags and modes as numbers; a call this does not know by name is shown by its number with its
// six arguments in hexadecimal. A program the traced one starts is not traced (its fork or spawn is shown, with the
// child's process number) unless `-f` is given: then every program it and they start is, a fork's child from its first
// call and a spawned program from its exec, and each line begins with its process, `[pid N]`. The calls of a program's
// threads are all shown, each line beginning with its thread in the same way once there is more than one. A program that is not
// one of OSSys's own (a Linux program, a WASI one) shows its exec and its end, and nothing between.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>
#include <ossys/ptrace.h>

// How each argument is shown: d a number, u unsigned, x hexadecimal, o octal, p a pointer, f a descriptor (AT_FDCWD
// by name), s text ending in a zero, b bytes whose count is the next argument, B bytes the call fills in, known at its
// exit (their count is the result), a a list of texts (execve's). Arguments past the format are not shown.
static const struct call { int nr; const char *name, *args; } calls[] = {
  { SYS_getcwd, "getcwd", "Bu" }, { SYS_dup, "dup", "d" }, { SYS_dup3, "dup3", "ddx" }, { SYS_fcntl64, "fcntl", "ddx" }, { SYS_ioctl, "ioctl", "dxp" },
  { SYS_flock, "flock", "dd" }, { SYS_mkdirat, "mkdirat", "fso" }, { SYS_unlinkat, "unlinkat", "fsx" }, { SYS_symlinkat, "symlinkat", "sfs" },
  { SYS_linkat, "linkat", "fsfsx" }, { SYS_statfs64, "statfs", "sup" }, { SYS_fstatfs64, "fstatfs", "dup" }, { SYS_truncate64, "truncate", "s" },
  { SYS_ftruncate64, "ftruncate", "d" }, { SYS_faccessat, "faccessat", "fsd" }, { SYS_chdir, "chdir", "s" }, { SYS_fchdir, "fchdir", "d" },
  { SYS_fchmod, "fchmod", "do" }, { SYS_fchmodat, "fchmodat", "fso" }, { SYS_fchownat, "fchownat", "fsddx" }, { SYS_fchown, "fchown", "ddd" },
  { SYS_openat, "openat", "fsxo" }, { SYS_close, "close", "d" }, { SYS_pipe2, "pipe2", "px" }, { SYS_getdents64, "getdents64", "dpu" },
  { SYS__llseek, "llseek", "dxxpd" }, { SYS_read, "read", "dBu" }, { SYS_write, "write", "dbu" }, { SYS_readv, "readv", "dpd" }, { SYS_writev, "writev", "dpd" },
  { SYS_pread64, "pread64", "dBu" }, { SYS_pwrite64, "pwrite64", "dbu" }, { SYS_readlinkat, "readlinkat", "fsBu" }, { SYS_sync, "sync", "" },
  { SYS_fsync, "fsync", "d" }, { SYS_fdatasync, "fdatasync", "d" }, { SYS_exit, "exit", "d" }, { SYS_exit_group, "exit_group", "d" },
  { SYS_waitid, "waitid", "ddpxp" }, { SYS_set_tid_address, "set_tid_address", "p" }, { SYS_set_robust_list, "set_robust_list", "pu" },
  { SYS_nanosleep, "nanosleep", "pp" }, { SYS_getitimer, "getitimer", "dp" }, { SYS_setitimer, "setitimer", "dpp" }, { SYS_sched_yield, "sched_yield", "" },
  { SYS_sched_getaffinity, "sched_getaffinity", "dup" }, { SYS_kill, "kill", "dd" }, { SYS_tkill, "tkill", "dd" }, { SYS_tgkill, "tgkill", "ddd" },
  { SYS_sigaltstack, "sigaltstack", "pp" }, { SYS_rt_sigsuspend, "rt_sigsuspend", "pu" }, { SYS_rt_sigaction, "rt_sigaction", "dppu" },
  { SYS_rt_sigprocmask, "rt_sigprocmask", "dppu" }, { SYS_rt_sigpending, "rt_sigpending", "pu" }, { SYS_setpriority, "setpriority", "ddd" },
  { SYS_getpriority, "getpriority", "dd" }, { SYS_setgid, "setgid", "d" }, { SYS_setuid, "setuid", "d" }, { SYS_times, "times", "p" },
  { SYS_setpgid, "setpgid", "dd" }, { SYS_getpgid, "getpgid", "d" }, { SYS_getsid, "getsid", "d" }, { SYS_setsid, "setsid", "" },
  { SYS_getgroups, "getgroups", "dp" }, { SYS_uname, "uname", "p" }, { SYS_getrusage, "getrusage", "dp" }, { SYS_umask, "umask", "o" },
  { SYS_prctl, "prctl", "dxxxx" }, { SYS_getpid, "getpid", "" }, { SYS_getppid, "getppid", "" }, { SYS_getuid, "getuid", "" }, { SYS_geteuid, "geteuid", "" },
  { SYS_getgid, "getgid", "" }, { SYS_getegid, "getegid", "" }, { SYS_gettid, "gettid", "" }, { SYS_sysinfo, "sysinfo", "p" },
  { SYS_socket, "socket", "ddd" }, { SYS_socketpair, "socketpair", "dddp" }, { SYS_bind, "bind", "dpu" }, { SYS_listen, "listen", "dd" },
  { SYS_accept, "accept", "dpp" }, { SYS_connect, "connect", "dpu" }, { SYS_getsockname, "getsockname", "dpp" }, { SYS_getpeername, "getpeername", "dpp" },
  { SYS_sendto, "sendto", "dbuxpu" }, { SYS_recvfrom, "recvfrom", "dBuxpp" }, { SYS_setsockopt, "setsockopt", "dddpu" }, { SYS_getsockopt, "getsockopt", "dddpp" },
  { SYS_shutdown, "shutdown", "dd" }, { SYS_sendmsg, "sendmsg", "dpx" }, { SYS_recvmsg, "recvmsg", "dpx" }, { SYS_accept4, "accept4", "dppx" },
  { SYS_brk, "brk", "p" }, { SYS_munmap, "munmap", "pu" }, { SYS_mremap, "mremap", "puux" }, { SYS_execve, "execve", "sap" }, { SYS_mmap2, "mmap", "puxxdu" }, { SYS_fadvise64_64, "fadvise64", "d" },
  { SYS_mprotect, "mprotect", "pux" }, { SYS_madvise, "madvise", "pud" }, { SYS_prlimit64, "prlimit64", "ddpp" }, { SYS_renameat2, "renameat2", "fsfsx" },
  { SYS_getrandom, "getrandom", "pux" }, { SYS_memfd_create, "memfd_create", "sx" }, { SYS_statx, "statx", "fsxxp" }, { SYS_clock_gettime64, "clock_gettime", "dp" },
  { SYS_clock_nanosleep_time64, "clock_nanosleep", "dxpp" }, { SYS_utimensat_time64, "utimensat", "fspx" }, { SYS_pselect6_time64, "pselect6", "dppppp" },
  { SYS_ppoll_time64, "ppoll", "pdpp" }, { SYS_faccessat2, "faccessat2", "fsdx" }, { SYS_futex_time64, "futex", "pdxpp" }, { SYS_epoll_create1, "epoll_create1", "x" },
  { SYS_epoll_ctl, "epoll_ctl", "dddp" }, { SYS_epoll_pwait, "epoll_pwait", "dpdd" }, { SYS_eventfd2, "eventfd2", "ux" }, { SYS_ptrace, "ptrace", "xdpp" },
  { SYS_process_vm_readv, "process_vm_readv", "dpupu" }, { SYS_process_vm_writev, "process_vm_writev", "dpupu" },
  // OSSys's own (packages/personalities/src/posix.ts).
  { 1100, "ossys_sem", "dxxx" }, { 1101, "ossys_spawn", "sappdp" }, { 1103, "ossys_shared", "dxxxx" }, { 1105, "ossys_websocket", "dxxx" },
};

static pid_t child;
static FILE *out;

/* `n` bytes of the traced program's memory at `at`: how many were read. */
static size_t peek(unsigned long at, void *to, size_t n) {
  struct iovec mine = { to, n }, its = { (void *)at, n };
  ssize_t r = process_vm_readv(child, &mine, 1, &its, 1, 0);
  return r < 0 ? 0 : (size_t)r;
}

/* Bytes as a C string would write them, 32 at most. */
static void text(const unsigned char *s, size_t n, int more) {
  fputc('"', out);
  for (size_t i = 0; i < n; i++) {
    unsigned char c = s[i];
    if (c == '\n') fputs("\\n", out);
    else if (c == '\t') fputs("\\t", out);
    else if (c == '"' || c == '\\') fprintf(out, "\\%c", c);
    else if (c < 32 || c > 126) fprintf(out, "\\%o", c);
    else fputc(c, out);
  }
  fputc('"', out);
  if (more) fputs("...", out);
}

static void string(unsigned long at) {
  unsigned char s[65];
  size_t n = at ? peek(at, s, 64) : 0, len = 0;
  if (!at) { fputs("NULL", out); return; }
  while (len < n && s[len]) len++;
  text(s, len, len == 64);
}

static void bytes(unsigned long at, long count) {
  unsigned char s[32];
  size_t n = count < 0 ? 0 : peek(at, s, count > 32 ? 32 : (size_t)count);
  text(s, n, count > 32);
}

/* Shows arguments from the `from`th on, up to one that is known only at the call's exit (unless this is the exit,
   whose result is `result`): the argument it stopped before, or -1 when all are shown. */
static int arguments(const struct call *c, const struct user_regs_struct *r, int from, int exiting, long result) {
  for (int i = from; c->args[i]; i++) {
    unsigned long a = r->args[i];
    if (c->args[i] == 'B' && !exiting) return i;
    if (i) fputs(", ", out);
    switch (c->args[i]) {
      case 'd': fprintf(out, "%ld", (long)a); break;
      case 'u': fprintf(out, "%lu", a); break;
      case 'o': fprintf(out, "%#lo", a); break;
      case 'f': if ((int)a == AT_FDCWD) fputs("AT_FDCWD", out); else fprintf(out, "%ld", (long)a); break;
      case 's': string(a); break;
      case 'b': bytes(a, (long)r->args[i + 1]); break;
      case 'B': if (result < 0) fprintf(out, "%#lx", a); else bytes(a, result); break;
      case 'a': {
        fputc('[', out);
        for (int k = 0; a; k++) {
          unsigned long word = 0;
          if (peek(a + (unsigned long)k * sizeof word, &word, sizeof word) != sizeof word || !word) break;
          if (k) fputs(", ", out);
          if (k == 8) { fputs("...", out); break; }
          string(word);
        }
        fputc(']', out);
        break;
      }
      case 'p': if (!a) { fputs("NULL", out); break; } /* fall through */
      default: fprintf(out, "%#lx", a);
    }
  }
  return -1;
}

static const struct call *find(unsigned long nr) {
  static struct call unknown;
  static char name[24];
  for (size_t i = 0; i < sizeof calls / sizeof *calls; i++) if ((unsigned long)calls[i].nr == nr) return &calls[i];
  snprintf(name, sizeof name, "syscall_%lu", nr);
  unknown = (struct call){ (int)nr, name, "xxxxxx" };
  return &unknown;
}

static const char *signame(int sig) {
  static const char *const names[] = { "0", "SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGBUS", "SIGFPE", "SIGKILL", "SIGUSR1", "SIGSEGV",
    "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGSTKFLT", "SIGCHLD", "SIGCONT", "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU", "SIGXFSZ",
    "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGIO", "SIGPWR", "SIGSYS" };
  static char other[16];
  if (sig >= 0 && sig < 32) return names[sig];
  snprintf(other, sizeof other, "SIG%d", sig);
  return other;
}

/* The programs traced: with -f, the first and those it and they start. `entered`: 1 inside a call whose line is begun,
   2 if that line was broken off. `begun`: the one whose line is begun and not ended, which anything else breaks off. */
static struct tracee { pid_t pid; int entered, deferred; const struct call *call; pid_t of; } tracees[32], threads[256], *begun; // (a thread but the first: the process it is `of`)
static int follow, several; // (with several threads every line says whose it is)

static struct tracee *tracee(pid_t pid, int make) {
  struct tracee *spare = NULL;
  for (struct tracee *t = tracees; t < tracees + 32; t++) { if (t->pid == pid) return t; if (!t->pid && !spare) spare = t; }
  if (make && spare) *spare = (struct tracee){ pid, 0, -1, NULL, 0 };
  return make ? spare : NULL;
}

/* The thread `tid` of the process `t`: itself for its first (and where there is no room for more). */
static struct tracee *thread(struct tracee *t, pid_t tid) {
  struct tracee *spare = NULL;
  if (tid == t->pid) return t;
  for (struct tracee *o = threads; o < threads + 256; o++) { if (o->pid == tid) return o; if (!o->pid && !spare) spare = o; }
  if (spare) *spare = (struct tracee){ tid, 0, -1, NULL, t->pid };
  return spare ? spare : t;
}

/* A line of `t` begins, or (`resume`) goes on: another's that is begun is broken off, and so is its own unless it goes on. */
static void line(struct tracee *t, int resume) {
  if (begun && (begun != t || !resume)) { fputs(" <unfinished ...>\n", out); begun->entered = 2; begun = NULL; }
  if (t->of) several = 1;
  if (begun != t && (follow || several)) fprintf(out, "[pid %d] ", (int)t->pid);
}

static volatile sig_atomic_t leaving;
static void interrupted(int sig) { (void)sig; leaving = 1; }

int main(int argc, char **argv) {
  int at = 1, status, result = 0, attach = 0;
  pid_t first;
  struct user_regs_struct regs;
  struct iovec set = { &regs, sizeof regs };
  out = stderr;
  for (; at < argc && argv[at][0] == '-'; at++) {
    if (!strcmp(argv[at], "-o") && at + 1 < argc) {
      out = fopen(argv[++at], "we");
      if (!out) { perror(argv[at]); return 1; }
    } else if (!strcmp(argv[at], "-f")) follow = 1;
    else if (!strcmp(argv[at], "-p") && at + 1 < argc) attach = atoi(argv[++at]);
    else if (!strcmp(argv[at], "--")) { at++; break; }
    else { at = argc; break; }
  }
  if (at >= argc && attach <= 0) { fputs("usage: trace [-f] [-o file] program [argument...]\n       trace [-f] [-o file] -p pid\n", stderr); return 2; }
  if (attach > 0) {
    // (No stop of its own: it is seized, and its calls are stops from the next. Ctrl-C here lets it go and leaves it running.)
    int options = PTRACE_O_TRACESYSGOOD | PTRACE_O_TRACEEXEC | PTRACE_O_TRACEFORK | (follow ? PTRACE_O_TRACEVFORK : 0);
    first = attach;
    if (ptrace(PTRACE_SEIZE, first, 0, options) < 0) {
      fprintf(stderr, "trace: %d: %s%s\n", (int)first, strerror(errno), errno == EPERM ? " (attaching takes the grant ossys:kernel/attach, a program started after it was granted, and one that has not said no)" : "");
      return 1;
    }
    // (Without SA_RESTART: the wait below is to come back.)
    struct sigaction sa = { .sa_handler = interrupted };
    sigaction(SIGINT, &sa, NULL); sigaction(SIGTERM, &sa, NULL);
    tracee(first, 1);
    if (ptrace(PTRACE_INTERRUPT, first, 0, 0) < 0) { perror("trace: ptrace"); return 1; }
    goto traced;
  }
  first = fork();
  if (first < 0) { perror("trace: fork"); return 1; }
  if (first == 0) {
    ptrace(PTRACE_TRACEME, 0, 0, 0);
    // (So that the tracer has its options set before the exec, and sees that as a call.)
    raise(SIGSTOP);
    execvp(argv[at], argv + at);
    fprintf(stderr, "trace: %s: %s\n", argv[at], strerror(errno));
    _exit(127);
  }
  if (waitpid(first, &status, 0) != first || !WIFSTOPPED(status)) { fputs("trace: the program could not be traced\n", stderr); return 1; }
  // (A fork's child is a tracee from its start, which is how the fork is seen at all: without -f it is let go at once.
  // A spawn is a call, shown as one, and what it starts is traced only with -f.)
  ptrace(PTRACE_SETOPTIONS, first, 0, PTRACE_O_TRACESYSGOOD | PTRACE_O_TRACEEXEC | PTRACE_O_TRACEFORK | (follow ? PTRACE_O_TRACEVFORK : 0) | PTRACE_O_EXITKILL);
  // (Its own signals are the traced program's to answer: Ctrl-C reaches both, and this waits for the program's end.)
  signal(SIGINT, SIG_IGN); signal(SIGQUIT, SIG_IGN);
  tracee(first, 1);
  if (ptrace(PTRACE_SYSCALL, first, 0, 0) < 0) { perror("trace: ptrace"); return 1; }
traced:
  for (;;) {
    int sig = 0;
    child = waitpid(-1, &status, __WALL);
    // (Interrupted, of a program attached to: each is stopped, if it runs, and let go.)
    if (attach > 0 && leaving) {
      for (struct tracee *o = tracees; o < tracees + 32; o++) {
        if (!o->pid) continue;
        if (ptrace(PTRACE_DETACH, o->pid, 0, 0) == 0 || ptrace(PTRACE_INTERRUPT, o->pid, 0, 0) < 0) continue;
        if (waitpid(o->pid, &status, __WALL) == o->pid && WIFSTOPPED(status)) ptrace(PTRACE_DETACH, o->pid, 0, 0);
      }
      if (begun) fputs(" <detached ...>\n", out);
      return 0;
    }
    if (child < 0 && errno == EINTR) continue;
    if (child < 0) { perror("trace: wait"); return 1; }
    struct tracee *t = tracee(child, 0);
    if (!t) {
      // (A child of a traced program, at its first stop. Its end, if it was let go: this is not its parent.)
      if (!WIFSTOPPED(status)) continue;
      if (!follow || !(t = tracee(child, 1))) { ptrace(PTRACE_DETACH, child, 0, 0); continue; }
      if (WSTOPSIG(status) == SIGSTOP) { ptrace(PTRACE_SYSCALL, child, 0, 0); continue; }
    }
    if (WIFEXITED(status) || WIFSIGNALED(status)) {
      if (t->entered == 1) { line(t, 1); fputs(") = ?\n", out); begun = NULL; }
      line(t, 0);
      if (WIFEXITED(status)) fprintf(out, "+++ exited with %d +++\n", WEXITSTATUS(status));
      else fprintf(out, "+++ killed by %s +++\n", signame(WTERMSIG(status)));
      fflush(out);
      t->pid = 0;
      for (struct tracee *o = threads; o < threads + 256; o++) if (o->of == child) o->pid = 0;
      if (child == first) result = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
      // (It ends with the first program, as that program's own caller would see it end; with -f, when all have.)
      int left = 0;
      for (struct tracee *o = tracees; o < tracees + 32; o++) left += o->pid != 0;
      if (!left || (child == first && !follow)) return result;
      continue;
    }
    if (!WIFSTOPPED(status)) continue;
    int stop = WSTOPSIG(status), event = status >> 16;
    if (stop == (SIGTRAP | 0x80)) {
      set.iov_len = sizeof regs;
      if (ptrace(PTRACE_GETREGSET, child, NT_PRSTATUS, &set) == 0) {
        t = thread(t, (pid_t)regs.tid);
        struct __ptrace_syscall_info info = { 0 };
        if (!t->entered && attach > 0) ptrace(PTRACE_GET_SYSCALL_INFO, child, sizeof info, &info);
        if (info.op == PTRACE_SYSCALL_INFO_EXIT) {
          // (A call it, or this thread of it, was in when it was attached to: its result is all there is to show.)
          line(t, 0);
          if (regs.ret < 0 && regs.ret > -4096) fprintf(out, "<... %s resumed> ) = -1 %s\n", find(regs.nr)->name, strerror((int)-regs.ret));
          else fprintf(out, "<... %s resumed> ) = %ld\n", find(regs.nr)->name, regs.ret);
        } else if (!t->entered) {
          line(t, 0);
          t->call = find(regs.nr);
          fprintf(out, "%s(", t->call->name);
          t->deferred = arguments(t->call, &regs, 0, 0, 0);
          t->entered = 1; begun = t;
          // (A thread's end: nothing more comes of it.)
          if (t->of && regs.nr == SYS_exit) { fputs(") = ?\n", out); begun = NULL; t->pid = 0; }
          // (A call that does not come back has its line now; a wait may be long, so what there is of any line is put out.)
          fflush(out);
        } else {
          // (execve's exit is the new program's: the arguments were the old one's, and were shown at the entry.)
          const struct call *call = t->call;
          int address = call->nr == SYS_brk || call->nr == SYS_mmap2 || call->nr == SYS_mremap;
          line(t, 1);
          if (t->entered == 2) fprintf(out, "<... %s resumed> ", call->name);
          if (t->deferred >= 0 && (unsigned long)call->nr == regs.nr) arguments(call, &regs, t->deferred, 1, regs.ret);
          if (regs.ret < 0 && regs.ret > -4096) fprintf(out, ") = -1 %s\n", strerror((int)-regs.ret));
          else if (address) fprintf(out, ") = %#lx\n", (unsigned long)regs.ret);
          else fprintf(out, ") = %ld\n", regs.ret);
          t->entered = 0; begun = NULL;
        }
      }
    } else if (stop == SIGTRAP && event) {
      // (A fork is not a call here: the event is what shows it. A spawn is a call, whose result is the child.)
      if (event == PTRACE_EVENT_FORK) {
        unsigned long message = 0;
        ptrace(PTRACE_GETEVENTMSG, child, 0, &message);
        line(t, 0);
        fprintf(out, "fork() = %lu\n", message);
      } else if (event == PTRACE_EVENT_STOP) {
        struct ptrace_ossys_thread two[2];
        struct iovec threads_ = { two, sizeof two };
        if (ptrace(PTRACE_GETREGSET, child, NT_OSSYS_THREADS, &threads_) == 0 && threads_.iov_len == sizeof two) several = 1;
      }
    } else if (stop != SIGTRAP) {
      siginfo_t info;
      memset(&info, 0, sizeof info);
      ptrace(PTRACE_GETSIGINFO, child, 0, &info);
      line(t, 0);
      fprintf(out, "--- %s (%d) from %d ---\n", signame(stop), stop, (int)info.si_pid);
      // (It goes on with its signal.)
      sig = stop;
    }
    if (ptrace(PTRACE_SYSCALL, child, 0, sig) < 0 && errno != ESRCH) { perror("trace: ptrace"); return 1; }
  }
}
