// build: -pthread
/* robusttest: robust mutexes whose owner thread ended holding them. Process-shared
   ones, which musl registers with set_robust_list (a private one only musl's pthread_exit recovers,
   on Linux too). */
#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <stdio.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s\n", what); failures++; } fflush(stdout); } while (0)

static pthread_mutex_t m;
static volatile int locked;

static void *hold_and_exit(void *raw) {
    pthread_mutex_lock(&m);
    locked = 1;
    if (raw) syscall(SYS_exit, 0); /* ends without pthread_exit: only the system walks its list */
    return NULL;                   /* pthread_exit: musl walks it */
}

static int lock_after_death(int raw) {
    locked = 0;
    pthread_t t;
    pthread_create(&t, NULL, hold_and_exit, raw ? (void *)1 : NULL);
    if (!raw) pthread_join(t, NULL);
    else while (!locked) sched_yield();
    return pthread_mutex_lock(&m); /* (raw: waits until the thread has gone) */
}

int main(void) {
    pthread_mutexattr_t a;
    pthread_mutexattr_init(&a);
    pthread_mutexattr_setrobust(&a, PTHREAD_MUTEX_ROBUST);
    pthread_mutexattr_setpshared(&a, PTHREAD_PROCESS_SHARED);
    pthread_mutex_init(&m, &a);

    void *head = NULL;
    size_t len = 0;
    pthread_mutex_lock(&m);
    pthread_mutex_unlock(&m);
    CHECK("get_robust_list gives the list a robust lock registered", syscall(SYS_get_robust_list, 0, &head, &len) == 0 && head != NULL && len == 12);

    int r = lock_after_death(0);
    CHECK("owner ended by pthread_exit holding it: EOWNERDEAD", r == EOWNERDEAD);
    CHECK("pthread_mutex_consistent", pthread_mutex_consistent(&m) == 0);
    pthread_mutex_unlock(&m);
    CHECK("then it locks as ever", pthread_mutex_lock(&m) == 0 && pthread_mutex_unlock(&m) == 0);

    r = lock_after_death(1);
    CHECK("owner ended by a bare SYS_exit holding it: EOWNERDEAD, from the system's walk", r == EOWNERDEAD);
    pthread_mutex_consistent(&m);
    pthread_mutex_unlock(&m);

    r = lock_after_death(0);
    pthread_mutex_unlock(&m);
    CHECK("not made consistent: ENOTRECOVERABLE after", r == EOWNERDEAD && pthread_mutex_lock(&m) == ENOTRECOVERABLE);
    if (failures) { printf("robusttest: %d failed\n", failures); return 1; }
    printf("robusttest: all passed\n");
    return 0;
}
