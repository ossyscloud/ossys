// build: -dynamic
/* dltest: dynamic linking. Built with `ossys-cc -dynamic` (the
   first line says so to scripts/build-programs.sh); dltest-threads.c is the same with threads. Its
   argument is the directory holding libdltest.so and libdlbase.so (built from programs/posix/dl/),
   which should be on the search path (/lib) for the test by name. */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <setjmp.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#ifdef THREADS
#include <pthread.h>
#define FLAVOUR "-threads"
#else
#define FLAVOUR ""
#endif

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (dlerror: %s)\n", what, last_error); failures++; } fflush(stdout); } while (0)
static const char *last_error = "";
static void note(void) { const char *e = dlerror(); last_error = e ? strdup(e) : "(none)"; }

int dltest_value = 1000;
int dltest_twice(int x) { return 2 * x; }
static jmp_buf jump;
static void jumper(int v) { longjmp(jump, v); }

#ifdef THREADS
/* A function dlsym finds in the program before anything is loaded, called in a thread made afterwards (as SDL does
   pthread_setname_np): the slot dlsym gave it is the new thread's too. */
static int (*setname)(pthread_t, const char *);
static void *named(void *arg) { (void)arg; return (void *)(long)(setname(pthread_self(), "named") == 0); }
static int (*tls_bump)(void);
static int (*add)(int, int);
static void *in_thread(void *arg) {
    (void)arg;
    /* A thread made after the library was loaded has it too, with thread-local storage of its own. */
    long r = add(20, 22) == 42 && tls_bump() == 8 && tls_bump() == 9;
    return (void *)r;
}

/* Libraries loaded while other threads run: each thread existed before, so its storage starts as the library's image has it. */
static int pipefd[2];
static volatile int go;
static int (*volatile late_add)(int, int);
static int (*volatile late_tls)(void);
static int (*volatile next_tls)(void);
static int (*volatile other_get)(void);
static int (*volatile other_tls)(void);
static long uses_late(void) { return late_add(1, 2) == 8 && late_tls() == 8 && late_tls() == 9 && next_tls() == 31; }
static void *blocked(void *arg) { (void)arg; char c; return (void *)(long)(read(pipefd[0], &c, 1) == 1 && uses_late()); }
static void *calling(void *arg) { (void)arg; while (!go) getppid(); return (void *)uses_late(); }
/* (No system calls in its loops but poll-loops' own.) */
static void *computing(void *arg) {
    (void)arg;
    while (!late_add) ;
    long ok = uses_late();
    while (!other_get) ;
    return (void *)(long)(ok && other_get() == 77 && other_tls() == 51 && other_tls() == 52);
}
static void *opener(void *arg) {
    char p[256];
    snprintf(p, sizeof p, "%s/libdlother-threads.so", (const char *)arg);
    void *h = dlopen(p, RTLD_NOW);
    if (!h) return 0;
    other_tls = dlsym(h, "other_tls_bump");
    other_get = dlsym(h, "other_get");
    return (void *)(long)(other_tls && other_get && other_tls() == 51);
}
#endif

extern char **environ;
int main(int argc, char **argv) {
    if (argc > 1 && !strcmp(argv[1], "spawned")) return 9;
    const char *dir = argc > 1 ? argv[1] : "/lib";
#ifdef THREADS
    {
        pthread_t t;
        void *r = 0;
        setname = (int (*)(pthread_t, const char *))dlsym(RTLD_DEFAULT, "pthread_setname_np");
        CHECK("a function dlsym found before any dlopen is called in a thread made afterwards", setname && pthread_create(&t, 0, named, 0) == 0 && pthread_join(t, &r) == 0 && r == (void *)1);
    }
#endif
    char path[256];
    snprintf(path, sizeof path, "%s/libdltest%s.so", dir, FLAVOUR);

    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    void *h = dlopen(path, RTLD_NOW);
    clock_gettime(CLOCK_MONOTONIC, &t1);
    note();
    CHECK("dlopen by path", h != NULL);
    if (!h) { printf("dltest: %d failed\n", failures); return 1; }
    printf("info dlopen took %.2f ms\n", (t1.tv_sec - t0.tv_sec) * 1e3 + (t1.tv_nsec - t0.tv_nsec) / 1e6);
    CHECK("dlopen again gives the same handle", dlopen(path, RTLD_NOW) == h);
    void *byname = dlopen("libdltest" FLAVOUR ".so", RTLD_LAZY);
    note();
    CHECK("dlopen by name, along the search path", byname == h);

    int *constructed = dlsym(h, "lib_constructed");
    int *counter = dlsym(h, "lib_counter");
    CHECK("its constructor ran", constructed && *constructed == 1);
    CHECK("dlsym of data", counter && *counter == 10);
    int (*lib_add)(int, int) = dlsym(h, "lib_add");
    CHECK("dlsym of a function, and a call", lib_add && lib_add(2, 3) == 5);
    void *(*lib_pointer)(void) = dlsym(h, "lib_pointer");
    CHECK("a pointer to a function is the same from both sides", lib_pointer && lib_pointer() == (void *)lib_add);
    int (*lib_program_value)(void) = dlsym(h, "lib_program_value");
    CHECK("the library reads the program's data", lib_program_value && lib_program_value() == 1000);
    int (*lib_call)(int (*)(int), int) = dlsym(h, "lib_call");
    CHECK("the library calls the program through a pointer", lib_call && lib_call(dltest_twice, 21) == 43);
    char *(*lib_describe)(int) = dlsym(h, "lib_describe");
    char *d = lib_describe ? lib_describe(7) : NULL;
    CHECK("the library uses the program's C library (malloc, snprintf)", d && strcmp(d, "7 is odd") == 0);
    free(d);
    int (*lib_base)(int) = dlsym(h, "lib_base");
    CHECK("the library it needs was loaded first", lib_base && lib_base(5) == 115);
    CHECK("dlsym on its handle finds what it needs too", dlsym(h, "base_triple") != NULL);
    CHECK("RTLD_DEFAULT finds the program's symbols", dlsym(RTLD_DEFAULT, "dltest_twice") == (void *)dltest_twice && dlsym(RTLD_DEFAULT, "printf") == (void *)printf);
    CHECK("RTLD_DEFAULT does not find a library loaded RTLD_LOCAL", dlsym(RTLD_DEFAULT, "lib_add") == NULL);
    void *self = dlopen(NULL, RTLD_NOW);
    CHECK("dlopen(NULL) is the program", self && dlsym(self, "dltest_value") == (void *)&dltest_value);

    CHECK("dlsym of a missing name fails", dlsym(h, "no_such_symbol") == NULL);
    const char *e = dlerror();
    CHECK("and dlerror says so, once", e && strstr(e, "no_such_symbol") && dlerror() == NULL);
    CHECK("dlopen of a missing file fails", dlopen("/no/such/lib.so", RTLD_NOW) == NULL);
    e = dlerror();
    CHECK("and dlerror says why", e && strstr(e, "No such file"));
    CHECK("dlopen of a program fails", dlopen(argv[0], RTLD_NOW) == NULL);
    e = dlerror();
    CHECK("and dlerror says it is not a library", e && strstr(e, "not a shared library"));

    Dl_info info;
    CHECK("dladdr names the library and the function", dladdr((void *)lib_add, &info) && strstr(info.dli_fname, "libdltest") && info.dli_sname && strcmp(info.dli_sname, "lib_add") == 0);
    CHECK("dladdr names the datum", dladdr(counter, &info) && info.dli_sname && strcmp(info.dli_sname, "lib_counter") == 0);

    /* fork: the child has the library at the same places, with its data as it was. */
    *counter = 20;
    pid_t pid = fork();
    if (pid == 0) _exit(lib_add(*counter, 1) == 21 && lib_base(1) == 103 ? 0 : 1);
    int status = -1;
    waitpid(pid, &status, 0);
    CHECK("a forked child calls the library and sees its data", WIFEXITED(status) && WEXITSTATUS(status) == 0);
    /* posix_spawn: the child is a new program, with none of this one's libraries. */
    status = -1;
    CHECK("posix_spawn from a program with libraries loaded", posix_spawn(&pid, argv[0], 0, 0, (char *[]){argv[0], "spawned", 0}, environ) == 0
        && waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 9);
    int (*lib_fork)(void) = dlsym(h, "lib_fork");
    CHECK("fork inside the library comes back through it on both sides", lib_fork && lib_fork() == 21 && *counter == 20);
    void (*lib_call_void)(void (*)(int), int) = dlsym(h, "lib_call_void");
    volatile int jumped = setjmp(jump);
    if (jumped == 0) lib_call_void(jumper, 9);
    CHECK("longjmp out of a callback the library made", jumped == 9 && *counter == 20);

#ifdef THREADS
    tls_bump = dlsym(h, "lib_tls_bump");
    add = lib_add;
    CHECK("thread-local storage in the library", tls_bump && tls_bump() == 8);
    pthread_t t;
    void *r = 0;
    CHECK("a thread made afterwards has the library", pthread_create(&t, 0, in_thread, 0) == 0 && pthread_join(t, &r) == 0 && r == (void *)1);
    CHECK("and the first thread's storage is its own", tls_bump() == 9);

    /* dlopen while other threads run: one blocked in a system call, one making calls, one computing. */
    pthread_t tb, tc, te, td;
    void *rb = 0, *rc = 0, *re = 0, *rd = 0;
    pipe(pipefd);
    pthread_create(&tb, 0, blocked, 0);
    pthread_create(&tc, 0, calling, 0);
    pthread_create(&te, 0, computing, 0);
    usleep(50000);
    snprintf(path, sizeof path, "%s/libdllate-threads.so", dir);
    void *late = dlopen(path, RTLD_NOW);
    note();
    CHECK("dlopen while other threads run, and what it needs", late != NULL);
    int *made = late ? dlsym(late, "late_constructed") : NULL;
    CHECK("its constructor ran once", made && *made == 1);
    next_tls = dlsym(late, "next_tls_bump");
    late_tls = dlsym(late, "late_tls_bump");
    late_add = dlsym(late, "late_add");
    go = 1;
    write(pipefd[1], "x", 1);
    CHECK("a thread blocked in a call meanwhile calls it, with storage of its own", pthread_join(tb, &rb) == 0 && rb == (void *)1);
    CHECK("so does one that was making calls", pthread_join(tc, &rc) == 0 && rc == (void *)1);
    CHECK("and the first thread, with its own", uses_late());
    pthread_create(&td, 0, opener, (void *)dir);
    CHECK("dlopen from a thread other than the first, while another computes", pthread_join(td, &rd) == 0 && rd == (void *)1);
    CHECK("the one computing calls into both", pthread_join(te, &re) == 0 && re == (void *)1);
    CHECK("and so does the first thread", other_get() == 77 && other_tls() == 51);
    pid = fork();
    if (pid == 0) _exit(tls_bump() == 10 && lib_add(1, 1) == 2 ? 0 : 1);
    waitpid(pid, &status, 0);
    CHECK("a child forked by a program with threads has the library and its storage", WIFEXITED(status) && WEXITSTATUS(status) == 0);
#endif

    CHECK("dlclose", dlclose(h) == 0 && dlclose(byname) == 0);
    CHECK("dlclose of something that is not a handle fails", dlclose((void *)12345) != 0 && dlerror() != NULL);

    if (failures) { printf("dltest: %d failed\n", failures); return 1; }
    printf("dltest: all passed\n");
    return 0;
}
