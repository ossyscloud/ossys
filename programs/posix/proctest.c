/* proctest: exercises fork, wait, pipes, dup2 and exec in the POSIX personality.
   Its argument is the path of a program to exec that prints "Hello from OSSys!". */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (errno %d: %s)\n", what, errno, strerror(errno)); failures++; } fflush(stdout); } while (0)

static int counter = 1;

/* fork from a few frames down, so there is a real stack to save and restore */
static pid_t deep_fork(int depth, int *marker) {
    int local = depth * 10;
    if (depth == 0) return fork();
    pid_t p = deep_fork(depth - 1, marker);
    *marker += local;
    return p;
}

static ssize_t read_all(int fd, char *buf, size_t max) {
    size_t got = 0;
    for (;;) {
        ssize_t n = read(fd, buf + got, max - got - 1);
        if (n <= 0) break;
        got += (size_t)n;
    }
    buf[got] = 0;
    return (ssize_t)got;
}

int main(int argc, char **argv) {
    char buf[512];
    int status, fds[2], marker = 0;
    if (argc < 2) return 2;

    /* 1. fork: both sides continue, with separate memory. */
    CHECK("pipe", pipe(fds) == 0);
    fflush(stdout);
    pid_t pid = deep_fork(4, &marker);
    if (pid == 0) {
        counter += 100;
        close(fds[0]);
        dprintf(fds[1], "child pid=%d ppid=%d counter=%d marker=%d", (int)getpid(), (int)getppid(), counter, marker);
        _exit(7);
    }
    CHECK("fork returns the child's pid to the parent", pid > 0);
    close(fds[1]);
    read_all(fds[0], buf, sizeof buf);
    close(fds[0]);
    char expect[128];
    snprintf(expect, sizeof expect, "child pid=%d ppid=%d counter=101 marker=100", (int)pid, (int)getpid());
    CHECK("child ran with its own copy of memory and the saved stack", strcmp(buf, expect) == 0);
    CHECK("parent's memory is untouched", counter == 1 && marker == 100);
    CHECK("waitpid returns the child", waitpid(pid, &status, 0) == pid);
    CHECK("exit status", WIFEXITED(status) && WEXITSTATUS(status) == 7);
    CHECK("no more children", waitpid(-1, &status, 0) == -1 && errno == ECHILD);

    /* 2. fork + exec, with the child's output captured through a pipe on its stdout. */
    CHECK("pipe", pipe(fds) == 0);
    pid = fork();
    if (pid == 0) {
        close(fds[0]);
        dup2(fds[1], STDOUT_FILENO);
        close(fds[1]);
        char *args[] = { argv[1], "from", "exec", NULL };
        execv(argv[1], args);
        _exit(127);
    }
    close(fds[1]);
    read_all(fds[0], buf, sizeof buf);
    close(fds[0]);
    CHECK("exec'd program wrote through the inherited pipe", strcmp(buf, "Hello from OSSys!\n  arg 1: from\n  arg 2: exec\n") == 0);
    CHECK("waitpid after exec", waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 0);

    /* 3. exec of something that is not there. */
    pid = fork();
    if (pid == 0) {
        execl("/no/such/program", "x", (char *)NULL);
        _exit(errno == ENOENT ? 44 : 45);
    }
    CHECK("failed exec returns ENOENT in the child", waitpid(pid, &status, 0) == pid && WEXITSTATUS(status) == 44);

    /* 4. a pipeline of two children: writer | upper-caser. */
    int a[2], b[2];
    CHECK("pipes", pipe(a) == 0 && pipe(b) == 0);
    pid_t w = fork();
    if (w == 0) {
        close(a[0]); close(b[0]); close(b[1]);
        for (int i = 0; i < 2000; i++) dprintf(a[1], "line %d\n", i);
        _exit(0);
    }
    pid_t u = fork();
    if (u == 0) {
        close(a[1]); close(b[0]);
        char c;
        while (read(a[0], &c, 1) == 1) { if (c >= 'a' && c <= 'z') c -= 32; write(b[1], &c, 1); }
        _exit(0);
    }
    close(a[0]); close(a[1]); close(b[1]);
    long total = 0, lines = 0;
    ssize_t n;
    char tail[11] = "";
    while ((n = read(b[0], buf, sizeof buf - 1)) > 0) {
        total += n;
        for (ssize_t i = 0; i < n; i++) {
            if (buf[i] == '\n') lines++;
            memmove(tail, tail + 1, 9);   /* keep the last ten bytes seen */
            tail[9] = buf[i];
        }
    }
    int last_ok = strcmp(tail, "LINE 1999\n") == 0;
    CHECK("pipeline carried every line, more than a pipe holds", lines == 2000 && total == 18890 && last_ok);
    CHECK("both pipeline children exited", wait(&status) > 0 && wait(&status) > 0 && wait(&status) == -1);

    /* 5. WNOHANG and a child that outlives a check. */
    CHECK("pipe", pipe(fds) == 0);
    pid = fork();
    if (pid == 0) { close(fds[1]); read(fds[0], buf, 1); _exit(3); }
    close(fds[0]);
    CHECK("WNOHANG returns 0 while the child runs", waitpid(pid, &status, WNOHANG) == 0);
    close(fds[1]);
    CHECK("then the child is reaped", waitpid(pid, &status, 0) == pid && WEXITSTATUS(status) == 3);

    printf("%s\n", failures ? "proctest: FAILED" : "proctest: all passed");
    return failures ? 1 : 0;
}
