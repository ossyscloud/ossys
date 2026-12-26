/* mq_notify with SIGEV_THREAD (a program with threads): the function runs once in a new thread with the value and
   attributes, the registration is then gone, EBUSY for a second, NULL takes it away, a thread blocked in mq_receive
   takes the message and no notification is made; SIGEV_SIGNAL still works beside it. */
#include "probe.h"
#include <pthread.h>
#include <mqueue.h>

static volatile int calls, lastVal; static volatile pid_t callTid; static volatile size_t callStack;
static void notify(union sigval v) {
  pthread_attr_t a; size_t sz = 0;
  if (pthread_getattr_np(pthread_self(), &a) == 0) { pthread_attr_getstacksize(&a, &sz); pthread_attr_destroy(&a); }
  callStack = sz; lastVal = v.sival_int; callTid = gettid(); __atomic_add_fetch(&calls, 1, __ATOMIC_SEQ_CST);
}
static void waitFor(int n) { for (int i = 0; i < 200 && calls < n; i++) usleep(5000); }
static mqd_t rq; static volatile ssize_t rcvd;
static void *receiver(void *arg) { char b[64]; rcvd = mq_receive(rq, b, sizeof b, 0); return 0; }
static volatile int sigGot, sigVal;
static void h(int s, siginfo_t *si, void *c) { sigGot = s; sigVal = si->si_value.sival_int; }

int main(void) {
  int r; char buf[64];
  AREA("mqnotify");
  mq_unlink("/sweep-nq"); struct mq_attr at = {0, 4, 64, 0};
  mqd_t q = mq_open("/sweep-nq", O_CREAT | O_RDWR, 0600, &at);
  PROBE("mq_open", q != (mqd_t)-1, "errno %d", errno);
  pthread_attr_t pa; pthread_attr_init(&pa); pthread_attr_setstacksize(&pa, 256 * 1024);
  struct sigevent se = {0}; se.sigev_notify = SIGEV_THREAD; se.sigev_notify_function = notify; se.sigev_value.sival_int = 41; se.sigev_notify_attributes = &pa;
  r = mq_notify(q, &se); PROBE("SIGEV_THREAD-registers", r == 0, "r %d errno %d", r, errno);
  r = mq_notify(q, &se); PROBE("SIGEV_THREAD-second-EBUSY", r < 0 && errno == EBUSY, "r %d errno %d", r, errno);
  struct sigevent sn = {0}; sn.sigev_notify = SIGEV_NONE; r = mq_notify(q, &sn); PROBE("SIGEV_NONE-over-it-EBUSY", r < 0 && errno == EBUSY, "r %d errno %d", r, errno);
  mq_send(q, "a", 1, 0); waitFor(1);
  PROBE("SIGEV_THREAD-runs-with-value-in-a-thread", calls == 1 && lastVal == 41 && callTid != 0 && callTid != gettid(), "calls %d value %d tid %d (main %d)", calls, lastVal, callTid, gettid());
  PROBE("SIGEV_THREAD-attributes-used", callStack >= 256 * 1024, "stack %zu", callStack);
  mq_send(q, "b", 1, 0); usleep(100000);
  PROBE("SIGEV_THREAD-once", calls == 1, "calls %d", calls);
  mq_receive(q, buf, sizeof buf, 0); mq_receive(q, buf, sizeof buf, 0);
  /* registered again (the registration was removed when it fired), then taken away with NULL */
  r = mq_notify(q, &se); PROBE("SIGEV_THREAD-registers-again", r == 0, "r %d errno %d", r, errno);
  r = mq_notify(q, 0); PROBE("mq_notify-NULL", r == 0, "r %d errno %d", r, errno);
  mq_send(q, "c", 1, 0); usleep(100000);
  PROBE("SIGEV_THREAD-unregistered-is-not-called", calls == 1, "calls %d", calls);
  mq_receive(q, buf, sizeof buf, 0);
  r = mq_notify(q, &sn); PROBE("SIGEV_NONE-after-NULL", r == 0, "r %d errno %d", r, errno); mq_notify(q, 0);
  /* a thread blocked in mq_receive takes the message, and nothing is made of the registration */
  mq_unlink("/sweep-nq2"); rq = mq_open("/sweep-nq2", O_CREAT | O_RDWR, 0600, &at);
  se.sigev_value.sival_int = 42; r = mq_notify(rq, &se);
  pthread_t t; pthread_create(&t, 0, receiver, 0); usleep(100000);
  mq_send(rq, "d", 1, 0); pthread_join(t, 0); usleep(100000);
  PROBE("blocked-receiver-wins", r == 0 && rcvd == 1 && calls == 1, "r %d rcvd %zd calls %d", r, rcvd, calls);
  mq_send(rq, "e", 1, 0); waitFor(2);
  PROBE("registration-kept-after-receiver", calls == 2 && lastVal == 42, "calls %d value %d", calls, lastVal);
  /* SIGEV_SIGNAL beside it */
  struct sigaction sa = {0}; sa.sa_sigaction = h; sa.sa_flags = SA_SIGINFO; sigaction(SIGUSR1, &sa, 0);
  mq_receive(rq, buf, sizeof buf, 0); /* "e" */
  struct sigevent sg = {0}; sg.sigev_notify = SIGEV_SIGNAL; sg.sigev_signo = SIGUSR1; sg.sigev_value.sival_int = 77;
  r = mq_notify(rq, &sg); mq_send(rq, "f", 1, 0); for (int i = 0; i < 100 && !sigGot; i++) usleep(2000);
  PROBE("SIGEV_SIGNAL-still-works", r == 0 && sigGot == SIGUSR1 && sigVal == 77 && calls == 2, "r %d got %d value %d calls %d", r, sigGot, sigVal, calls);
  /* a registration made by a function's own thread, as programs do to be told again */
  mq_receive(rq, buf, sizeof buf, 0);
  se.sigev_value.sival_int = 43; r = mq_notify(rq, &se); mq_send(rq, "g", 1, 0); waitFor(3);
  PROBE("SIGEV_THREAD-after-SIGEV_SIGNAL", r == 0 && calls == 3 && lastVal == 43, "r %d calls %d value %d", r, calls, lastVal);
  /* a child process of its own: its registration is its own, and runs */
  pid_t p = fork();
  if (p == 0) { int c0 = calls; 
    se.sigev_value.sival_int = 44; int rr = mq_notify(q, &se); mq_send(q, "h", 1, 0); waitFor(c0 + 1); _exit(rr == 0 && calls == c0 + 1 && lastVal == 44 ? 0 : 1); }
  int st = 0; waitpid(p, &st, 0); PROBE("SIGEV_THREAD-in-a-forked-child", WIFEXITED(st) && WEXITSTATUS(st) == 0, "status %d", st);
  mq_close(q); mq_close(rq); mq_unlink("/sweep-nq"); mq_unlink("/sweep-nq2");
  return 0;
}
