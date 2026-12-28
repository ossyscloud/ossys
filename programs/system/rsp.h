// What /bin/debugserver and /bin/debug share of GDB's remote protocol: its numbers for signals, which are its own on
// every system (those below 32 are BSD's), so that a debugger names a signal rightly whatever it takes the program for.
#ifndef RSP_H
#define RSP_H
#include <signal.h>

/* The protocol's number for each of ours (0: it has none; a real-time one is worked out). */
static const unsigned char RSP_SIGNALS[32] = { [SIGHUP] = 1, [SIGINT] = 2, [SIGQUIT] = 3, [SIGILL] = 4, [SIGTRAP] = 5,
  [SIGABRT] = 6, [SIGFPE] = 8, [SIGKILL] = 9, [SIGBUS] = 10, [SIGSEGV] = 11, [SIGSYS] = 12, [SIGPIPE] = 13, [SIGALRM] = 14,
  [SIGTERM] = 15, [SIGURG] = 16, [SIGSTOP] = 17, [SIGTSTP] = 18, [SIGCONT] = 19, [SIGCHLD] = 20, [SIGTTIN] = 21,
  [SIGTTOU] = 22, [SIGIO] = 23, [SIGXCPU] = 24, [SIGXFSZ] = 25, [SIGVTALRM] = 26, [SIGPROF] = 27, [SIGWINCH] = 28,
  [SIGUSR1] = 30, [SIGUSR2] = 31, [SIGPWR] = 32 };
enum { RSP_UNKNOWN = 143 };

static inline int rsp_from_signal(int sig) {
  if (sig > 0 && sig < 32) return RSP_SIGNALS[sig] ? RSP_SIGNALS[sig] : RSP_UNKNOWN;
  return sig == 32 ? 77 : sig == 64 ? 78 : sig > 32 && sig < 64 ? sig + 12 : sig ? RSP_UNKNOWN : 0;
}
/* Ours for the protocol's (0: none, or not known). */
static inline int rsp_to_signal(int n) {
  for (int sig = 1; sig <= 64; sig++) if (n != RSP_UNKNOWN && rsp_from_signal(sig) == n) return sig;
  return 0;
}
#endif
