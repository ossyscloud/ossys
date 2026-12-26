/* POSIX timers' signals in a program with threads: musl's SIGEV_THREAD (a helper thread waiting for SIGTIMER, which the
   timer sends to it alone), a real-time signal for one thread (SIGEV_THREAD_ID), and a real-time signal for the process. */
#include "probe.h"
#include <pthread.h>

static volatile int fired; static volatile pid_t firedTid, waiterTid;
static void notify(union sigval v) { if (v.sival_int == 5) __atomic_add_fetch(&fired, 1, __ATOMIC_SEQ_CST); firedTid = gettid(); }
static volatile int waitedSig, waitedCode, waitedValue;
static void *waiter(void *arg) {
  waiterTid = gettid();
  sigset_t m; sigemptyset(&m); sigaddset(&m, SIGRTMIN + 4); siginfo_t si; struct timespec ts = {3, 0};
  waitedSig = sigtimedwait(&m, &si, &ts); waitedCode = si.si_code; waitedValue = si.si_value.sival_int; return 0;
}
static void *idle(void *arg) { pause(); return 0; }
static volatile int killedSig;
static void *waiter5(void *arg) { sigset_t m; sigemptyset(&m); sigaddset(&m, SIGRTMIN + 5); struct timespec ts = {3, 0}; killedSig = sigtimedwait(&m, 0, &ts); return 0; }
static volatile int got, gotCode, gotOverrun;
static void h(int s, siginfo_t *si, void *c) { if (!got++) { gotCode = si->si_code; gotOverrun = si->si_overrun; } }

int main(void) {
  int r; struct timespec ts;
  AREA("timer");
  /* (The signals the probes wait for are blocked before any thread starts, so every thread has them blocked.) */
  { sigset_t m; sigemptyset(&m); sigaddset(&m, SIGRTMIN + 1); sigaddset(&m, SIGRTMIN + 4); sigaddset(&m, SIGRTMIN + 5); pthread_sigmask(SIG_BLOCK, &m, 0); }
  pthread_t other; pthread_create(&other, 0, idle, 0); /* a second thread throughout */
  { struct sigevent te = {0}; te.sigev_notify = SIGEV_THREAD; te.sigev_notify_function = notify; te.sigev_value.sival_int = 5; timer_t tt;
    r = timer_create(CLOCK_MONOTONIC, &te, &tt); PROBE("timer_create-SIGEV_THREAD", r == 0, "r %d errno %d", r, errno);
    if (r == 0) {
      struct itimerspec ti = {{0, 20000000}, {0, 20000000}}; timer_settime(tt, 0, &ti, 0);
      for (int i = 0; i < 40 && fired < 3; i++) { ts = (struct timespec){0, 50000000}; nanosleep(&ts, 0); }
      PROBE("SIGEV_THREAD-runs-on-a-thread", fired >= 3 && firedTid != 0 && firedTid != gettid(), "fired %d tid %d (main %d)", fired, firedTid, gettid());
      r = timer_delete(tt); int at = fired; ts = (struct timespec){0, 150000000}; nanosleep(&ts, 0);
      PROBE("SIGEV_THREAD-timer_delete-stops-it", r == 0 && fired - at <= 1, "r %d, %d more after", r, fired - at);
    } }
  { sigset_t m; sigemptyset(&m); sigaddset(&m, SIGRTMIN + 4); pthread_sigmask(SIG_BLOCK, &m, 0);
    pthread_t w; pthread_create(&w, 0, waiter, 0); for (int i = 0; i < 100 && !waiterTid; i++) usleep(5000);
    struct sigevent ev = {0}; ev.sigev_notify = SIGEV_THREAD_ID; ev.sigev_signo = SIGRTMIN + 4; ev.sigev_value.sival_int = 8; ev.sigev_notify_thread_id = waiterTid; timer_t t;
    r = timer_create(CLOCK_MONOTONIC, &ev, &t); struct itimerspec once = {{0, 0}, {0, 30000000}}; if (r == 0) timer_settime(t, 0, &once, 0);
    pthread_join(w, 0);
    PROBE("timer-SIGEV_THREAD_ID-real-time", r == 0 && waitedSig == SIGRTMIN + 4 && waitedCode == SI_TIMER && waitedValue == 8, "r %d errno %d sig %d code %d value %d", r, errno, waitedSig, waitedCode, waitedValue);
    if (r == 0) timer_delete(t);
    ev.sigev_notify_thread_id = 999999; r = timer_create(CLOCK_MONOTONIC, &ev, &t); PROBE("timer-SIGEV_THREAD_ID-not-ours-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno); }
  { struct sigaction sa = {0}; sa.sa_sigaction = h; sa.sa_flags = SA_SIGINFO; sigaction(SIGRTMIN + 1, &sa, 0);
    sigset_t m; sigemptyset(&m); sigaddset(&m, SIGRTMIN + 1); pthread_sigmask(SIG_BLOCK, &m, 0);
    struct sigevent ev = {0}; ev.sigev_notify = SIGEV_SIGNAL; ev.sigev_signo = SIGRTMIN + 1; timer_t t; r = timer_create(CLOCK_MONOTONIC, &ev, &t);
    struct itimerspec ti = {{0, 20000000}, {0, 20000000}}; if (r == 0) timer_settime(t, 0, &ti, 0);
    ts = (struct timespec){0, 120000000}; nanosleep(&ts, 0);
    pthread_sigmask(SIG_UNBLOCK, &m, 0); for (int i = 0; i < 10 && !got; i++) { ts = (struct timespec){0, 2000000}; nanosleep(&ts, 0); }
    struct itimerspec off = {0}; if (r == 0) timer_settime(t, 0, &off, 0);
    PROBE("timer-real-time-with-threads", r == 0 && got >= 1 && gotCode == SI_TIMER && gotOverrun >= 2, "r %d got %d code %d overrun %d", r, got, gotCode, gotOverrun);
    if (r == 0) timer_delete(t); }
  AREA("thread-signal");
  { pthread_t w; pthread_create(&w, 0, waiter5, 0); usleep(50000); r = pthread_kill(w, SIGRTMIN + 5); pthread_join(w, 0);
    PROBE("pthread_kill-real-time-sigtimedwait", r == 0 && killedSig == SIGRTMIN + 5, "r %d took %d", r, killedSig); }
  return 0;
}
