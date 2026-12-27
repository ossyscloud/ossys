// Runs of shared instructions (ADR 0137): what a process writes to shared memory between two system calls is kept in
// a run under the tree's lock, and the run must end when another waits, or programs that spin on shared memory would
// wait for ever. Each check spins with no system call between its stores and loads (so only the run's end lets the
// other side in), and prints "ok ..." as natively.
//   shmrun                 the checks between Linux processes and threads, and one segment at two addresses
//   shmrun native <prog>   the same with a program of OSSys's own (shmnative.c) as the other side
#define _GNU_SOURCE
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ipc.h>
#include <sys/mman.h>
#include <sys/shm.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define ROUNDS 200
#define BYTES  (1 << 20)

struct Shared {
  volatile int turn;  // whose turn: 0 the first side's, 1 the other's
  volatile int count;
  volatile int stop;
  char pad[52];
  volatile unsigned char data[BYTES];
};

static struct Shared *Segment(int *id) {
  void *p;
  if ((*id = shmget(IPC_PRIVATE, sizeof(struct Shared), IPC_CREAT | 0600)) == -1 || (p = shmat(*id, 0, 0)) == (void *)-1) {
    perror("shm");
    exit(1);
  }
  shmctl(*id, IPC_RMID, 0);  // (it lives while attached)
  return p;
}

// Waits, spinning with no system call (and with `pause` or not), until it is `side`'s turn.
static void Await(struct Shared *s, int side, int relax) {
  while (__atomic_load_n(&s->turn, __ATOMIC_ACQUIRE) != side) {
    if (relax) __builtin_ia32_pause();
  }
}

// One side of a ping-pong: on each of its turns it checks the bytes the other wrote last (all of them, so a run's
// writes must be seen together), writes its own, counts, and hands over.
static int Play(struct Shared *s, int side, int relax, int rounds, size_t bytes) {
  int bad = 0;
  for (int i = 0; i < rounds; ++i) {
    Await(s, side, relax);
    unsigned char want = (unsigned char)(i * 2 + side - 1), mine = (unsigned char)(i * 2 + side);
    if (i || side) {
      for (size_t j = 0; j < bytes; j += 509) bad += s->data[j] != want;
    }
    memset((void *)s->data, mine, bytes);
    s->count++;
    __atomic_store_n(&s->turn, !side, __ATOMIC_RELEASE);
  }
  return bad;
}

static void Processes(int relax, int rounds, size_t bytes) {
  int id, bad, status;
  struct Shared *s = Segment(&id);
  pid_t pid = fork();
  if (!pid) _exit(Play(s, 1, relax, rounds, bytes) ? 1 : 0);
  bad = Play(s, 0, relax, rounds, bytes);
  Await(s, 0, relax);
  waitpid(pid, &status, 0);
  printf("%s two processes spinning%s, %d rounds of %zu bytes each way: count %d, child %d\n",
         !bad && s->count == 2 * rounds && status == 0 ? "ok" : "FAIL", relax ? " with pause" : "", rounds, bytes, s->count, status);
}

static struct Shared *g_s;
static void *Other(void *arg) {
  return (void *)(long)Play(g_s, 1, 0, ROUNDS, 4096);
}

static void Threads(void) {
  int id;
  void *r;
  pthread_t th;
  g_s = Segment(&id);
  pthread_create(&th, 0, Other, 0);
  int bad = Play(g_s, 0, 0, ROUNDS, 4096);
  Await(g_s, 0, 0);
  pthread_join(th, &r);
  printf("%s two threads spinning, %d rounds: count %d\n", !bad && !r && g_s->count == 2 * ROUNDS ? "ok" : "FAIL", ROUNDS, g_s->count);
}

// A child writes and exits at once (its exit ends its run), a child killed in the middle of a run that holds the
// lock (it spins storing, with no system call) leaves the lock to the next.
static void Endings(void) {
  int id, status;
  struct Shared *s = Segment(&id);
  pid_t pid = fork();
  if (!pid) {
    memset((void *)s->data, 7, 8192);
    s->count = 5;
    _exit(0);
  }
  waitpid(pid, &status, 0);
  printf("%s a child's writes stand at its exit: %d %d %d\n", s->count == 5 && s->data[0] == 7 && s->data[8191] == 7 ? "ok" : "FAIL",
         s->count, s->data[0], s->data[8191]);
  s->turn = 0;
  if (!(pid = fork())) {
    s->turn = 1;  // (seen by the parent only when this run ends: below, at the first signal)
    for (unsigned i = 0;; ++i) s->data[i & 4095] = (unsigned char)i;
  }
  Await(s, 1, 0);
  kill(pid, SIGKILL);
  waitpid(pid, &status, 0);
  s->count = 6;
  printf("%s a child killed in a run: %s, the memory still reached: %d\n", WIFSIGNALED(status) && s->count == 6 ? "ok" : "FAIL",
         WIFSIGNALED(status) ? strsignal(WTERMSIG(status)) : "not killed", s->count);
}

// Stopped by a terminal's SIGTSTP in the middle of a run (ADR 0137, step 2): the run ends before the process stops,
// so the memory is reached while it is stopped (a stuck lock would hang here: the alarm says so). (Before any thread
// is made: a child forked by a process that has had a thread was not stopped by SIGTSTP at all, with or without shared
// memory, until the patch stop-signals of 27 Dec 2026: the host's mask never opened again what the guest had blocked.)
static void Stopping(void) {
  int id, status;
  pid_t pid;
  struct Shared *s = Segment(&id);
  // Stopped by a terminal's SIGTSTP in the middle of a run (ADR 0137, step 2): the run ends before the process stops,
  // so the memory is reached while it is stopped (a stuck lock would hang here: the alarm says so).
  s->turn = 0;
  if (!(pid = fork())) {
    setpgid(0, 0);  // (a group of its own, not orphaned: an orphaned group's members ignore SIGTSTP)
    s->turn = 1;
    for (unsigned i = 0;; ++i) s->data[i & 4095] = (unsigned char)i;
  }
  Await(s, 1, 0);
  kill(pid, SIGTSTP);
  waitpid(pid, &status, WUNTRACED);
  alarm(20);
  s->count = 7;
  alarm(0);
  kill(pid, SIGCONT);
  kill(pid, SIGKILL);
  int stopped = WIFSTOPPED(status) ? WSTOPSIG(status) : 0;
  waitpid(pid, &status, 0);
  printf("%s a child stopped by SIGTSTP in a run: %s, the memory still reached: %d\n", stopped == SIGTSTP && s->count == 7 ? "ok" : "FAIL",
         stopped ? strsignal(stopped) : "not stopped", s->count);
}

// One segment attached twice, at two addresses: what is written through one is read through the other at once, with
// no system call between (a run shares one copy of a page among its addresses).
static void Aliases(void) {
  int id = shmget(IPC_PRIVATE, 8192, IPC_CREAT | 0600);
  volatile int *a = shmat(id, 0, 0), *b = shmat(id, 0, 0);
  shmctl(id, IPC_RMID, 0);
  a[0] = 1234;
  b[2047] = 5678;
  int x = b[0], y = a[2047];
  a[1] += 1, b[1] += 1;
  int z = a[1];
  shmdt((void *)b);
  printf("%s one segment at two addresses: %d %d %d, then %d %d\n", a != b && x == 1234 && y == 5678 && z == 2 && a[0] == 1234 && a[1] == 2 ? "ok" : "FAIL",
         x, y, z, a[0], a[1]);
}

// The other side is a program of OSSys's own, which reads and writes the segment through the region's handle under
// the tree's lock: it is given the segment's id.
static void Native(const char *prog) {
  int id, bad, status;
  char arg[16];
  struct Shared *s = Segment(&id);
  snprintf(arg, sizeof(arg), "%d", id);
  pid_t pid = fork();
  if (!pid) {
    execl(prog, prog, arg, (char *)0);
    perror(prog);
    _exit(127);
  }
  bad = Play(s, 0, 0, 50, 65536);
  Await(s, 0, 0);
  waitpid(pid, &status, 0);
  printf("%s with a program of OSSys's own, %d rounds of %d bytes each way: count %d, status %d\n",
         !bad && s->count == 100 && status == 0 ? "ok" : "FAIL", 50, 65536, s->count, status);
}

int main(int argc, char **argv) {
  setvbuf(stdout, 0, _IOLBF, 0);
  if (argc == 3 && !strcmp(argv[1], "native")) {
    Native(argv[2]);
    return 0;
  }
  Processes(0, ROUNDS, 4096);
  Processes(1, ROUNDS, 4096);
  Processes(0, 20, BYTES);
  Stopping();
  Threads();
  Aliases();
  Endings();
  return 0;
}
