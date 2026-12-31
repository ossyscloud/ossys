// The other side of `shmrun native` (shmrun.c): a program of OSSys's own (built with ossys-cc), which reaches a Linux
// program's System V segment as a region, by its id (OSSys's call 1103, SHMAT), and reads and writes it only under the
// tree's lock (the region keyed ".blink-lock"), as the X server's MIT-SHM will: so it must be let in while the Linux
// side spins in a run. The lock's protocol (toolchains/ports/blink/src/shm.c): the word is the holder's pid, bit 30
// set while someone sleeps on it, bit 31 while a Blink thread keeps it for a run; such a holder is sent SIGSTKFLT after
// a millisecond's wait, which ends its run.
#include <ossys/shared.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

__attribute__((import_module("ossys"), import_name("shared_lock"))) int __ossys_shared_lock(int, uint32_t, int, int);
__attribute__((import_module("ossys"), import_name("shared_unlock"))) int __ossys_shared_unlock(int, uint32_t);

enum { kKeyed = 7, kShmat = 11 };
#define ROUNDS 50
#define BYTES  65536
#define DATA   64

static int g_lock;

static void Lock(void) {
  int me = getpid(), r, w;
  for (int tries = 0;; ++tries) {
    if (!(r = __ossys_shared_lock(g_lock, 0, me, 1))) return;
    w = ossys_shared_load32(g_lock, 0);
    if ((w & 0x3fffffff) == r && (w & (int)0x80000000u) && !(tries & 15)) kill(r, SIGSTKFLT);
  }
}

int main(int argc, char **argv) {
  static unsigned char buf[BYTES];
  int seg, bad = 0;
  if (argc != 2 || (seg = (int)syscall(OSSYS_SYS_SHARED, kShmat, atoi(argv[1]), 1)) < 0 ||
      (g_lock = (int)syscall(OSSYS_SYS_SHARED, kKeyed, ".blink-lock", 64, 1)) < 0) {
    perror("shmnative");
    return 2;
  }
  for (int i = 0; i < ROUNDS;) {
    int turn;
    Lock();
    if ((turn = ossys_shared_load32(seg, 0) == 1)) {
      unsigned char want = (unsigned char)(i * 2), mine = (unsigned char)(i * 2 + 1);
      ossys_shared_read(seg, DATA, buf, BYTES);
      for (int j = 0; j < BYTES; j += 509) bad += buf[j] != want;
      memset(buf, mine, BYTES);
      ossys_shared_write(seg, DATA, buf, BYTES);
      ossys_shared_store32(seg, 4, ossys_shared_load32(seg, 4) + 1);
      ossys_shared_store32(seg, 0, 0);
      ++i;
    }
    __ossys_shared_unlock(g_lock, 0);
    if (!turn) usleep(200);  // (not its turn: the Linux side's, which needs the lock)
  }
  return bad ? 1 : 0;
}
