// Memory shared between Linux processes under Blink (ADR 0109): each line "ok ..." as natively.
//   shm                 every check below
//   shm attach <id>     prints the first word of System V segment <id> (another process, not a child)
//   shm open <name>     prints the first word of the POSIX object <name>
//   shm hold            makes a segment and an object, prints their id and name, and sleeps (for others to try)
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/futex.h>
#include <pthread.h>
#include <semaphore.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ipc.h>
#include <sys/mman.h>
#include <sys/shm.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#define COUNT 1000000

static void Counter(void) {
  struct shared {
    pthread_mutex_t lock;
    long count;
  } *s = mmap(0, sizeof(*s), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  pthread_mutexattr_t a;
  pthread_mutexattr_init(&a);
  pthread_mutexattr_setpshared(&a, PTHREAD_PROCESS_SHARED);
  pthread_mutex_init(&s->lock, &a);
  pid_t pid = fork();
  for (int i = 0; i < COUNT / 2; ++i) {
    pthread_mutex_lock(&s->lock);
    s->count++;
    pthread_mutex_unlock(&s->lock);
  }
  if (!pid) _exit(0);
  waitpid(pid, 0, 0);
  printf("%s two processes, %d increments under a process-shared mutex: %ld\n", s->count == COUNT ? "ok" : "FAIL", COUNT, s->count);
}

static void Atomics(void) {
  // lock xadd and lock cmpxchg from two processes at once, no mutex
  struct { long add, cas; } *s = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  pid_t pid = fork();
  for (int i = 0; i < 20000; ++i) {
    __atomic_fetch_add(&s->add, 1, __ATOMIC_SEQ_CST);
    long old = __atomic_load_n(&s->cas, __ATOMIC_RELAXED);
    while (!__atomic_compare_exchange_n(&s->cas, &old, old + 1, 0, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED)) {
    }
  }
  if (!pid) _exit(0);
  waitpid(pid, 0, 0);
  printf("%s lock xadd and lock cmpxchg from two processes: %ld %ld\n", s->add == 40000 && s->cas == 40000 ? "ok" : "FAIL", s->add, s->cas);
}

static void PingPong(void) {
  sem_t *s = mmap(0, 2 * sizeof(sem_t), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  sem_init(&s[0], 1, 0);
  sem_init(&s[1], 1, 0);
  int n = 0;
  pid_t pid = fork();
  for (int i = 0; i < 1000; ++i) {
    if (pid) {
      sem_post(&s[0]);
      sem_wait(&s[1]);
      ++n;
    } else {
      sem_wait(&s[0]);
      sem_post(&s[1]);
    }
  }
  if (!pid) _exit(0);
  waitpid(pid, 0, 0);
  printf("%s sem_t ping-pong between two processes: %d rounds\n", n == 1000 ? "ok" : "FAIL", n);
}

static void SysV(void) {
  int id = shmget(IPC_PRIVATE, 10000, IPC_CREAT | 0600);
  int *p = shmat(id, 0, 0);
  pid_t pid = fork();
  if (!pid) {
    p[0] = 42;
    p[2499] = 7;
    shmdt(p);
    _exit(0);
  }
  waitpid(pid, 0, 0);
  struct shmid_ds ds;
  shmctl(id, IPC_STAT, &ds);
  printf("%s System V segment between parent and child: %d %d, size %zu, %lu attached\n",
         p[0] == 42 && p[2499] == 7 && ds.shm_segsz == 10000 && ds.shm_nattch == 1 ? "ok" : "FAIL", p[0], p[2499],
         (size_t)ds.shm_segsz, (unsigned long)ds.shm_nattch);
  shmdt(p);
  shmctl(id, IPC_RMID, 0);
  void *again = shmat(id, 0, 0);
  int err = errno;
  printf("%s removed: %s\n", again == (void *)-1 && err == EINVAL ? "ok" : "FAIL", again == (void *)-1 ? strerror(err) : "attached");
}

static void PosixShm(void) {
  shm_unlink("/ossys-test");
  int fd = shm_open("/ossys-test", O_CREAT | O_EXCL | O_RDWR, 0600);
  if (ftruncate(fd, 8192)) perror("ftruncate");
  int *a = mmap(0, 8192, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  int fd2 = shm_open("/ossys-test", O_RDWR, 0);
  int *b = mmap(0, 8192, PROT_READ | PROT_WRITE, MAP_SHARED, fd2, 0);
  a[0] = 1234;
  b[2047] = 5678;
  struct stat st;
  fstat(fd2, &st);
  printf("%s shm_open, ftruncate and two mappers: %d %d, size %ld\n", b[0] == 1234 && a[2047] == 5678 && st.st_size == 8192 ? "ok" : "FAIL",
         b[0], a[2047], (long)st.st_size);
  munmap(a, 8192);
  munmap(b, 8192);
  close(fd);
  close(fd2);
  // kept by its name, with no mapping and no descriptor, until shm_unlink
  fd = shm_open("/ossys-test", O_RDWR, 0);
  a = mmap(0, 8192, PROT_READ, MAP_SHARED, fd, 0);
  printf("%s kept by its name: %d\n", a[0] == 1234 ? "ok" : "FAIL", a[0]);
  munmap(a, 8192);
  close(fd);
  shm_unlink("/ossys-test");
  printf("%s unlinked: %s\n", shm_open("/ossys-test", O_RDWR, 0) == -1 && errno == ENOENT ? "ok" : "FAIL", strerror(errno));
}

static void Futex(void) {
  atomic_int *w = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  pid_t pid = fork();
  if (!pid) {
    while (atomic_load(w) == 0) syscall(SYS_futex, w, FUTEX_WAIT, 0, 0, 0, 0);
    _exit(atomic_load(w));
  }
  usleep(100000);
  atomic_store(w, 9);
  long woken = 0;
  for (int i = 0; i < 50 && !woken; ++i) {
    woken = syscall(SYS_futex, w, FUTEX_WAKE, 1, 0, 0, 0);
    if (!woken) usleep(10000);
  }
  int st;
  waitpid(pid, &st, 0);
  printf("%s futex wake across processes: woke %ld, child saw %d\n", woken == 1 && WEXITSTATUS(st) == 9 ? "ok" : "FAIL", woken, WEXITSTATUS(st));
}

static void FileWriteBack(void) {
  const char *path = "/tmp/ossys-shm-file";
  int fd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0600);
  if (write(fd, "aaaaaaaaaaaaaaaa", 16) != 16) perror("write");
  char *p = mmap(0, 16, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  pid_t pid = fork();
  if (!pid) {
    memcpy(p + 4, "XYZ", 3);
    _exit(0);
  }
  waitpid(pid, 0, 0);
  msync(p, 16, MS_SYNC);
  char buf[17] = {0};
  pread(fd, buf, 16, 0);
  printf("%s MAP_SHARED file written by a child, seen by read after msync: %s\n", !strcmp(buf, "aaaaXYZaaaaaaaaa") ? "ok" : "FAIL", buf);
  p[0] = 'Q';
  munmap(p, 16);
  pread(fd, buf, 16, 0);
  printf("%s and after munmap: %s\n", buf[0] == 'Q' ? "ok" : "FAIL", buf);
  close(fd);
  unlink(path);
}

int main(int argc, char **argv) {
  setvbuf(stdout, 0, _IONBF, 0);
  if (argc == 3 && !strcmp(argv[1], "attach")) {
    int *p = shmat(atoi(argv[2]), 0, 0);
    if (p == (void *)-1) printf("shmat: %s\n", strerror(errno)); else printf("word: %d\n", p[0]);
    return 0;
  }
  if (argc == 3 && !strcmp(argv[1], "open")) {
    int fd = shm_open(argv[2], O_RDWR, 0);
    if (fd == -1) { printf("shm_open: %s\n", strerror(errno)); return 0; }
    int *p = mmap(0, 4096, PROT_READ, MAP_SHARED, fd, 0);
    printf("word: %d\n", p == MAP_FAILED ? -1 : p[0]);
    return 0;
  }
  if (argc == 2 && !strcmp(argv[1], "hold")) {
    int id = shmget(0x05ee, 4096, IPC_CREAT | 0600);
    int *p = shmat(id, 0, 0);
    p[0] = 4242;
    int fd = shm_open("/ossys-held", O_CREAT | O_RDWR, 0600);
    if (ftruncate(fd, 4096)) perror("ftruncate");
    int *q = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    q[0] = 4343;
    printf("held %d\n", id);
    sleep(30);
    return 0;
  }
  if (argc == 2 && !strcmp(argv[1], "counter")) {
    Counter();
    return 0;
  }
  if (argc == 2 && !strcmp(argv[1], "ipcs")) {
    struct shm_info info;
    int most = shmctl(0, SHM_INFO, (struct shmid_ds *)&info);
    printf("segments: %d\n", info.used_ids);
    for (int i = 0; i <= most; ++i) {
      struct shmid_ds ds;
      int id = shmctl(i, SHM_STAT, &ds);
      if (id >= 0) printf("key 0x%08x size %zu\n", ds.shm_perm.__key, (size_t)ds.shm_segsz);
    }
    return 0;
  }
  Counter();
  Atomics();
  PingPong();
  SysV();
  PosixShm();
  Futex();
  FileWriteBack();
  return 0;
}
