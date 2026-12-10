/* threads: SDL's timers, threads, mutexes, condition variables, semaphores, thread-local
   storage and atomics (pthread and unix implementations), SDL_Delay and the performance
   counter, and files through SDL_RWops. Ends "PASS". */
#include <stdio.h>
#include <string.h>
#include "SDL.h"

static int failures;
#define CHECK(cond, ...) do { if (!(cond)) { printf("FAIL %s: ", #cond); printf(__VA_ARGS__); printf("\n"); failures++; } } while (0)

/* ---- A timer that runs five times ---- */
static SDL_atomic_t ticks;
static SDL_sem *ticked;
static Uint32 tick(Uint32 interval, void *param)
{
    (void)param;
    if (SDL_AtomicAdd(&ticks, 1) + 1 == 5) {
        SDL_SemPost(ticked);
        return 0;
    }
    return interval;
}

/* ---- Workers: a shared count under a mutex, an atomic one, and TLS ---- */
#define WORKERS 4
#define ROUNDS 2000
static SDL_mutex *lock;
static int counted;
static SDL_atomic_t atomic;
static SDL_TLSID tls;
static SDL_atomic_t destroyed;
static SDL_threadID ids[4];
static void destroy(void *value) { (void)value; SDL_AtomicAdd(&destroyed, 1); }

static int worker(void *arg)
{
    int me = (int)(intptr_t)arg, i;
    static int values[WORKERS];
    values[me] = me * 10;
    ids[me] = SDL_ThreadID();
    SDL_TLSSet(tls, &values[me], destroy);
    for (i = 0; i < ROUNDS; i++) {
        SDL_LockMutex(lock);
        counted++;
        SDL_UnlockMutex(lock);
        SDL_AtomicIncRef(&atomic);
    }
    SDL_Delay(5);
    /* Each thread still sees its own value. */
    return *(int *)SDL_TLSGet(tls) == me * 10 ? 100 + me : -1;
}

/* ---- A queue between a producer and a consumer, with a condition variable ---- */
#define ITEMS 200
static SDL_mutex *qlock;
static SDL_cond *qcond;
static int queue[4], qcount, qhead;
static int producer(void *arg)
{
    int i;
    (void)arg;
    for (i = 1; i <= ITEMS; i++) {
        SDL_LockMutex(qlock);
        while (qcount == 4) SDL_CondWait(qcond, qlock);
        queue[(qhead + qcount++) % 4] = i;
        SDL_CondBroadcast(qcond);
        SDL_UnlockMutex(qlock);
    }
    return 0;
}

int main(void)
{
    Uint64 freq, c0, c1, t0;
    double ms;
    SDL_Thread *threads[WORKERS], *prod;
    int i, status, sum = 0;

    if (SDL_Init(SDL_INIT_TIMER) != 0) {
        printf("FAIL SDL_Init: %s\n", SDL_GetError());
        return 1;
    }

    /* SDL_Delay and the performance counter. */
    freq = SDL_GetPerformanceFrequency();
    c0 = SDL_GetPerformanceCounter();
    t0 = SDL_GetTicks64();
    SDL_Delay(50);
    c1 = SDL_GetPerformanceCounter();
    ms = (double)(c1 - c0) * 1000.0 / (double)freq;
    printf("info counter %llu Hz, SDL_Delay(50) took %.1f ms\n", (unsigned long long)freq, ms);
    CHECK(freq >= 1000000, "frequency %llu", (unsigned long long)freq);
    CHECK(ms >= 49 && ms < 1000, "%.1f ms", ms);
    CHECK(SDL_GetTicks64() - t0 >= 49, "ticks");
    printf("delay and counter ok\n");

    /* A timer, five times at 20 ms. */
    ticked = SDL_CreateSemaphore(0);
    t0 = SDL_GetTicks64();
    CHECK(SDL_AddTimer(20, tick, NULL) != 0, "%s", SDL_GetError());
    CHECK(SDL_SemWaitTimeout(ticked, 5000) == 0, "the timer did not run five times (%d)", SDL_AtomicGet(&ticks));
    printf("info timer: five ticks in %llu ms\n", (unsigned long long)(SDL_GetTicks64() - t0));
    CHECK(SDL_GetTicks64() - t0 >= 95, "too soon");
    SDL_Delay(60);
    CHECK(SDL_AtomicGet(&ticks) == 5, "%d ticks: it did not stop", SDL_AtomicGet(&ticks));
    printf("timer ok\n");

    /* Threads with a mutex, atomics and TLS. */
    lock = SDL_CreateMutex();
    tls = SDL_TLSCreate();
    for (i = 0; i < WORKERS; i++) {
        char name[16];
        SDL_snprintf(name, sizeof(name), "worker%d", i);
        threads[i] = SDL_CreateThread(worker, name, (void *)(intptr_t)i);
        CHECK(threads[i] != NULL, "%s", SDL_GetError());
    }
    for (i = 0; i < WORKERS; i++) {
        SDL_WaitThread(threads[i], &status);
        CHECK(status == 100 + i, "worker %d returned %d", i, status);
    }
    for (i = 0; i < WORKERS; i++) CHECK(ids[i] != 0 && ids[i] != SDL_ThreadID() && (i == 0 || ids[i] != ids[0]), "thread ids");
    CHECK(counted == WORKERS * ROUNDS, "counted %d", counted);
    CHECK(SDL_AtomicGet(&atomic) == WORKERS * ROUNDS, "atomic %d", SDL_AtomicGet(&atomic));
    CHECK(SDL_AtomicGet(&destroyed) == WORKERS, "%d TLS destructors", SDL_AtomicGet(&destroyed));
    CHECK(SDL_TLSGet(tls) == NULL, "the main thread has no value");
    {
        SDL_atomic_t a;
        SDL_AtomicSet(&a, 5);
        CHECK(SDL_AtomicCAS(&a, 5, 7) && !SDL_AtomicCAS(&a, 5, 9) && SDL_AtomicGet(&a) == 7, "CAS");
    }
    printf("threads, mutex, atomics and TLS ok\n");

    /* A producer and a consumer with a condition variable. */
    qlock = SDL_CreateMutex();
    qcond = SDL_CreateCond();
    prod = SDL_CreateThread(producer, "producer", NULL);
    for (i = 0; i < ITEMS; i++) {
        SDL_LockMutex(qlock);
        while (qcount == 0) SDL_CondWait(qcond, qlock);
        sum += queue[qhead];
        qhead = (qhead + 1) % 4;
        qcount--;
        SDL_CondBroadcast(qcond);
        SDL_UnlockMutex(qlock);
    }
    SDL_WaitThread(prod, NULL);
    CHECK(sum == ITEMS * (ITEMS + 1) / 2, "sum %d", sum);
    /* Timed waits that time out. */
    SDL_LockMutex(qlock);
    t0 = SDL_GetTicks64();
    CHECK(SDL_CondWaitTimeout(qcond, qlock, 50) == SDL_MUTEX_TIMEDOUT, "cond timeout");
    SDL_UnlockMutex(qlock);
    CHECK(SDL_GetTicks64() - t0 >= 45, "the condition wait returned early");
    t0 = SDL_GetTicks64();
    CHECK(SDL_SemWaitTimeout(ticked, 50) == SDL_MUTEX_TIMEDOUT, "semaphore timeout");
    CHECK(SDL_GetTicks64() - t0 >= 45, "the semaphore wait returned early");
    CHECK(SDL_SemTryWait(ticked) == SDL_MUTEX_TIMEDOUT, "try-wait");
    SDL_SemPost(ticked);
    CHECK(SDL_SemValue(ticked) == 1 && SDL_SemTryWait(ticked) == 0, "semaphore value");
    CHECK(SDL_TryLockMutex(lock) == 0, "try-lock");
    SDL_UnlockMutex(lock);
    printf("condition variables and semaphores ok\n");

    /* Files. */
    {
        Uint8 out[1000], in[1000];
        SDL_RWops *rw = SDL_RWFromFile("/tmp/sdl-rwops.bin", "w+b");
        CHECK(rw != NULL, "%s", SDL_GetError());
        for (i = 0; i < 1000; i++) out[i] = (Uint8)(i * 7);
        CHECK(SDL_RWwrite(rw, out, 1, sizeof(out)) == sizeof(out), "write");
        CHECK(SDL_RWsize(rw) == 1000, "size %lld", (long long)SDL_RWsize(rw));
        CHECK(SDL_RWseek(rw, 0, RW_SEEK_SET) == 0, "seek");
        CHECK(SDL_RWread(rw, in, 1, sizeof(in)) == sizeof(in) && memcmp(in, out, sizeof(in)) == 0, "read back");
        CHECK(SDL_RWseek(rw, -10, RW_SEEK_END) == 990 && SDL_ReadU8(rw) == (Uint8)(990 * 7), "seek from the end");
        SDL_RWclose(rw);
        rw = SDL_RWFromFile("/tmp/sdl-rwops.bin", "rb");
        CHECK(rw && SDL_ReadLE32(rw) == (Uint32)(0 | (7 << 8) | (14 << 16) | (21 << 24)), "little-endian read");
        if (rw) SDL_RWclose(rw);
        CHECK(SDL_RWFromFile("/tmp/no/such/file", "rb") == NULL, "a missing file");
        printf("rwops ok\n");
    }

    SDL_Quit();
    if (failures) return 1;
    printf("PASS\n");
    return 0;
}
