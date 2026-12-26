/* Message queues and semaphores between processes (POSIX's mq_*, System V's beyond libc-test's ipc_msg and ipc_sem). */
#include "probe.h"
#include <mqueue.h>
#include <poll.h>
#include <sys/ipc.h>
#include <sys/msg.h>
#include <sys/sem.h>
#include <sys/time.h>

static long long ms(struct timespec a, struct timespec b) { return (b.tv_sec - a.tv_sec) * 1000LL + (b.tv_nsec - a.tv_nsec) / 1000000; }
static volatile int got; static volatile int gotValue;
static void h(int s, siginfo_t *si, void *c) { got = s; gotValue = si->si_value.sival_int; }
static void plain(int s) { got = s; }

int main(int argc, char **argv) {
  struct timespec a, b; int r;
  if (argc > 2 && !strcmp(argv[1], "mq-child")) { /* after exec: is the queue's descriptor closed? Then waits for the parent's word */
    char said[8]; int closed = fcntl(atoi(argv[2]), F_GETFD) < 0 && errno == EBADF; write(1, closed ? "closed" : "open..", 6); read(0, said, 1); return 0; }
  AREA("ipc");
  /* POSIX message queues */
  mq_unlink("/sweep-q");
  struct mq_attr at = {0, 4, 64, 0}; mqd_t q = mq_open("/sweep-q", O_CREAT | O_EXCL | O_RDWR, 0600, &at);
  PROBE("mq_open", q != (mqd_t)-1, "errno %d", errno);
  mqd_t q2 = mq_open("/sweep-q", O_CREAT | O_EXCL | O_RDWR, 0600, &at); PROBE("mq_open-EXCL-EEXIST", q2 == (mqd_t)-1 && errno == EEXIST, "errno %d", errno);
  r = mq_send(q, "low", 3, 1); mq_send(q, "high", 4, 9); mq_send(q, "mid", 3, 5);
  char buf[64]; unsigned prio = 0; ssize_t n = mq_receive(q, buf, sizeof buf, &prio); PROBE("mq-priority-order", r == 0 && n == 4 && prio == 9 && !memcmp(buf, "high", 4), "r %d n %zd prio %u", r, n, prio);
  struct mq_attr cur; r = mq_getattr(q, &cur); PROBE("mq_getattr", r == 0 && cur.mq_maxmsg == 4 && cur.mq_msgsize == 64 && cur.mq_curmsgs == 2, "r %d %ld %ld %ld", r, cur.mq_maxmsg, cur.mq_msgsize, cur.mq_curmsgs);
  n = mq_receive(q, buf, 10, &prio); PROBE("mq_receive-short-EMSGSIZE", n < 0 && errno == EMSGSIZE, "n %zd errno %d", n, errno);
  mq_receive(q, buf, sizeof buf, 0); mq_receive(q, buf, sizeof buf, 0);
  struct pollfd pf = {q, POLLIN, 0}; r = poll(&pf, 1, 0); PROBE("mq-poll-empty", r == 0, "r %d revents %x", r, pf.revents);
  clock_gettime(CLOCK_REALTIME, &a); struct timespec until = a; until.tv_nsec += 50000000; if (until.tv_nsec >= 1000000000) { until.tv_sec++; until.tv_nsec -= 1000000000; }
  n = mq_timedreceive(q, buf, sizeof buf, 0, &until); clock_gettime(CLOCK_REALTIME, &b);
  PROBE("mq_timedreceive-ETIMEDOUT", n < 0 && errno == ETIMEDOUT && ms(a, b) >= 45 && ms(a, b) < 400, "n %zd errno %d took %lld ms", n, errno, ms(a, b));
  struct mq_attr nb = {O_NONBLOCK, 0, 0, 0}; mq_setattr(q, &nb, 0); n = mq_receive(q, buf, sizeof buf, 0); PROBE("mq-nonblock-EAGAIN", n < 0 && errno == EAGAIN, "n %zd errno %d", n, errno);
  nb.mq_flags = 0; mq_setattr(q, &nb, 0);
  pid_t p = fork(); if (p == 0) { mqd_t c = mq_open("/sweep-q", O_WRONLY); usleep(30000); mq_send(c, "child", 5, 0); _exit(0); }
  clock_gettime(CLOCK_MONOTONIC, &a); r = poll(&pf, 1, 2000); n = mq_receive(q, buf, sizeof buf, 0); clock_gettime(CLOCK_MONOTONIC, &b); waitpid(p, 0, 0);
  PROBE("mq-poll-wakes-for-another-process", r == 1 && n == 5 && !memcmp(buf, "child", 5) && ms(a, b) < 1000, "r %d n %zd took %lld ms", r, n, ms(a, b));
  struct sigaction sa; memset(&sa, 0, sizeof sa); sa.sa_sigaction = h; sa.sa_flags = SA_SIGINFO; sigaction(SIGUSR1, &sa, 0);
  struct sigevent se; memset(&se, 0, sizeof se); se.sigev_notify = SIGEV_SIGNAL; se.sigev_signo = SIGUSR1; se.sigev_value.sival_int = 77; got = 0;
  r = mq_notify(q, &se); mq_send(q, "x", 1, 0); for (int i = 0; i < 100 && !got; i++) usleep(2000);
  PROBE("mq_notify-signal", r == 0 && got == SIGUSR1 && gotValue == 77, "r %d got %d value %d", r, got, gotValue);
  for (int i = 0; i < 3; i++) mq_send(q, "f", 1, 0);
  clock_gettime(CLOCK_REALTIME, &until); r = mq_timedsend(q, "g", 1, 0, &until); PROBE("mq_timedsend-full-ETIMEDOUT", r < 0 && errno == ETIMEDOUT, "r %d errno %d", r, errno);
  r = mq_send(q, buf, 65, 0); PROBE("mq_send-long-EMSGSIZE", r < 0 && errno == EMSGSIZE, "r %d errno %d", r, errno);
  r = mq_unlink("/sweep-q"); mqd_t q3 = mq_open("/sweep-q", O_RDONLY); PROBE("mq_unlink", r == 0 && q3 == (mqd_t)-1 && errno == ENOENT, "r %d errno %d", r, errno);
  r = mq_getattr(q, &cur); PROBE("mq-open-after-unlink", r == 0 && cur.mq_curmsgs == 4, "r %d curmsgs %ld", r, cur.mq_curmsgs);
  mq_close(q);
  /* System V: SEM_UNDO undone when a process ends; semtimedop; msgrcv cut short by a handler */
  int s = semget(IPC_PRIVATE, 1, IPC_CREAT | 0600);
  p = fork(); if (p == 0) { struct sembuf up = {0, 3, SEM_UNDO}; semop(s, &up, 1); _exit(0); } waitpid(p, 0, 0);
  PROBE("sem-undo-at-exit", semctl(s, 0, GETVAL) == 0 && semctl(s, 0, GETPID) == p, "val %d pid %d child %d", semctl(s, 0, GETVAL), semctl(s, 0, GETPID), p);
  struct sembuf down = {0, -1, 0}; struct timespec t50 = {0, 50000000}; clock_gettime(CLOCK_MONOTONIC, &a); r = semtimedop(s, &down, 1, &t50); clock_gettime(CLOCK_MONOTONIC, &b);
  PROBE("semtimedop-EAGAIN", r < 0 && errno == EAGAIN && ms(a, b) >= 45 && ms(a, b) < 400, "r %d errno %d took %lld ms", r, errno, ms(a, b));
  semctl(s, 0, IPC_RMID);
  int m = msgget(IPC_PRIVATE, IPC_CREAT | 0600); signal(SIGALRM, plain); got = 0; struct itimerval it = {{0, 0}, {0, 50000}}; setitimer(ITIMER_REAL, &it, 0);
  struct { long type; char text[16]; } msg; clock_gettime(CLOCK_MONOTONIC, &a); n = msgrcv(m, &msg, sizeof msg.text, 0, 0); clock_gettime(CLOCK_MONOTONIC, &b);
  PROBE("msgrcv-EINTR-by-timer", n < 0 && errno == EINTR && got == SIGALRM && ms(a, b) < 1000, "n %zd errno %d got %d took %lld ms", n, errno, got, ms(a, b));
  msgctl(m, IPC_RMID, 0); n = msgrcv(m, &msg, sizeof msg.text, 0, IPC_NOWAIT); PROBE("msgrcv-removed-EINVAL", n < 0 && errno == EINVAL, "n %zd errno %d", n, errno);
  /* A deadline past 2^31 ms (40 days) is waited for, cut short by a timer (a handler without SA_RESTART: mq_timedreceive
     is restarted with it, as on Linux), not refused or trapped */
  struct sigaction once; memset(&once, 0, sizeof once); once.sa_handler = plain; sigaction(SIGALRM, &once, 0);
  mq_unlink("/sweep-far"); mqd_t far = mq_open("/sweep-far", O_CREAT | O_RDWR, 0600, &at);
  clock_gettime(CLOCK_REALTIME, &until); until.tv_sec += 40 * 86400; got = 0; setitimer(ITIMER_REAL, &it, 0);
  n = mq_timedreceive(far, buf, sizeof buf, 0, &until); PROBE("mq_timedreceive-40-days-EINTR", n < 0 && errno == EINTR && got == SIGALRM, "n %zd errno %d got %d", n, errno, got);
  s = semget(IPC_PRIVATE, 1, IPC_CREAT | 0600); struct timespec t40 = {40 * 86400, 0}; got = 0; setitimer(ITIMER_REAL, &it, 0);
  r = semtimedop(s, &down, 1, &t40); PROBE("semtimedop-40-days-EINTR", r < 0 && errno == EINTR && got == SIGALRM, "r %d errno %d got %d", r, errno, got);
  /* SETVAL of a negative semaphore number; an undo past 32767 */
  r = semctl(s, -1, SETVAL, 1); PROBE("semctl-SETVAL-negative-EINVAL", r < 0 && errno == EINVAL && semctl(s, 0, GETVAL) == 0, "r %d errno %d val %d", r, errno, semctl(s, 0, GETVAL));
  struct sembuf big = {0, 20000, SEM_UNDO}, back = {0, -20000, 0}; semop(s, &big, 1); semop(s, &back, 1); r = semop(s, &big, 1);
  PROBE("semop-undo-past-32767-ERANGE", r < 0 && errno == ERANGE && semctl(s, 0, GETVAL) == 0, "r %d errno %d val %d", r, errno, semctl(s, 0, GETVAL));
  semctl(s, 0, IPC_RMID);
  /* msgget and semget with more mode bits than the object has, by its owner: granted, as Linux's ipcperms */
  key_t k = 0x5eef0 + getpid(); int m1 = msgget(k, IPC_CREAT | 0600), m2 = msgget(k, 0666);
  PROBE("msgget-owner-0666-on-0600", m1 >= 0 && m2 == m1, "m1 %d m2 %d errno %d", m1, m2, errno); msgctl(m1, IPC_RMID, 0);
  int s1 = semget(k, 1, IPC_CREAT | 0600), s2 = semget(k, 1, 0666); PROBE("semget-owner-0666-on-0600", s1 >= 0 && s2 == s1, "s1 %d s2 %d errno %d", s1, s2, errno); semctl(s1, 0, IPC_RMID);
  /* mq_notify given up at its owner's close and exit */
  p = fork(); if (p == 0) { mqd_t c = mq_open("/sweep-far", O_RDWR); struct sigevent e2 = {.sigev_notify = SIGEV_NONE}; mq_notify(c, &e2); mq_close(c); _exit(0); } waitpid(p, 0, 0);
  struct sigevent none = {.sigev_notify = SIGEV_NONE}; r = mq_notify(far, &none); PROBE("mq_notify-after-owners-close", r == 0, "r %d errno %d", r, errno); mq_notify(far, 0);
  p = fork(); if (p == 0) { mqd_t c = mq_open("/sweep-far", O_RDWR); struct sigevent e2 = {.sigev_notify = SIGEV_NONE}; _exit(mq_notify(c, &e2) ? 1 : 0); } waitpid(p, 0, 0);
  r = mq_notify(far, &none); PROBE("mq_notify-after-owners-exit", r == 0, "r %d errno %d", r, errno); mq_notify(far, 0);
  /* Linux's mq_open is always close-on-exec, and exec closes every queue's descriptor and gives up its mq_notify */
  r = fcntl(far, F_GETFD); PROBE("mq_open-cloexec", r == FD_CLOEXEC, "F_GETFD %d", r);
  { int up[2], down[2]; pipe(up); pipe(down);
    p = fork(); if (p == 0) { mqd_t c = mq_open("/sweep-far", O_RDWR); fcntl(c, F_SETFD, 0); struct sigevent e2 = {.sigev_notify = SIGEV_NONE}; mq_notify(c, &e2);
      char fd[16]; snprintf(fd, sizeof fd, "%d", (int)c); dup2(up[1], 1); dup2(down[0], 0); execl("/proc/self/exe", "x", "mq-child", fd, (char *)0); _exit(9); }
    char said[8] = {0}; r = read(up[0], said, 6); PROBE("mq-closed-by-exec", r == 6 && !strcmp(said, "closed"), "child said '%s'", said);
    r = mq_notify(far, &none); PROBE("mq_notify-dropped-at-exec", r == 0, "r %d errno %d (the exec'd program still holds the old registration)", r, errno); mq_notify(far, 0);
    write(down[1], "x", 1); waitpid(p, 0, 0); close(up[0]); close(up[1]); close(down[0]); close(down[1]); }
  mq_close(far); mq_unlink("/sweep-far");
  return 0;
}
