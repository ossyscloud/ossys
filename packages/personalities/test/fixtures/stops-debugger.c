// The debugger's side of a stop-point session as a program in OSSys (tests/e2e/llvm.spec.ts; ADR 0150): it makes the
// region, starts the program to be debugged with the region's key in its environment (its output to the file
// stops.out), and does what its standard input says, a command a line, answering each on one line before it prompts
// again. What the numbers mean (the line a stop point is on, the function a frame is in) it does not know: the test
// reads the program's DWARF.
//
//   m <stop point> <0|1>   sets or clears a breakpoint
//   g, s, n, f             go, step, next, finish: then it waits for the stop, or the end
//   p <address> <length>   bytes of the program's memory, in hexadecimal
//   q                      leaves, the program still stopped
//
// A stop is answered "stop,<stop point>,<cut>,<function>,<place>,<base>,..." (three numbers a frame, innermost first;
// commas, since a terminal that wraps a long line may drop a blank where it does), the program's end
// "ended,<status>,<milliseconds since it was last told to run>", with which it ends too. Started as `-plain program
// ...` it only runs the program, without the variable, and says the same of its end.
#include <fcntl.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

__attribute__((import_module("ossys"), import_name("shared_load32"))) int32_t load32(int handle, uint32_t offset);
__attribute__((import_module("ossys"), import_name("shared_store32"))) int32_t store32(int handle, uint32_t offset, int32_t value);
__attribute__((import_module("ossys"), import_name("shared_read"))) int shared_read(int handle, uint32_t offset, void *to, uint32_t length);

// OSSys's call for shared regions and its operations (ossys/shared.h, and KEYED, which that does not name).
enum { SHARED = 1103, WAIT = 5, WAKE = 6, KEYED = 7 };
// The region's words, and the commands (packages/personalities/src/stops.ts: REGION, COMMAND).
enum { SIZE = 16384, STATE = 0, COMMAND = 1, A = 2, B = 3, STOP = 4, FRAMES = 6, DEBUGGER = 8, CUT = 10, FIRST = 16, BYTES = 4096 };
enum { GO = 1, STEP, NEXT, FINISH, PEEK, MARK };

extern char **environ;
static int region;
static pid_t child;
static struct timespec began;

static int word(int i) { return load32(region, i * 4); }

static int command(int c, int a, int b) {
  store32(region, A * 4, a);
  store32(region, B * 4, b);
  store32(region, COMMAND * 4, c);
  syscall(SHARED, WAKE, region, COMMAND * 4, -1);
  while (word(COMMAND) != 0) syscall(SHARED, WAIT, region, COMMAND * 4, c, 20);
  return word(B);
}

static int ended(int wait) {
  int status;
  struct timespec now;
  if (waitpid(child, &status, wait ? 0 : WNOHANG) != child) return 0;
  clock_gettime(CLOCK_MONOTONIC, &now);
  printf("ended,%d,%ld\n", WEXITSTATUS(status), (long)((now.tv_sec - began.tv_sec) * 1000 + (now.tv_nsec - began.tv_nsec) / 1000000));
  return 1;
}

/* Waits for the program to stop and says where; 0 if it ended instead. */
static int stopped(void) {
  while (word(STATE) != 1) {
    if (ended(0)) return 0;
    syscall(SHARED, WAIT, region, STATE * 4, 0, 20);
  }
  printf("stop,%d,%d", word(STOP), word(CUT));
  for (int i = 0, n = word(FRAMES) * 3; i < n; i++) printf(",%d", word(FIRST + i));
  printf("\n");
  return 1;
}

int main(int argc, char **argv) {
  char key[32], line[128];
  int plain = argc > 2 && !strcmp(argv[1], "-plain");
  posix_spawn_file_actions_t to;
  if (argc < 2 + plain) return 2;
  if (!plain) {
    snprintf(key, sizeof key, "stops-%d", (int)getpid());
    region = (int)syscall(SHARED, KEYED, key, SIZE, 0);
    if (region < 0) { perror("the region"); return 1; }
    store32(region, DEBUGGER * 4, getpid());
    setenv("OSSYS_STOPS", key, 1);
  }
  posix_spawn_file_actions_init(&to);
  posix_spawn_file_actions_addopen(&to, 1, "stops.out", O_WRONLY | O_CREAT | O_TRUNC, 0644);
  clock_gettime(CLOCK_MONOTONIC, &began);
  if (posix_spawn(&child, argv[1 + plain], &to, NULL, argv + 1 + plain, environ)) { perror(argv[1 + plain]); return 1; }
  if (plain) return !ended(1);
  for (int there = stopped(); there;) {
    unsigned a = 0, b = 0;
    printf("(dbg) ");
    fflush(stdout);
    if (!fgets(line, sizeof line, stdin) || line[0] == 'q') return 0;
    sscanf(line + 1, "%u %u", &a, &b);
    if (line[0] == 'm') printf("marked %d\n", command(MARK, (int)a, (int)b));
    else if (line[0] == 'p') {
      unsigned char bytes[512];
      int n = command(PEEK, (int)a, b > sizeof bytes ? (int)sizeof bytes : (int)b);
      shared_read(region, BYTES, bytes, (uint32_t)n);
      for (int i = 0; i < n; i++) printf("%02x", bytes[i]);
      printf("\n");
    } else if (strchr("gsnf", line[0])) {
      clock_gettime(CLOCK_MONOTONIC, &began);
      command((int)(strchr("gsnf", line[0]) - "gsnf") + GO, 0, 0);
      there = stopped();
    }
  }
  return 0;
}
