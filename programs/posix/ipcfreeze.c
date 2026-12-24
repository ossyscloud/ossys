// build: -lossys_sem
/* ipcfreeze: the Sync module's objects kept in a suspended session. It makes an eventfd holding 3, a periodic
   monotonic timerfd, a realtime timerfd set to an absolute time with TFD_TIMER_CANCEL_ON_SET, a System V queue with
   two messages, a System V set with SEM_UNDO on its first semaphore, a POSIX queue with two messages of different
   priorities and a notification by SIGUSR1, a named semaphore taken once, and a signalfd for SIGUSR2; a child adds 2
   to the set's second semaphore with SEM_UNDO and runs `argv[1]` (a program that cannot be frozen, left out of the
   freeze, whose undo shows after the thaw). Then it waits in msgrcv for a message of type 3, which `ipcfreeze send`
   sends, and prints what it reads of each. Beside them, an hour's timer on the boot-time clock and one on the monotonic
   clock, each by a timerfd and by timer_create: after a thaw the boot-time clock is ahead of the monotonic clock by the
   time away, and its timers nearer their end by as much. (It names fork, so it is built with Asyncify, which a freeze
   needs.) */
#include <errno.h>
#include <fcntl.h>
#include <mqueue.h>
#include <semaphore.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/msg.h>
#include <sys/sem.h>
#include <sys/signalfd.h>
#include <sys/timerfd.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define KEY 0x1fee2e
struct msg { long type; char text[16]; };

static volatile sig_atomic_t notified;
static void on_usr1(int sig) { (void)sig; notified = 1; }

static int fail(const char *what) { printf("%s: %s\n", what, strerror(errno)); return 1; }
static long long ms_of(clockid_t c) { struct timespec t; clock_gettime(c, &t); return t.tv_sec * 1000LL + t.tv_nsec / 1000000; }
static long long left_ms(const struct itimerspec *s) { return s->it_value.tv_sec * 1000LL + s->it_value.tv_nsec / 1000000; }

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  if (argc > 1 && !strcmp(argv[1], "send")) {
    struct msg m = { 3, "go" };
    int q = msgget(KEY, 0);
    return q < 0 || msgsnd(q, &m, 3, 0) ? fail("send") : 0;
  }
  if (argc < 2) { printf("usage: ipcfreeze <plain program> | ipcfreeze send\n"); return 2; }
  signal(SIGUSR1, on_usr1);

  int efd = eventfd(3, 0);
  int mono = timerfd_create(CLOCK_MONOTONIC, 0);
  struct itimerspec every = { { 0, 100000000 }, { 0, 100000000 } };
  if (efd < 0 || mono < 0 || timerfd_settime(mono, 0, &every, NULL)) return fail("eventfd, timerfd");
  int real = timerfd_create(CLOCK_REALTIME, 0);
  struct timespec now;
  clock_gettime(CLOCK_REALTIME, &now);
  struct itimerspec at = { { 0, 0 }, { now.tv_sec + 3600, 0 } };
  if (real < 0 || timerfd_settime(real, TFD_TIMER_ABSTIME | TFD_TIMER_CANCEL_ON_SET, &at, NULL)) return fail("realtime timerfd");
  int bootfd = timerfd_create(CLOCK_BOOTTIME, 0), monofd = timerfd_create(CLOCK_MONOTONIC, 0);
  struct itimerspec hour = { { 0, 0 }, { 3600, 0 } };
  timer_t bt, mt;
  struct sigevent none = { .sigev_notify = SIGEV_NONE };
  if (bootfd < 0 || monofd < 0 || timerfd_settime(bootfd, 0, &hour, NULL) || timerfd_settime(monofd, 0, &hour, NULL) || timer_create(CLOCK_BOOTTIME, &none, &bt)
      || timer_create(CLOCK_MONOTONIC, &none, &mt) || timer_settime(bt, 0, &hour, NULL) || timer_settime(mt, 0, &hour, NULL)) return fail("boot-time timers");
  long long ahead = ms_of(CLOCK_BOOTTIME) - ms_of(CLOCK_MONOTONIC);

  int q = msgget(KEY, IPC_CREAT | 0640);
  struct msg one = { 1, "one" }, two = { 2, "two" };
  if (q < 0 || msgsnd(q, &one, 4, 0) || msgsnd(q, &two, 4, 0)) return fail("msgsnd");
  int s = semget(KEY, 2, IPC_CREAT | 0600);
  struct sembuf up = { 0, 1, SEM_UNDO };
  if (s < 0 || semop(s, &up, 1)) return fail("semop");

  int p[2];
  if (pipe(p)) return fail("pipe");
  pid_t child = fork();
  if (child == 0) {
    struct sembuf two_up = { 1, 2, SEM_UNDO };
    if (semop(s, &two_up, 1)) _exit(1);
    dup2(p[0], 0);
    close(p[1]);
    execl(argv[1], argv[1], (char *)0);
    _exit(127);
  }
  close(p[0]);
  for (int i = 0; i < 500 && semctl(s, 1, GETVAL) != 2; i++) usleep(10000);

  struct mq_attr attr = { .mq_maxmsg = 4, .mq_msgsize = 32 };
  mqd_t mq = mq_open("/ipcfreeze", O_CREAT | O_RDWR, 0600, &attr);
  if (mq == (mqd_t)-1 || mq_send(mq, "low", 4, 1) || mq_send(mq, "high", 5, 5)) return fail("mq_send");
  struct sigevent ev = { .sigev_notify = SIGEV_SIGNAL, .sigev_signo = SIGUSR1 };
  if (mq_notify(mq, &ev)) return fail("mq_notify");
  sem_t *named = sem_open("/ipcfreeze", O_CREAT, 0600, 2);
  if (named == SEM_FAILED || sem_wait(named)) return fail("sem_open");
  sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGUSR2);
  sigprocmask(SIG_BLOCK, &set, NULL);
  int sfd = signalfd(-1, &set, 0);
  if (sfd < 0) return fail("signalfd");

  printf("ready %d child %d ids %d %d sem %d %d\n", (int)getpid(), (int)child, q, s, semctl(s, 0, GETVAL), semctl(s, 1, GETVAL));
  struct msg m;
  if (msgrcv(q, &m, sizeof m.text, 3, 0) < 0) return fail("msgrcv");
  printf("woken %s\n", m.text);

  uint64_t n = 0;
  if (read(efd, &n, 8) != 8) return fail("eventfd read");
  printf("eventfd %llu\n", (unsigned long long)n);
  if (read(mono, &n, 8) != 8) return fail("monotonic read");
  struct itimerspec got;
  timerfd_gettime(mono, &got);
  printf("monotonic %s interval %ld ms\n", n >= 1 ? "expired" : "not expired", got.it_interval.tv_nsec / 1000000);
  ssize_t r = read(real, &n, 8);
  int e1 = errno;
  fcntl(real, F_SETFL, O_NONBLOCK);
  ssize_t r2 = read(real, &n, 8);
  printf("realtime %s then %s\n", r < 0 && e1 == ECANCELED ? "ECANCELED" : "not cancelled", r2 < 0 && errno == EAGAIN ? "EAGAIN" : "something");
  struct itimerspec b1, m1, b2, m2;
  timerfd_gettime(bootfd, &b1);
  timerfd_gettime(monofd, &m1);
  timer_gettime(bt, &b2);
  timer_gettime(mt, &m2);
  printf("boottime ahead %lld ms (%lld before), timerfd %lld ms nearer, timer_create %lld ms nearer\n", ms_of(CLOCK_BOOTTIME) - ms_of(CLOCK_MONOTONIC), ahead,
         left_ms(&m1) - left_ms(&b1), left_ms(&m2) - left_ms(&b2));

  struct msg a, b;
  struct msqid_ds ds;
  if (msgrcv(q, &a, sizeof a.text, 0, IPC_NOWAIT) < 0 || msgrcv(q, &b, sizeof b.text, 0, IPC_NOWAIT) < 0 || msgctl(q, IPC_STAT, &ds)) return fail("msgrcv after");
  printf("msg %s %s qnum %lu mode %o ids %d %d\n", a.text, b.text, (unsigned long)ds.msg_qnum, ds.msg_perm.mode & 0777, q, s);
  printf("sem %d %d\n", semctl(s, 0, GETVAL), semctl(s, 1, GETVAL));

  char buf[32];
  unsigned prio1 = 0, prio2 = 0;
  ssize_t l1 = mq_receive(mq, buf, sizeof buf, &prio1);
  char first[32];
  memcpy(first, buf, sizeof first);
  ssize_t l2 = mq_receive(mq, buf, sizeof buf, &prio2);
  mq_getattr(mq, &attr);
  printf("mq %s:%u %s:%u curmsgs %ld maxmsg %ld\n", l1 > 0 ? first : "?", prio1, l2 > 0 ? buf : "?", prio2, attr.mq_curmsgs, attr.mq_maxmsg);
  mq_send(mq, "again", 6, 0);
  for (int i = 0; i < 300 && !notified; i++) usleep(10000);
  printf("%s\n", notified ? "notified" : "not notified");

  int v = -1;
  sem_getvalue(named, &v);
  printf("named %d\n", v);

  kill(getpid(), SIGUSR2);
  struct signalfd_siginfo si;
  if (read(sfd, &si, sizeof si) != sizeof si) return fail("signalfd read");
  printf("signalfd %u\n", si.ssi_signo);

  msgctl(q, IPC_RMID, NULL);
  semctl(s, 0, IPC_RMID);
  mq_unlink("/ipcfreeze");
  sem_unlink("/ipcfreeze");
  waitpid(child, NULL, WNOHANG);
  printf("done\n");
  return 0;
}
