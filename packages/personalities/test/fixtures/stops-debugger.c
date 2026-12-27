// A debugger of a program loaded with stop points, as a ptrace tracer in OSSys (ADR 0150; ossys/ptrace.h): it starts
// the program as its tracee, asking for stop points (the program's output to the file stops.out), and does what its
// standard input says, a command a line, answering each on one line before it prompts again. What the numbers mean
// (the line a stop point is on, the function a frame is in) it does not know: the test reads the program's DWARF.
//
//   m <stop point> <0|1>   sets or clears a breakpoint: a byte poked into the stop points' table
//   g, s, n, f             go, step, next, finish: then it waits for the stop, or the end
//   p <address> <length>   bytes of the program's memory, in hexadecimal
//   i                      the program's process number
//   q                      leaves, the program still stopped
//
// A stop is answered "stop,<stop point>,<cut>,<place>,<base>,..." (two numbers a frame, innermost first; commas, since
// a terminal that wraps a long line may drop a blank where it does), the program's end "ended,<status>,<milliseconds
// since it was last told to run>", with which it ends too. A signal on its way to the program is not a stop it
// reports: the program goes on with it. Started as `-plain program ...` it only runs the program, untraced, and says
// the same of its end.
#define _GNU_SOURCE
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <ossys/ptrace.h>

extern char **environ;
static pid_t child;
static struct timespec began;
static struct ptrace_ossys_stops stops;

static int ended(int status) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  printf("ended,%d,%ld\n", WEXITSTATUS(status), (long)((now.tv_sec - began.tv_sec) * 1000 + (now.tv_nsec - began.tv_nsec) / 1000000));
  return 0;
}

/* Waits for the program to stop at a stop point (or at its start) and says where; 0 if it ended instead. */
static int stopped(void) {
  static struct ptrace_ossys_frame frames[4096];
  struct iovec set;
  int status;
  for (;;) {
    if (waitpid(child, &status, 0) != child) { perror("wait"); exit(1); }
    if (!WIFSTOPPED(status)) return ended(status);
    if (WSTOPSIG(status) == SIGTRAP) break;
    ptrace(PTRACE_CONT, child, 0, WSTOPSIG(status));
  }
  set = (struct iovec){ &stops, sizeof stops };
  if (ptrace(PTRACE_GETREGSET, child, NT_OSSYS_STOPS, &set) < 0) { perror("the stop points"); exit(1); }
  set = (struct iovec){ frames, sizeof frames };
  if (ptrace(PTRACE_GETREGSET, child, NT_OSSYS_FRAMES, &set) < 0) { perror("the frames"); exit(1); }
  printf("stop,%d,%u", stops.stop, stops.cut);
  for (size_t i = 0; i < set.iov_len / sizeof *frames; i++) printf(",%u,%u", frames[i].pc, frames[i].base);
  printf("\n");
  return 1;
}

int main(int argc, char **argv) {
  char line[128];
  int plain = argc > 2 && !strcmp(argv[1], "-plain"), status;
  posix_spawn_file_actions_t to;
  if (argc < 2 + plain) return 2;
  posix_spawn_file_actions_init(&to);
  posix_spawn_file_actions_addopen(&to, 1, "stops.out", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  clock_gettime(CLOCK_MONOTONIC, &began);
  if (!plain && ptrace(PTRACE_OSSYS_SPAWN, 0, 0, PTRACE_O_OSSYS_STOPS) < 0) { perror("ptrace"); return 1; }
  if (posix_spawn(&child, argv[1 + plain], &to, NULL, argv + 1 + plain, environ)) { perror(argv[1 + plain]); return 1; }
  if (plain) { waitpid(child, &status, 0); return ended(status); }
  for (int there = stopped(); there;) {
    unsigned a = 0, b = 0;
    printf("(dbg) ");
    fflush(stdout);
    if (!fgets(line, sizeof line, stdin) || line[0] == 'q') return 0;
    sscanf(line + 1, "%u %u", &a, &b);
    if (line[0] == 'i') printf("pid %d\n", (int)child);
    else if (line[0] == 'm') {
      // (A word at a time is what ptrace pokes; a stop point is a byte, so the three beside it are put back as they were.)
      void *at = (void *)(unsigned long)(stops.table + a);
      long word = ptrace(PTRACE_PEEKDATA, child, at, 0);
      if (a >= stops.count || ptrace(PTRACE_POKEDATA, child, at, (word & ~0xffL) | (b ? 1 : 0)) < 0) printf("marked -1\n");
      else printf("marked %d\n", (int)(ptrace(PTRACE_PEEKDATA, child, at, 0) & 0xff));
    } else if (line[0] == 'p') {
      unsigned char bytes[512];
      struct iovec mine = { bytes, b > sizeof bytes ? sizeof bytes : b }, its = { (void *)(unsigned long)a, mine.iov_len };
      ssize_t n = process_vm_readv(child, &mine, 1, &its, 1, 0);
      for (ssize_t i = 0; i < n; i++) printf("%02x", bytes[i]);
      printf("\n");
    } else if (strchr("gsnf", line[0])) {
      clock_gettime(CLOCK_MONOTONIC, &began);
      if (line[0] == 'g') ptrace(PTRACE_CONT, child, 0, 0);
      else if (ptrace(PTRACE_OSSYS_STEP, child, (void *)(strchr("snf", line[0]) - "snf"), 0) < 0) perror("step");
      there = stopped();
    }
  }
  return 0;
}
