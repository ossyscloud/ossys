/* spawntest: posix_spawn, posix_spawnp, system, popen and wordexp in the POSIX personality.
   Needs /bin/sh, and coreutils' true, false, echo, cat and pwd in /bin. Its argument is a
   scratch directory. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <wordexp.h>

extern char **environ;
static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (errno %d: %s)\n", what, errno, strerror(errno)); failures++; } fflush(stdout); } while (0)

static int status_of(pid_t pid) {
    int st = -1;
    while (waitpid(pid, &st, 0) < 0 && errno == EINTR);
    return st;
}

static int spawn_status(const char *path, char *const argv[], const posix_spawn_file_actions_t *fa, const posix_spawnattr_t *at) {
    pid_t pid;
    int r = posix_spawn(&pid, path, fa, at, argv, environ);
    if (r) { errno = r; return -1; }
    return status_of(pid);
}

static char *slurp(const char *path, char *buf, size_t max) {
    int fd = open(path, O_RDONLY);
    ssize_t n = fd < 0 ? -1 : read(fd, buf, max - 1);
    if (fd >= 0) close(fd);
    buf[n < 0 ? 0 : n] = 0;
    return buf;
}

int main(int argc, char **argv) {
    char buf[512], path[256];
    if (argc < 2) return 2;
    const char *dir = argv[1];
    pid_t pid;
    int st, r;

    /* posix_spawn itself. */
    st = spawn_status("/bin/true", (char *[]){"true", 0}, 0, 0);
    CHECK("posix_spawn runs a program", WIFEXITED(st) && WEXITSTATUS(st) == 0);
    st = spawn_status("/bin/false", (char *[]){"false", 0}, 0, 0);
    CHECK("its exit status comes back", WIFEXITED(st) && WEXITSTATUS(st) == 1);
    r = posix_spawn(&pid, "/bin/no-such-program", 0, 0, (char *[]){"x", 0}, environ);
    CHECK("an exec failure is the return value (ENOENT), not a child exiting 127", r == ENOENT);
    snprintf(path, sizeof path, "%s/plain", dir);
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    write(fd, "#!/bin/sh\necho no\n", 18);
    close(fd);
    r = posix_spawn(&pid, path, 0, 0, (char *[]){"plain", 0}, environ);
    CHECK("a file without the execute bit is EACCES", r == EACCES);
    r = posix_spawnp(&pid, "true", 0, 0, (char *[]){"true", 0}, environ);
    CHECK("posix_spawnp searches PATH", r == 0 && (st = status_of(pid), WIFEXITED(st) && WEXITSTATUS(st) == 0));
    r = posix_spawnp(&pid, "no-such-program-anywhere", 0, 0, (char *[]){"x", 0}, environ);
    CHECK("posix_spawnp: ENOENT for a name not on PATH", r == ENOENT);

    /* File actions: open, dup2 (a pipe), close, chdir. */
    posix_spawn_file_actions_t fa;
    snprintf(path, sizeof path, "%s/out.txt", dir);
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addopen(&fa, 1, path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    st = spawn_status("/bin/echo", (char *[]){"echo", "to a file", 0}, &fa, 0);
    posix_spawn_file_actions_destroy(&fa);
    CHECK("addopen: standard output to a file", WIFEXITED(st) && WEXITSTATUS(st) == 0 && strcmp(slurp(path, buf, sizeof buf), "to a file\n") == 0);

    int p[2];
    pipe(p);
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, p[1], 1);
    posix_spawn_file_actions_addclose(&fa, p[0]);
    posix_spawn_file_actions_addclose(&fa, p[1]);
    r = posix_spawn(&pid, "/bin/echo", &fa, 0, (char *[]){"echo", "through a pipe", 0}, environ);
    posix_spawn_file_actions_destroy(&fa);
    close(p[1]);
    size_t have = 0;
    for (ssize_t n; (n = read(p[0], buf + have, sizeof buf - 1 - have)) > 0;) have += (size_t)n;
    buf[have] = 0;
    close(p[0]);
    st = status_of(pid);
    CHECK("adddup2 and addclose: standard output to a pipe", r == 0 && strcmp(buf, "through a pipe\n") == 0 && WIFEXITED(st));

    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addchdir_np(&fa, dir);
    snprintf(path, sizeof path, "%s/pwd.txt", dir);
    posix_spawn_file_actions_addopen(&fa, 1, "pwd.txt", O_WRONLY | O_CREAT | O_TRUNC, 0644);
    st = spawn_status("/bin/pwd", (char *[]){"pwd", 0}, &fa, 0);
    posix_spawn_file_actions_destroy(&fa);
    snprintf(buf, sizeof buf, "%s\n", dir);
    char got[256];
    CHECK("addchdir: the child starts in another directory (and opens relative to it)", WIFEXITED(st) && strcmp(slurp(path, got, sizeof got), buf) == 0);

    int dfd = open(dir, O_RDONLY | O_DIRECTORY);
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addfchdir_np(&fa, dfd);
    posix_spawn_file_actions_addopen(&fa, 1, "pwd.txt", O_WRONLY | O_CREAT | O_TRUNC, 0644);
    unlink(path);
    st = spawn_status("/bin/pwd", (char *[]){"pwd", 0}, &fa, 0);
    posix_spawn_file_actions_destroy(&fa);
    close(dfd);
    CHECK("addfchdir: likewise, from a descriptor", WIFEXITED(st) && strcmp(slurp(path, got, sizeof got), buf) == 0);

    /* The same with whole paths (which the system does itself, with no fork). */
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addchdir_np(&fa, dir);
    posix_spawn_file_actions_addopen(&fa, 1, path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    unlink(path);
    st = spawn_status("/bin/pwd", (char *[]){"pwd", 0}, &fa, 0);
    posix_spawn_file_actions_destroy(&fa);
    CHECK("addchdir, with whole paths for the rest", WIFEXITED(st) && strcmp(slurp(path, got, sizeof got), buf) == 0);

    /* What a child is handed without being asked: the working directory, and every descriptor
       that is not close-on-exec, under its own number. */
    char here[256];
    getcwd(here, sizeof here);
    chdir(dir);
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addopen(&fa, 1, path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    st = spawn_status("/bin/pwd", (char *[]){"pwd", 0}, &fa, 0);
    posix_spawn_file_actions_destroy(&fa);
    chdir(here);
    CHECK("the child starts in the caller's working directory", WIFEXITED(st) && strcmp(slurp(path, got, sizeof got), buf) == 0);

    pipe(p);
    int kept = fcntl(p[1], F_DUPFD, 7), hidden = fcntl(p[1], F_DUPFD_CLOEXEC, 7);
    close(p[1]);
    char script[160];
    snprintf(script, sizeof script, "echo kept >&%d; (echo hidden >&%d) 2>/dev/null || echo closed >&%d", kept, hidden, kept);
    CHECK("(two descriptors below 10 to try it with)", kept > 2 && hidden > 2 && kept < 10 && hidden < 10);
    st = spawn_status("/bin/sh", (char *[]){"sh", "-c", script, 0}, 0, 0);
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, hidden, hidden);
    posix_spawn_file_actions_addclose(&fa, kept);
    snprintf(script, sizeof script, "echo shown >&%d; (echo kept >&%d) 2>/dev/null || echo gone >&%d", hidden, kept, hidden);
    int st2 = spawn_status("/bin/sh", (char *[]){"sh", "-c", script, 0}, &fa, 0);
    posix_spawn_file_actions_destroy(&fa);
    close(kept);
    close(hidden);
    have = 0;
    for (ssize_t n; (n = read(p[0], buf + have, sizeof buf - 1 - have)) > 0;) have += (size_t)n;
    buf[have] = 0;
    close(p[0]);
    CHECK("an open descriptor is inherited under its number; a close-on-exec one is not", WIFEXITED(st) && strncmp(buf, "kept\nclosed\n", 12) == 0);
    CHECK("adddup2 of a descriptor onto itself keeps it across the exec; addclose takes one away", WIFEXITED(st2) && strcmp(buf + 12, "shown\ngone\n") == 0);

    /* A script: its "#!" line is followed, by posix_spawn and along PATH by posix_spawnp. */
    snprintf(path, sizeof path, "%s/a-script", dir);
    fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0755);
    write(fd, "#!/bin/sh\nexit $1\n", 18);
    close(fd);
    st = spawn_status(path, (char *[]){"a-script", "9", 0}, 0, 0);
    CHECK("posix_spawn runs a script by its interpreter", WIFEXITED(st) && WEXITSTATUS(st) == 9);
    char *old_path = strdup(getenv("PATH") ? getenv("PATH") : "");
    snprintf(buf, sizeof buf, "/no/such/place:%s:%s", dir, old_path);
    setenv("PATH", buf, 1);
    r = posix_spawnp(&pid, "a-script", 0, 0, (char *[]){"a-script", "8", 0}, environ);
    setenv("PATH", old_path, 1);
    free(old_path);
    CHECK("posix_spawnp finds it along PATH, past a directory that is not there", r == 0 && (st = status_of(pid), WIFEXITED(st) && WEXITSTATUS(st) == 8));

    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addopen(&fa, 1, "/no/such/dir/file", O_WRONLY | O_CREAT, 0644);
    r = posix_spawn(&pid, "/bin/true", &fa, 0, (char *[]){"true", 0}, environ);
    posix_spawn_file_actions_destroy(&fa);
    CHECK("a failing file action is reported as the error (ENOENT)", r == ENOENT);

    /* Attributes. */
    posix_spawnattr_t at;
    sigset_t set;
    posix_spawnattr_init(&at);
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    posix_spawnattr_setsigmask(&at, &set);
    posix_spawnattr_setflags(&at, POSIX_SPAWN_SETSIGMASK);
    st = spawn_status("/bin/sh", (char *[]){"sh", "-c", "kill -USR1 $$; exit 5", 0}, 0, &at);
    posix_spawnattr_destroy(&at);
    CHECK("SETSIGMASK: the child starts with SIGUSR1 blocked", WIFEXITED(st) && WEXITSTATUS(st) == 5);

    signal(SIGTERM, SIG_IGN);
    st = spawn_status("/bin/sh", (char *[]){"sh", "-c", "kill -TERM $$; exit 6", 0}, 0, 0);
    CHECK("an ignored signal stays ignored in the child", WIFEXITED(st) && WEXITSTATUS(st) == 6);
    posix_spawnattr_init(&at);
    sigemptyset(&set);
    sigaddset(&set, SIGTERM);
    posix_spawnattr_setsigdefault(&at, &set);
    posix_spawnattr_setflags(&at, POSIX_SPAWN_SETSIGDEF);
    st = spawn_status("/bin/sh", (char *[]){"sh", "-c", "kill -TERM $$; exit 6", 0}, 0, &at);
    posix_spawnattr_destroy(&at);
    signal(SIGTERM, SIG_DFL);
    CHECK("SETSIGDEF: it is put back to the default", WIFSIGNALED(st) && WTERMSIG(st) == SIGTERM);

    /* A process group and a session: the child waits on a pipe while the parent looks. */
    for (int which = 0; which < 2; which++) {
        pipe(p);
        posix_spawn_file_actions_init(&fa);
        posix_spawn_file_actions_adddup2(&fa, p[0], 0);
        posix_spawn_file_actions_addclose(&fa, p[1]);
        posix_spawnattr_init(&at);
        posix_spawnattr_setpgroup(&at, 0);
        posix_spawnattr_setflags(&at, which ? POSIX_SPAWN_SETSID : POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_RESETIDS);
        r = posix_spawn(&pid, "/bin/cat", &fa, &at, (char *[]){"cat", 0}, environ);
        posix_spawn_file_actions_destroy(&fa);
        posix_spawnattr_destroy(&at);
        close(p[0]);
        int ok = r == 0 && (which ? getsid(pid) == pid : getpgid(pid) == pid) && getpgid(pid) != getpgrp();
        close(p[1]);
        st = status_of(pid);
        CHECK(which ? "SETSID: the child leads a new session" : "SETPGROUP (and RESETIDS): the child leads a new process group", ok && WIFEXITED(st));
    }

    /* system() and popen(), which stand on posix_spawn. */
    CHECK("system(NULL) says there is a shell", system(NULL) != 0);
    st = system("true");
    CHECK("system(\"true\") is 0", st == 0);
    st = system("exit 3");
    CHECK("system(\"exit 3\") gives status 3", WIFEXITED(st) && WEXITSTATUS(st) == 3);
    snprintf(buf, sizeof buf, "echo from the shell > %s/sys.txt", dir);
    st = system(buf);
    snprintf(path, sizeof path, "%s/sys.txt", dir);
    CHECK("system() runs a shell command line", st == 0 && strcmp(slurp(path, got, sizeof got), "from the shell\n") == 0);

    FILE *f = popen("echo one; echo two", "r");
    char line[64] = "";
    size_t got_n = f ? fread(line, 1, sizeof line - 1, f) : 0;
    line[got_n] = 0;
    st = f ? pclose(f) : -1;
    CHECK("popen(\"r\") reads what the command writes, pclose its status", f && strcmp(line, "one\ntwo\n") == 0 && WIFEXITED(st) && WEXITSTATUS(st) == 0);
    snprintf(buf, sizeof buf, "cat > %s/popen.txt; exit 4", dir);
    f = popen(buf, "w");
    if (f) fputs("written by popen\n", f);
    st = f ? pclose(f) : -1;
    snprintf(path, sizeof path, "%s/popen.txt", dir);
    CHECK("popen(\"w\") feeds the command; pclose gives exit 4", f && WIFEXITED(st) && WEXITSTATUS(st) == 4 && strcmp(slurp(path, got, sizeof got), "written by popen\n") == 0);

    /* wordexp runs the shell itself (by fork and exec). */
    wordexp_t we;
    setenv("SPAWNTEST", "two words", 1);
    r = wordexp("one $SPAWNTEST 'three four' \"$SPAWNTEST\"", &we, 0);
    CHECK("wordexp expands and splits", r == 0 && we.we_wordc == 5 && strcmp(we.we_wordv[0], "one") == 0 && strcmp(we.we_wordv[3], "three four") == 0 && strcmp(we.we_wordv[4], "two words") == 0);
    if (r == 0) wordfree(&we);

    /* An application's !Run is given its directory as APP in place of the one it inherited; a !Run elsewhere is not. */
    char *const app_env[] = { "APP=/inherited", "PATH=/bin", 0 };
    const char *places[] = { "!App", "NotApp" }, *expect[] = { "", "/inherited" };
    for (int i = 0; i < 2; i++) {
        char run[256], want[256];
        snprintf(path, sizeof path, "%s/%s", dir, places[i]);
        mkdir(path, 0755);
        snprintf(run, sizeof run, "%s/!Run", path);
        fd = open(run, O_WRONLY | O_CREAT | O_TRUNC, 0755);
        write(fd, "#!/bin/sh\nprintf %s \"$APP\"\n", 27);
        close(fd);
        snprintf(buf, sizeof buf, "%s/app.txt", dir);
        posix_spawn_file_actions_init(&fa);
        posix_spawn_file_actions_addopen(&fa, 1, buf, O_WRONLY | O_CREAT | O_TRUNC, 0644);
        r = posix_spawn(&pid, run, &fa, 0, (char *[]){"!Run", 0}, app_env);
        posix_spawn_file_actions_destroy(&fa);
        st = r == 0 ? status_of(pid) : -1;
        snprintf(want, sizeof want, "%s", i == 0 ? path : expect[i]);
        CHECK(i == 0 ? "posix_spawn of an application's !Run sets APP to its directory" : "posix_spawn of a !Run outside an application leaves APP alone",
              r == 0 && WIFEXITED(st) && strcmp(slurp(buf, got, sizeof got), want) == 0);
    }

    /* How long a posix_spawn of a program that does nothing takes, for the record. */
    struct timespec t0, t1;
    clock_gettime(CLOCK_MONOTONIC, &t0);
    for (int i = 0; i < 5; i++) spawn_status("/bin/true", (char *[]){"true", 0}, 0, 0);
    clock_gettime(CLOCK_MONOTONIC, &t1);
    printf("info posix_spawn+wait of true: %.1f ms each\n", ((t1.tv_sec - t0.tv_sec) * 1e3 + (t1.tv_nsec - t0.tv_nsec) / 1e6) / 5);

    printf(failures ? "spawntest: %d failed\n" : "spawntest: all passed\n", failures);
    return failures ? 1 : 0;
}
