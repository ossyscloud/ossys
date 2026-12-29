// build: -pthread
/* threadtest: POSIX threads in the POSIX personality. Built with
   `ossys-cc -pthread` (the first line says so to scripts/build-programs.sh). Its argument is a
   scratch directory; `threadtest spin MS` keeps two threads busy for MS milliseconds (for the
   task list's figures), `threadtest child` is what a thread execs, `threadtest tasks` looks at
   /proc/self/task and thread names and waits on an epoll another thread changes,
   `threadtest named MS` keeps two named threads for MS milliseconds (for ps -L and top -H), and
   `threadtest trap FILE` has a thread trap once standard error is FILE. */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <semaphore.h>
#include <setjmp.h>
#include <signal.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <threads.h>
#include <time.h>
#include <unistd.h>

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (errno %d: %s)\n", what, errno, strerror(errno)); failures++; } fflush(stdout); } while (0)

static double now_ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000.0 + t.tv_nsec / 1e6;
}
static double cpu_ms(clockid_t c) {
    struct timespec t;
    clock_gettime(c, &t);
    return t.tv_sec * 1000.0 + t.tv_nsec / 1e6;
}

/* ---- Creating and joining; thread-local storage ---------------------------------------------- */

static __thread int tls_value = 5;
static _Thread_local char tls_name[16] = "main";

static void *add_one(void *arg) {
    tls_value += (int)(long)arg;
    snprintf(tls_name, sizeof tls_name, "t%ld", (long)arg);
    sched_yield();
    return (void *)(long)(tls_value * 100);
}

/* ---- Memory given again ---------------------------------------------------------------------- */

/* Blocks written all over, given back and asked for again are zero, however large (past a megabyte in all another way of
   clearing them is taken), and what lies beside them is untouched; MAP_FIXED over memory in use, and past its end, too. */
static int all(const unsigned char *p, size_t n, int c) { while (n--) if (*p++ != c) return 0; return 1; }
static void *memory_again(void *arg) {
    const size_t pg = 65536;
    const int prot = PROT_READ | PROT_WRITE, flags = MAP_PRIVATE | MAP_ANONYMOUS;
    (void)arg;
    for (size_t pages = 1; pages <= 64; pages *= 2) {
        size_t len = pages * pg;
        unsigned char *p = mmap(0, len + 2 * pg, prot, flags, -1, 0);
        if (p == MAP_FAILED || !all(p, len + 2 * pg, 0)) return (void *)1;
        memset(p, 0xa5, len + 2 * pg);
        if (mmap(p + pg, len, prot, flags | MAP_FIXED, -1, 0) != p + pg || !all(p + pg, len, 0) || !all(p, pg, 0xa5) || !all(p + pg + len, pg, 0xa5)) return (void *)2;
        memset(p, 0xa5, len + 2 * pg);
        munmap(p + pg, len);
        unsigned char *q = mremap(p, pg, pg + len, 0);
        if (q != p || !all(p + pg, len, 0) || !all(p, pg, 0xa5) || !all(p + pg + len, pg, 0xa5)) return (void *)3;
        munmap(p, len + 2 * pg);
    }
    return 0;
}

/* ---- Locks ----------------------------------------------------------------------------------- */

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static long counter;
static atomic_long atomic_counter;
static pthread_spinlock_t spin;
static long spin_counter;

static void *count(void *arg) {
    (void)arg;
    for (int i = 0; i < 20000; i++) {
        pthread_mutex_lock(&mutex);
        counter++;
        pthread_mutex_unlock(&mutex);
        atomic_fetch_add(&atomic_counter, 1);
        pthread_spin_lock(&spin);
        spin_counter++;
        pthread_spin_unlock(&spin);
    }
    return 0;
}

/* A queue with a condition variable: one producer, three consumers. */
static pthread_cond_t ready = PTHREAD_COND_INITIALIZER;
static int queue[64], head, tail, done_producing;
static long consumed_sum;

static void *consume(void *arg) {
    (void)arg;
    long mine = 0;
    for (;;) {
        pthread_mutex_lock(&mutex);
        while (head == tail && !done_producing) pthread_cond_wait(&ready, &mutex);
        if (head == tail) { pthread_mutex_unlock(&mutex); break; }
        int v = queue[head++ % 64];
        pthread_cond_broadcast(&ready);
        pthread_mutex_unlock(&mutex);
        mine += v;
    }
    pthread_mutex_lock(&mutex);
    consumed_sum += mine;
    pthread_mutex_unlock(&mutex);
    return 0;
}

static pthread_rwlock_t rw = PTHREAD_RWLOCK_INITIALIZER;
static int rw_value, readers_saw_odd;
static void *rw_reader(void *arg) {
    (void)arg;
    for (int i = 0; i < 2000; i++) {
        pthread_rwlock_rdlock(&rw);
        if (rw_value % 2) readers_saw_odd = 1;
        pthread_rwlock_unlock(&rw);
    }
    return 0;
}
static void *rw_writer(void *arg) {
    (void)arg;
    for (int i = 0; i < 1000; i++) {
        pthread_rwlock_wrlock(&rw);
        rw_value++;
        sched_yield();
        rw_value++;
        pthread_rwlock_unlock(&rw);
    }
    return 0;
}

static pthread_barrier_t barrier;
static atomic_int before_barrier, after_mismatch;
static void *at_barrier(void *arg) {
    (void)arg;
    atomic_fetch_add(&before_barrier, 1);
    pthread_barrier_wait(&barrier);
    if (atomic_load(&before_barrier) != 4) atomic_store(&after_mismatch, 1);
    return 0;
}

static pthread_once_t once = PTHREAD_ONCE_INIT;
static atomic_int once_ran;
static void once_fn(void) { atomic_fetch_add(&once_ran, 1); usleep(20000); }
static void *run_once(void *arg) { (void)arg; pthread_once(&once, once_fn); return 0; }

static pthread_key_t key;
static atomic_int destructed;
static void destruct(void *v) { if (v == (void *)42) atomic_fetch_add(&destructed, 1); }
static void *with_key(void *arg) {
    (void)arg;
    pthread_setspecific(key, (void *)42);
    return pthread_getspecific(key);
}

static sem_t sem;
static void *post_later(void *arg) {
    (void)arg;
    struct timespec t = { 0, 30 * 1000 * 1000 };
    nanosleep(&t, 0);
    sem_post(&sem);
    return 0;
}

/* C11 threads. */
static mtx_t c11_mtx;
static cnd_t c11_cnd;
/* A named semaphore, waited on by a thread. */
static sem_t *named;
static atomic_int named_took;
static void *wait_named(void *arg) { (void)arg; if (sem_wait(named) == 0) atomic_fetch_add(&named_took, 1); return 0; }

static int c11_flag;
static int c11_thread(void *arg) {
    mtx_lock(&c11_mtx);
    c11_flag = (int)(long)arg;
    cnd_signal(&c11_cnd);
    mtx_unlock(&c11_mtx);
    return 17;
}

static atomic_int detached_ran;
static void *detached(void *arg) { (void)arg; atomic_fetch_add(&detached_ran, 1); return 0; }

/* ---- System calls from threads --------------------------------------------------------------- */

static int pipe_fds[2];
static void *write_to_pipe(void *arg) {
    const char *text = arg;
    struct timespec t = { 0, 20 * 1000 * 1000 };
    nanosleep(&t, 0);
    return (void *)(long)write(pipe_fds[1], text, strlen(text));
}

static void *poll_pipe(void *arg) {
    (void)arg;
    struct pollfd p = { pipe_fds[0], POLLIN, 0 };
    int r = poll(&p, 1, 5000);
    char buf[16] = { 0 };
    if (r == 1) read(pipe_fds[0], buf, sizeof buf - 1);
    return (void *)(long)(r == 1 && !strcmp(buf, "polled"));
}

static const char *scratch;
static int opened_fd = -1;
static void *open_file(void *arg) {
    (void)arg;
    char path[256];
    snprintf(path, sizeof path, "%s/from-thread", scratch);
    opened_fd = open(path, O_CREAT | O_RDWR | O_TRUNC, 0644);
    write(opened_fd, "shared descriptor", 17);
    return 0;
}

/* ---- Signals --------------------------------------------------------------------------------- */

static atomic_int handled_in;
static void on_usr1(int sig) { (void)sig; atomic_store(&handled_in, (int)syscall(SYS_gettid)); }

static atomic_int waiter_tid, waiter_ready;
static void *signal_target(void *arg) {
    (void)arg;
    sigset_t none;
    sigemptyset(&none);
    pthread_sigmask(SIG_SETMASK, &none, 0);
    atomic_store(&waiter_tid, (int)syscall(SYS_gettid));
    atomic_store(&waiter_ready, 1);
    for (int i = 0; i < 400 && !atomic_load(&handled_in); i++) usleep(5000);
    return 0;
}

static void *sigwaiter(void *arg) {
    (void)arg;
    sigset_t set;
    int sig = 0;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR2);
    sigwait(&set, &sig);
    return (void *)(long)sig;
}

/* Cancellation: a thread blocked in read is cancelled, and its cleanup handler runs. */
static atomic_int cleaned;
static void cleanup(void *arg) { (void)arg; atomic_store(&cleaned, 1); }
static void *blocked_reader(void *arg) {
    (void)arg;
    char c;
    pthread_cleanup_push(cleanup, 0);
    read(pipe_fds[0], &c, 1);
    pthread_cleanup_pop(0);
    return 0;
}
static void *computing(void *arg) {
    (void)arg;
    volatile long x = 0;
    pthread_setcanceltype(PTHREAD_CANCEL_DEFERRED, 0);
    for (;;) { x++; if (x % 100000 == 0) pthread_testcancel(); }
    return 0;
}

/* setjmp and longjmp in a thread. */
static jmp_buf jump;
static void *jumper(void *arg) {
    (void)arg;
    volatile int n = 0;
    if (setjmp(jump) < 3) { n++; longjmp(jump, n); }
    return (void *)(long)n;
}

/* A thread's own signal handler siglongjmps back to it. */
static __thread sigjmp_buf thread_jump;
static void thread_jumper(int sig) { siglongjmp(thread_jump, sig); }
static void *handler_jumper(void *arg) {
    (void)arg;
    volatile int n = 0;
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = thread_jumper;
    sigaction(SIGUSR2, &sa, 0);
    sigset_t usr2;
    sigemptyset(&usr2);
    sigaddset(&usr2, SIGUSR2);
    pthread_sigmask(SIG_UNBLOCK, &usr2, 0); /* (main blocks it, for sigwait above) */
    if (sigsetjmp(thread_jump, 1) == SIGUSR2) n++;
    if (n < 3) pthread_kill(pthread_self(), SIGUSR2);
    sigset_t now;
    pthread_sigmask(SIG_SETMASK, 0, &now);
    return (void *)(long)(sigismember(&now, SIGUSR2) ? -1 : n);
}

/* fork from a thread, and exec from a thread. */
static char *self_path;
static void *forker(void *arg) {
    (void)arg;
    pid_t pid = fork();
    if (pid == 0) _exit(pthread_self() ? 11 : 12);
    int st = 0;
    waitpid(pid, &st, 0);
    return (void *)(long)(WIFEXITED(st) ? WEXITSTATUS(st) : -1);
}
/* posix_spawn from a thread: the system starts the child, with no copy of this process. */
extern char **environ;
static void *spawner(void *arg) {
    (void)arg;
    char *args[] = { self_path, "child", 0 };
    pid_t pid;
    int st = 0;
    if (posix_spawn(&pid, self_path, 0, 0, args, environ)) return (void *)-1L;
    waitpid(pid, &st, 0);
    return (void *)(long)(WIFEXITED(st) ? WEXITSTATUS(st) : -1);
}
static void *execer(void *arg) {
    (void)arg;
    char *args[] = { self_path, "child", 0 };
    execv(self_path, args);
    return 0;
}
static void *block_forever(void *arg) {
    (void)arg;
    char c;
    read(pipe_fds[0], &c, 1);
    return 0;
}

static atomic_int stop_spinning;
static void *spin_for(void *arg) {
    double until = now_ms() + (long)arg;
    volatile long x = 0;
    while (now_ms() < until && !atomic_load(&stop_spinning)) x++;
    return 0;
}
/* Computes for a while, and says how long that took (the thread's own start-up left out). Two that are to run
   at once wait at the gate for each other first: on a fast machine one would otherwise be done before the
   other's thread had started. */
static double spun[3][2];
static pthread_barrier_t *spin_gate;
static void *spin_count(void *arg) {
    double *window = arg;
    volatile long x = 0;
    if (spin_gate) pthread_barrier_wait(spin_gate);
    window[0] = now_ms();
    for (long i = 0; i < 30000000; i++) x += i;
    window[1] = now_ms();
    return 0;
}

static void spin_mode(long ms) {
    pthread_t a, b;
    pthread_create(&a, 0, spin_for, (void *)ms);
    pthread_create(&b, 0, spin_for, (void *)ms);
    pthread_join(a, 0);
    pthread_join(b, 0);
    printf("spun\n");
}

/* `threadtest dsp`: /dev/dsp opened by one thread, its rate changed there (a new stream of the
   Audio module, the old one dropped) after another thread already knew the file; that one then
   writes and closes it, as SDL's audio thread and ffplay's main thread do. */
static int dsp_fd;
static sem_t dsp_known, dsp_changed;
static void *dsp_other(void *arg) {
    (void)arg;
    close(dup(dsp_fd)); /* (a call that reads the open files: this thread now knows the device) */
    sem_post(&dsp_known);
    sem_wait(&dsp_changed);
    static unsigned char samples[2205]; /* (unsigned 8-bit, one channel: OSS's default format) */
    for (int i = 0; i < 2205; i++) samples[i] = (i % 50) < 25 ? 160 : 96;
    ssize_t n = write(dsp_fd, samples, sizeof samples);
    printf("write %zd\n", n < 0 ? -(ssize_t)errno : n);
    printf("close %d\n", close(dsp_fd));
    return 0;
}
static int dsp_mode(void) {
    pthread_t t;
    dsp_fd = open("/dev/dsp", O_WRONLY);
    if (dsp_fd < 0) { perror("open"); return 1; }
    sem_init(&dsp_known, 0, 0);
    sem_init(&dsp_changed, 0, 0);
    pthread_create(&t, 0, dsp_other, 0);
    sem_wait(&dsp_known);
    int rate = 22050; /* SNDCTL_DSP_SPEED (one change: two could give the new stream the old one's number again) */
    printf("SPEED %d\n", ioctl(dsp_fd, 0xc0045002, &rate));
    sem_post(&dsp_changed);
    pthread_join(t, 0);
    return 0;
}

/* ---- /proc/self/task, thread names, and an epoll shared by threads ------------------------- */

static pthread_barrier_t task_bar;
static int task_tid, ep_shared, ep_pipe[2];
static char task_seen[32];

static int slurp(const char *path, char *buf, size_t size) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;
    int n = read(fd, buf, size - 1);
    close(fd);
    buf[n < 0 ? 0 : n] = 0;
    return n;
}

static void *task_thread(void *arg) {
    (void)arg;
    task_tid = syscall(SYS_gettid);
    prctl(PR_SET_NAME, "worker-self");
    slurp("/proc/thread-self/comm", task_seen, sizeof task_seen);
    pthread_barrier_wait(&task_bar); /* 1: named */
    pthread_barrier_wait(&task_bar); /* 2: looked at */
    struct epoll_event ev = {.events = EPOLLIN, .data.u32 = 5};
    epoll_ctl(ep_shared, EPOLL_CTL_ADD, ep_pipe[0], &ev);
    pthread_barrier_wait(&task_bar); /* 3: added */
    usleep(20000);
    write(ep_pipe[1], "x", 1);
    pthread_barrier_wait(&task_bar); /* 4: done */
    return 0;
}

static int tasks_mode(void) {
    pthread_t t;
    char buf[512], path[64];
    pthread_barrier_init(&task_bar, 0, 2);
    ep_shared = epoll_create1(0);
    pipe(ep_pipe);
    pthread_create(&t, 0, task_thread, 0);
    pthread_barrier_wait(&task_bar);
    CHECK("thread ids are not the pid", task_tid > 0 && task_tid != getpid());
    CHECK("a thread reads its own name in /proc/thread-self/comm", !strcmp(task_seen, "worker-self\n"));
    DIR *d = opendir("/proc/self/task");
    int n = 0, mine = 0, its = 0;
    for (struct dirent *e; d && (e = readdir(d));) {
        if (e->d_name[0] == '.') continue;
        n++;
        mine |= atoi(e->d_name) == getpid();
        its |= atoi(e->d_name) == task_tid;
    }
    if (d) closedir(d);
    CHECK("/proc/self/task lists both threads by id", n == 2 && mine && its);
    snprintf(path, sizeof path, "/proc/self/task/%d/comm", task_tid);
    CHECK("... the thread's comm is the name it gave itself", slurp(path, buf, sizeof buf) > 0 && !strcmp(buf, "worker-self\n"));
    CHECK("pthread_setname_np names another thread", pthread_setname_np(t, "renamed") == 0 && slurp(path, buf, sizeof buf) > 0 && !strcmp(buf, "renamed\n"));
    char name[16] = "";
    CHECK("pthread_getname_np reads it back", pthread_getname_np(t, name, sizeof name) == 0 && !strcmp(name, "renamed"));
    snprintf(path, sizeof path, "/proc/self/task/%d/stat", task_tid);
    char want[64];
    snprintf(want, sizeof want, "%d (renamed) ", task_tid);
    CHECK("its stat has its id and name", slurp(path, buf, sizeof buf) > 0 && !strncmp(buf, want, strlen(want)));
    snprintf(path, sizeof path, "/proc/self/task/%d/status", task_tid);
    snprintf(want, sizeof want, "Tgid:\t%d\nPid:\t%d\n", getpid(), task_tid);
    CHECK("its status has the process's Tgid, its own Pid, and Threads: 2", slurp(path, buf, sizeof buf) > 0 && strstr(buf, want) && strstr(buf, "Threads:\t2\n"));
    prctl(PR_SET_NAME, "boss");
    CHECK("the first thread's name is the process's comm", slurp("/proc/self/comm", buf, sizeof buf) > 0 && !strcmp(buf, "boss\n"));
    pthread_barrier_wait(&task_bar);
    pthread_barrier_wait(&task_bar);
    struct epoll_event got[2];
    int r = epoll_wait(ep_shared, got, 2, 5000);
    CHECK("an epoll entry added by another thread wakes this one", r == 1 && got[0].data.u32 == 5);
    pthread_barrier_wait(&task_bar);
    pthread_join(t, 0);
    snprintf(path, sizeof path, "/proc/self/task/%d", task_tid);
    struct stat st;
    CHECK("a thread that has ended is gone from task/", stat(path, &st) == -1 && errno == ENOENT);
    printf(failures ? "threadtest tasks: %d failed\n" : "threadtest tasks: all passed\n", failures);
    return failures ? 1 : 0;
}

static void *named_sleeper(void *arg) {
    pthread_setname_np(pthread_self(), (const char *)arg);
    pause();
    return 0;
}

static int named_mode(long ms) {
    pthread_t a, b;
    pthread_create(&a, 0, named_sleeper, "sleeper-a");
    pthread_create(&b, 0, named_sleeper, "sleeper-b");
    usleep(ms * 1000);
    return 0;
}

/* ---- A thread that traps, after standard error has gone elsewhere ----------------------------- */

static void *trapper(void *arg) {
    (void)arg;
    __builtin_trap();
    return 0;
}

/* `threadtest trap FILE`: standard error is made FILE (the descriptor the program was started with is let go),
   a child is started and not waited for (what stands for it takes the number let go), and a thread traps: what
   went wrong is said in FILE. (It was said to the descriptor the program started with, by then another thing.) */
static int trap_mode(const char *file, char *self) {
    int fd = open(file, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    pid_t pid;
    char *child[] = { self, "named", "3000", 0 };
    pthread_t t;
    if (fd < 0 || dup2(fd, 2) < 0 || close(fd) || posix_spawn(&pid, self, 0, 0, child, 0)) return 1;
    pthread_create(&t, 0, trapper, 0);
    pthread_join(t, 0);
    return 2;
}

int main(int argc, char **argv) {
    if (argc > 1 && !strcmp(argv[1], "child")) return 7;
    if (argc > 2 && !strcmp(argv[1], "trap")) return trap_mode(argv[2], argv[0]);
    if (argc > 1 && !strcmp(argv[1], "dsp")) return dsp_mode();
    if (argc > 2 && !strcmp(argv[1], "spin")) { spin_mode(atol(argv[2])); return 0; }
    if (argc > 1 && !strcmp(argv[1], "tasks")) return tasks_mode();
    if (argc > 2 && !strcmp(argv[1], "named")) return named_mode(atol(argv[2]));
    if (argc < 2) return 2;
    scratch = argv[1];
    self_path = argv[0];
    pthread_t t[8];
    void *r;
    int ok;

    /* Creating, joining, thread-local storage, ids. */
    ok = 1;
    for (long i = 0; i < 8; i++) ok &= pthread_create(&t[i], 0, add_one, (void *)i) == 0;
    for (long i = 0; i < 8; i++) { pthread_join(t[i], &r); ok &= (long)r == (5 + i) * 100; }
    CHECK("eight threads created and joined, each with its own __thread copy", ok && tls_value == 5 && !strcmp(tls_name, "main"));
    CHECK("gettid is the pid in the first thread", syscall(SYS_gettid) == getpid());

    /* Mutexes, atomics and spinlocks under contention. */
    pthread_spin_init(&spin, 0);
    for (int i = 0; i < 4; i++) pthread_create(&t[i], 0, count, 0);
    for (int i = 0; i < 4; i++) pthread_join(t[i], 0);
    CHECK("a mutex, an atomic and a spinlock count exactly across four threads", counter == 80000 && atomic_load(&atomic_counter) == 80000 && spin_counter == 80000);

    /* A condition variable. */
    for (int i = 0; i < 3; i++) pthread_create(&t[i], 0, consume, 0);
    long expect = 0;
    for (int v = 1; v <= 500; v++) {
        pthread_mutex_lock(&mutex);
        while (tail - head >= 64) pthread_cond_wait(&ready, &mutex);
        queue[tail++ % 64] = v;
        expect += v;
        pthread_cond_broadcast(&ready);
        pthread_mutex_unlock(&mutex);
    }
    pthread_mutex_lock(&mutex);
    done_producing = 1;
    pthread_cond_broadcast(&ready);
    pthread_mutex_unlock(&mutex);
    for (int i = 0; i < 3; i++) pthread_join(t[i], 0);
    CHECK("a condition variable carries a queue to three consumers", consumed_sum == expect);

    /* rwlock, barrier, once, thread-specific data. */
    pthread_create(&t[0], 0, rw_writer, 0);
    pthread_create(&t[1], 0, rw_reader, 0);
    pthread_create(&t[2], 0, rw_reader, 0);
    for (int i = 0; i < 3; i++) pthread_join(t[i], 0);
    CHECK("readers never see a writer's half-done change", !readers_saw_odd && rw_value == 2000);
    pthread_barrier_init(&barrier, 0, 4);
    for (int i = 0; i < 4; i++) pthread_create(&t[i], 0, at_barrier, 0);
    for (int i = 0; i < 4; i++) pthread_join(t[i], 0);
    CHECK("a barrier holds every thread until all four arrive", !atomic_load(&after_mismatch));
    for (int i = 0; i < 4; i++) pthread_create(&t[i], 0, run_once, 0);
    for (int i = 0; i < 4; i++) pthread_join(t[i], 0);
    CHECK("pthread_once runs once", atomic_load(&once_ran) == 1);
    pthread_key_create(&key, destruct);
    pthread_create(&t[0], 0, with_key, 0);
    pthread_join(t[0], &r);
    CHECK("thread-specific data, its destructor run at the thread's end", r == (void *)42 && atomic_load(&destructed) == 1 && pthread_getspecific(key) == 0);

    /* Semaphores. */
    sem_init(&sem, 0, 0);
    double t0 = now_ms();
    pthread_create(&t[0], 0, post_later, 0);
    CHECK("sem_wait waits for another thread's sem_post", sem_wait(&sem) == 0 && now_ms() - t0 >= 20);
    pthread_join(t[0], 0);
    struct timespec deadline;
    clock_gettime(CLOCK_REALTIME, &deadline);
    deadline.tv_nsec += 50 * 1000 * 1000;
    if (deadline.tv_nsec >= 1000000000) { deadline.tv_sec++; deadline.tv_nsec -= 1000000000; }
    t0 = now_ms();
    errno = 0;
    CHECK("sem_timedwait times out", sem_timedwait(&sem, &deadline) == -1 && errno == ETIMEDOUT && now_ms() - t0 >= 40);

    /* C11 threads and detached threads. */
    thrd_t ct;
    int res = 0;
    mtx_init(&c11_mtx, mtx_plain);
    cnd_init(&c11_cnd);
    thrd_create(&ct, c11_thread, (void *)9);
    mtx_lock(&c11_mtx);
    while (!c11_flag) cnd_wait(&c11_cnd, &c11_mtx);
    mtx_unlock(&c11_mtx);
    thrd_join(ct, &res);
    CHECK("C11 thrd_create, mtx, cnd and thrd_join", c11_flag == 9 && res == 17);
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    for (int i = 0; i < 4; i++) pthread_create(&t[i], &attr, detached, 0);
    for (int i = 0; i < 200 && atomic_load(&detached_ran) < 4; i++) usleep(5000);
    CHECK("detached threads run and go", atomic_load(&detached_ran) == 4);

    /* System calls from threads: a pipe between threads, poll, a descriptor one thread opened. */
    pipe(pipe_fds);
    char buf[64] = { 0 };
    pthread_create(&t[0], 0, write_to_pipe, "between threads");
    ssize_t got = read(pipe_fds[0], buf, sizeof buf - 1);
    pthread_join(t[0], &r);
    CHECK("a read in one thread waits for a write in another", got == 15 && !strcmp(buf, "between threads") && (long)r == 15);
    pthread_create(&t[0], 0, poll_pipe, 0);
    usleep(20000);
    write(pipe_fds[1], "polled", 6);
    pthread_join(t[0], &r);
    CHECK("poll in a thread wakes for a write in the first", (long)r == 1);
    pthread_create(&t[0], 0, open_file, 0);
    pthread_join(t[0], 0);
    memset(buf, 0, sizeof buf);
    CHECK("a descriptor one thread opened is the others' too", opened_fd >= 0 && pread(opened_fd, buf, 17, 0) == 17 && !strcmp(buf, "shared descriptor") && close(opened_fd) == 0);
    t0 = now_ms();
    struct timespec ten = { 0, 10 * 1000 * 1000 };
    nanosleep(&ten, 0);
    CHECK("nanosleep", now_ms() - t0 >= 9);

    /* Signals: one for a thread runs in that thread; one for the process goes to a thread that does not block it; sigwait. */
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_usr1;
    sigaction(SIGUSR1, &sa, 0);
    pthread_create(&t[0], 0, signal_target, 0);
    while (!atomic_load(&waiter_ready)) usleep(1000);
    pthread_kill(t[0], SIGUSR1);
    pthread_join(t[0], 0);
    CHECK("pthread_kill: the handler runs in the thread named", atomic_load(&handled_in) == atomic_load(&waiter_tid) && atomic_load(&handled_in) != getpid());
    sigset_t usr1;
    sigemptyset(&usr1);
    sigaddset(&usr1, SIGUSR1);
    pthread_sigmask(SIG_BLOCK, &usr1, 0);
    atomic_store(&handled_in, 0);
    atomic_store(&waiter_ready, 0);
    pthread_create(&t[0], 0, signal_target, 0);
    while (!atomic_load(&waiter_ready)) usleep(1000);
    kill(getpid(), SIGUSR1);
    pthread_join(t[0], 0);
    pthread_sigmask(SIG_UNBLOCK, &usr1, 0);
    CHECK("kill: a signal for the process goes to the thread that does not block it", atomic_load(&handled_in) == atomic_load(&waiter_tid));
    sigset_t usr2;
    sigemptyset(&usr2);
    sigaddset(&usr2, SIGUSR2);
    pthread_sigmask(SIG_BLOCK, &usr2, 0);
    pthread_create(&t[0], 0, sigwaiter, 0);
    usleep(20000);
    kill(getpid(), SIGUSR2);
    pthread_join(t[0], &r);
    CHECK("sigwait in a thread takes a signal sent to the process", (long)r == SIGUSR2);

    /* Cancellation, at a blocking call and at pthread_testcancel. */
    pthread_create(&t[0], 0, blocked_reader, 0);
    usleep(30000);
    pthread_cancel(t[0]);
    pthread_join(t[0], &r);
    CHECK("pthread_cancel of a thread blocked in read; its cleanup handler ran", r == PTHREAD_CANCELED && atomic_load(&cleaned));
    pthread_create(&t[0], 0, computing, 0);
    usleep(30000);
    pthread_cancel(t[0]);
    pthread_join(t[0], &r);
    CHECK("pthread_cancel of a computing thread, at pthread_testcancel", r == PTHREAD_CANCELED);

    /* setjmp in a thread, fork from a thread, fork and exec from a threaded program. */
    pthread_create(&t[0], 0, jumper, 0);
    pthread_join(t[0], &r);
    CHECK("setjmp and longjmp in a thread", (long)r == 3);
    pthread_create(&t[0], 0, handler_jumper, 0);
    pthread_join(t[0], &r);
    CHECK("a signal handler siglongjmps back to its thread", (long)r == 3);
    pthread_create(&t[0], 0, forker, 0);
    pthread_join(t[0], &r);
    CHECK("fork from a thread: the child runs on that thread's stack", (long)r == 11);
    pthread_create(&t[0], 0, spawner, 0);
    pthread_join(t[0], &r);
    CHECK("posix_spawn from a thread", (long)r == 7);
    pid_t pid = fork();
    if (pid == 0) {
        pthread_t e;
        pthread_create(&e, 0, execer, 0);
        pthread_join(e, 0);
        _exit(99);
    }
    int st = 0;
    waitpid(pid, &st, 0);
    CHECK("exec from a thread replaces the whole process", WIFEXITED(st) && WEXITSTATUS(st) == 7);
    pid = fork();
    if (pid == 0) {
        pthread_t b;
        pthread_create(&b, 0, block_forever, 0);
        usleep(20000);
        exit(3);
    }
    waitpid(pid, &st, 0);
    CHECK("exit while another thread waits in read ends the process", WIFEXITED(st) && WEXITSTATUS(st) == 3);
    pid = fork();
    if (pid == 0) {
        pthread_t b;
        pthread_create(&b, 0, block_forever, 0);
        pthread_create(&b, 0, block_forever, 0);
        for (;;) pause();
    }
    usleep(50000);
    kill(pid, SIGKILL);
    waitpid(pid, &st, 0);
    CHECK("SIGKILL ends a process whose threads are waiting", WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL);
    pid = fork();
    if (pid == 0) {
        pthread_t b;
        pthread_create(&b, 0, spin_for, (void *)200L);
        pthread_exit(0);
    }
    waitpid(pid, &st, 0);
    CHECK("the first thread's pthread_exit leaves the others running; the last ends the process", WIFEXITED(st) && WEXITSTATUS(st) == 0);

    /* A named semaphore is the system's: a thread's wait on it ends with another's post, and a
       child forked by a thread posts to the same one. */
    sem_unlink("/threadtest");
    named = sem_open("/threadtest", O_CREAT | O_EXCL, 0600, 0);
    pthread_create(&t[0], 0, wait_named, 0);
    pthread_create(&t[1], 0, wait_named, 0);
    usleep(100 * 1000);
    int before = atomic_load(&named_took);
    sem_post(named);
    pid = fork();
    if (pid == 0) _exit(sem_post(named) == 0 ? 0 : 1);
    waitpid(pid, &st, 0);
    pthread_join(t[0], 0);
    pthread_join(t[1], 0);
    int left = -1;
    sem_getvalue(named, &left);
    CHECK("threads wait on a named semaphore until one thread and a forked child post", named != SEM_FAILED && before == 0 && atomic_load(&named_took) == 2
          && WIFEXITED(st) && WEXITSTATUS(st) == 0 && left == 0);
    sem_close(named);
    sem_unlink("/threadtest");

    CHECK("memory given back and asked for again is zero, in the first thread", memory_again(0) == 0);
    pthread_create(&t[0], 0, memory_again, 0);
    pthread_join(t[0], &r);
    CHECK("and in another", r == 0);

    /* Threads run at once, and their processor time is the process's. Two at once take about as
       long as one alone, and overlap (one after the other, or by turns on one processor, would
       not); while other programs keep the processors busy that may not show, so the measurement
       is made up to four times and the best one counts. */
    double c0 = cpu_ms(CLOCK_PROCESS_CPUTIME_ID), mine = cpu_ms(CLOCK_THREAD_CPUTIME_ID), used = 0, sum = 0, one = 0, two = 0;
    int overlapped = 0, tries = 0;
    for (; tries < 4 && !(overlapped && two < one * 1.9); tries++) {
        pthread_create(&t[0], 0, spin_count, spun[0]);
        pthread_join(t[0], 0);
        pthread_barrier_t gate;
        pthread_barrier_init(&gate, 0, 2);
        spin_gate = &gate;
        pthread_create(&t[0], 0, spin_count, spun[1]);
        pthread_create(&t[1], 0, spin_count, spun[2]);
        pthread_join(t[0], 0);
        pthread_join(t[1], 0);
        spin_gate = 0;
        pthread_barrier_destroy(&gate);
        double a = spun[1][1] - spun[1][0], b = spun[2][1] - spun[2][0];
        one = spun[0][1] - spun[0][0]; two = a > b ? a : b;
        overlapped = spun[1][0] < spun[2][1] && spun[2][0] < spun[1][1];
        sum += one + a + b;
    }
    used = cpu_ms(CLOCK_PROCESS_CPUTIME_ID) - c0;
    printf("info one thread %.0f ms, two at once %.0f ms (try %d), processor time %.0f ms of %.0f, %ld processors\n", one, two, tries, used, sum, sysconf(_SC_NPROCESSORS_ONLN));
    CHECK("the process's processor time counts every thread's", used >= sum * 0.8);
    if (sysconf(_SC_NPROCESSORS_ONLN) > 1) CHECK("two busy threads at once take about as long as one", overlapped && two < one * 1.9);
    CHECK("CLOCK_THREAD_CPUTIME_ID is the thread's own", cpu_ms(CLOCK_THREAD_CPUTIME_ID) - mine < used / 4);

    if (failures) { printf("threadtest: %d failed\n", failures); return 1; }
    printf("threadtest: all passed\n");
    return 0;
}
