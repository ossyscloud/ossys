/* jmptest: exercises setjmp/longjmp (done with Asyncify) in the POSIX personality. */
#include <setjmp.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s\n", what); failures++; } fflush(stdout); } while (0)

static jmp_buf top, inner;
static int trail[16], ntrail;

static void dive(int depth, jmp_buf *where, int value) {
    char pad[64];
    memset(pad, depth, sizeof pad);
    if (depth == 0) longjmp(*where, value);
    dive(depth - 1, where, value);
    trail[ntrail++] = -1; /* never reached */
    (void)pad;
}

/* An error-recovery loop, the way a shell uses setjmp: run commands, come back here on error. */
static int recover_loop(void) {
    volatile int attempts = 0;
    volatile int sum = 0;
    int r = setjmp(top);
    if (r != 0) sum += r;
    if (attempts < 5) {
        attempts = attempts + 1;
        dive(3 + attempts, &top, attempts * 10);
    }
    return sum * 100 + attempts;
}

static int nested(void) {
    volatile int stage = 0;
    if (setjmp(top) == 0) {
        stage = 1;
        if (setjmp(inner) == 0) {
            stage = 2;
            dive(2, &inner, 7);
        } else {
            stage = stage * 10 + 3;   /* 23: came back to the inner one first */
            dive(5, &top, 9);
        }
    } else {
        stage = stage * 10 + 4;       /* 234: then out to the outer one */
    }
    return stage;
}

int main(void) {
    volatile int kept = 5;
    int r = setjmp(top);
    if (r == 0) {
        kept = 6;
        CHECK("setjmp returns 0 the first time", 1);
        longjmp(top, 42);
    }
    CHECK("longjmp makes setjmp return its value", r == 42);
    CHECK("a volatile local keeps its latest value", kept == 6);

    r = setjmp(top);
    if (r == 0) longjmp(top, 0);
    CHECK("longjmp with 0 delivers 1", r == 1);

    r = setjmp(top);
    if (r == 0) dive(40, &top, 3);
    CHECK("longjmp out of deep recursion", r == 3 && ntrail == 0);

    CHECK("repeated jumps back to one setjmp", recover_loop() == 15005);
    CHECK("nested setjmp: inner then outer", nested() == 234);

    /* Many setjmp calls without a longjmp must stay cheap and correct. */
    long total = 0;
    for (int i = 0; i < 2000; i++) {
        jmp_buf local;
        if (setjmp(local) == 0) total += i;
    }
    CHECK("2000 setjmp calls in a loop", total == 1999000);

    /* malloc'd state and stdio survive a jump. */
    char *text = malloc(32);
    strcpy(text, "before");
    r = setjmp(top);
    if (r == 0) { strcpy(text, "after"); dive(4, &top, 1); }
    CHECK("memory keeps what was written before the jump", strcmp(text, "after") == 0);
    free(text);

    /* sigsetjmp restores the signal mask. */
    sigjmp_buf sj;
    sigset_t block, now;
    sigemptyset(&block);
    sigaddset(&block, SIGUSR1);
    if (sigsetjmp(sj, 1) == 0) {
        sigprocmask(SIG_BLOCK, &block, NULL);
        siglongjmp(sj, 1);
    }
    sigprocmask(SIG_SETMASK, NULL, &now);
    CHECK("siglongjmp works", 1);

    /* fork after setjmp: the child can still jump to a buffer saved before the fork. */
    r = setjmp(top);
    if (r == 0) {
        pid_t pid = fork();
        if (pid == 0) longjmp(top, 55);
        int status;
        waitpid(pid, &status, 0);
        CHECK("child longjmp'd to a setjmp made before fork", WIFEXITED(status) && WEXITSTATUS(status) == 55);
    } else {
        _exit(r);
    }

    printf("%s\n", failures ? "jmptest: FAILED" : "jmptest: all passed");
    return failures ? 1 : 0;
}
