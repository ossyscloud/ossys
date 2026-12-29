/* procfstest: reads /proc as a C program does, and checks it against what the system calls say.
   Needs /proc mounted. */
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/sysinfo.h>
#include <sys/wait.h>
#include <unistd.h>

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (errno %d: %s)\n", what, errno, strerror(errno)); failures++; } } while (0)

/* Reads a whole file with read(), to end of file: /proc files say their size is 0. */
static ssize_t slurp(const char *path, char *buf, size_t size) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;
    size_t used = 0;
    for (;;) {
        ssize_t n = read(fd, buf + used, size - 1 - used);
        if (n <= 0) break;
        used += (size_t)n;
    }
    close(fd);
    buf[used] = 0;
    return (ssize_t)used;
}

int main(int argc, char **argv) {
    static char text[8192];
    char link[256], buf[256];
    struct stat st;

    /* /proc/self/stat: the process itself, in proc(5)'s order. */
    CHECK("read /proc/self/stat", slurp("/proc/self/stat", text, sizeof text) > 0);
    int pid = 0, ppid = 0, pgrp = 0, session = 0;
    char state = 0;
    char *close_paren = strrchr(text, ')');
    CHECK("the name is in parentheses", sscanf(text, "%d (", &pid) == 1 && close_paren != NULL);
    CHECK("stat has state, ppid, pgrp, session after the name", close_paren && sscanf(close_paren + 1, " %c %d %d %d", &state, &ppid, &pgrp, &session) == 4);
    CHECK("stat's pid is getpid()", pid == getpid());
    CHECK("stat's ppid is getppid()", ppid == getppid());
    CHECK("stat's pgrp is getpgrp() and its session getsid()", pgrp == getpgrp() && session == getsid(0));
    CHECK("the process is running, as it reads its own stat", state == 'R' || state == 'S');
    {
        int fields = 0;
        for (char *p = close_paren + 1; *p; p++) if (*p == ' ') fields++;
        CHECK("stat has fifty-two fields", fields + 2 == 52);
    }

    /* status and cmdline. */
    CHECK("read /proc/self/status", slurp("/proc/self/status", text, sizeof text) > 0);
    int spid = 0;
    char *pidline = strstr(text, "\nPid:");
    CHECK("status has Pid", pidline && sscanf(pidline, "\nPid: %d", &spid) == 1 && spid == getpid());
    CHECK("status has the name and one thread", strstr(text, "Name:\tprocfstest\n") && strstr(text, "Threads:\t1\n"));
    ssize_t n = slurp("/proc/self/cmdline", text, sizeof text);
    size_t want = 0;
    for (int i = 0; i < argc; i++) want += strlen(argv[i]) + 1;
    CHECK("cmdline is the arguments, each ending in NUL", n == (ssize_t)want && strcmp(text, argv[0]) == 0);
    CHECK("size is 0 for a file with content", stat("/proc/self/stat", &st) == 0 && S_ISREG(st.st_mode) && st.st_size == 0);

    /* The links that this process answers for itself. */
    ssize_t len = readlink("/proc/self/exe", link, sizeof link - 1);
    if (len >= 0) link[len] = 0;
    CHECK("readlink /proc/self/exe is the program", len > 0 && len >= 11 && strcmp(link + len - 11, "/procfstest") == 0);
    CHECK("lstat /proc/self/exe is a link", lstat("/proc/self/exe", &st) == 0 && S_ISLNK(st.st_mode) && st.st_size == len);
    CHECK("stat /proc/self/exe is the program's file", stat("/proc/self/exe", &st) == 0 && S_ISREG(st.st_mode) && st.st_size > 1000);
    char cwd[256];
    len = readlink("/proc/self/cwd", link, sizeof link - 1);
    if (len >= 0) link[len] = 0;
    CHECK("readlink /proc/self/cwd is the working directory", len > 0 && getcwd(cwd, sizeof cwd) && strcmp(link, cwd) == 0);
    len = readlink("/proc/self", link, sizeof link - 1);
    if (len >= 0) link[len] = 0;
    snprintf(buf, sizeof buf, "%d", getpid());
    CHECK("readlink /proc/self is the pid", len > 0 && strcmp(link, buf) == 0);
    CHECK("readlink of an ordinary /proc file is EINVAL", readlink("/proc/self/stat", link, sizeof link) == -1 && errno == EINVAL);
    CHECK("readlink of what is not there is ENOENT", readlink("/proc/self/nothing", link, sizeof link) == -1 && errno == ENOENT);

    /* /proc/self/fd: this process's descriptors. */
    int file = open("/proc/uptime", O_RDONLY);
    DIR *d = opendir("/proc/self/fd");
    CHECK("opendir /proc/self/fd", d != NULL);
    int seen[64] = {0}, count = 0;
    struct dirent *e;
    while (d && (e = readdir(d))) {
        if (e->d_name[0] == '.') continue;
        int fd = atoi(e->d_name);
        if (fd >= 0 && fd < 64) seen[fd] = 1;
        count++;
    }
    CHECK("it lists 0, 1 and 2", seen[0] && seen[1] && seen[2]);
    CHECK("it lists the open file and the directory itself", file >= 0 && file < 64 && seen[file] && d && dirfd(d) < 64 && seen[dirfd(d)]);
    CHECK("it lists no more than the open ones", count >= 5 && count < 64);
    if (d) closedir(d);
    snprintf(buf, sizeof buf, "/proc/self/fd/%d", file);
    len = readlink(buf, link, sizeof link - 1);
    if (len >= 0) link[len] = 0;
    CHECK("readlink /proc/self/fd/N is the path it was opened by", len > 0 && strcmp(link, "/proc/uptime") == 0);
    int again = open(buf, O_RDONLY);
    CHECK("open /proc/self/fd/N gives another descriptor on it", again >= 0 && again != file && read(again, text, sizeof text) > 0);
    CHECK("stat /proc/self/fd/N follows to the file", stat(buf, &st) == 0 && S_ISREG(st.st_mode));
    if (again >= 0) close(again);
    close(file);
    snprintf(buf, sizeof buf, "/proc/self/fd/%d", file);
    CHECK("a closed descriptor is not there", readlink(buf, link, sizeof link) == -1 && errno == ENOENT);
    int fds[2];
    CHECK("a pipe", pipe(fds) == 0);
    snprintf(buf, sizeof buf, "/proc/self/fd/%d", fds[0]);
    len = readlink(buf, link, sizeof link - 1);
    if (len >= 0) link[len] = 0;
    CHECK("a pipe's link says so", len > 5 && strncmp(link, "pipe:[", 6) == 0);
    int dup_of_pipe = open(buf, O_RDONLY);
    CHECK("opening it gives the pipe's own end", dup_of_pipe >= 0 && write(fds[1], "x", 1) == 1 && read(dup_of_pipe, buf, 1) == 1 && buf[0] == 'x');
    close(dup_of_pipe);
    if (isatty(0)) {
        const char *tty = ttyname(0);
        CHECK("ttyname of the terminal is its name in /dev", tty != NULL && strcmp(tty, "/dev/console") == 0);
    }

    /* The system's files. */
    /* /proc/uptime is read between two sysinfo calls and must lie between what they say (to a second
       of rounding): a stall between the reads, as a loaded browser may make, cannot fail it. */
    double up = 0, idle = 0;
    struct sysinfo before, si;
    CHECK("sysinfo", sysinfo(&before) == 0);
    CHECK("/proc/uptime", slurp("/proc/uptime", text, sizeof text) > 0 && sscanf(text, "%lf %lf", &up, &idle) == 2 && up >= 0 && idle >= 0);
    sysinfo(&si);
    CHECK("uptime agrees with sysinfo", (long)before.uptime <= (long)up + 1 && (long)up <= (long)si.uptime + 1);
    double l1, l5, l15;
    int running = 0, total = 0, last = 0;
    CHECK("/proc/loadavg", slurp("/proc/loadavg", text, sizeof text) > 0 && sscanf(text, "%lf %lf %lf %d/%d %d", &l1, &l5, &l15, &running, &total, &last) == 6);
    CHECK("loadavg's last pid is at least ours", last >= getpid() && total >= 1 && running >= 0);
    unsigned long mem_total = 0, mem_free = 0;
    CHECK("/proc/meminfo", slurp("/proc/meminfo", text, sizeof text) > 0);
    char *p = strstr(text, "MemTotal:");
    CHECK("MemTotal", p && sscanf(p, "MemTotal: %lu kB", &mem_total) == 1);
    p = strstr(text, "MemFree:");
    CHECK("MemFree", p && sscanf(p, "MemFree: %lu kB", &mem_free) == 1);
    CHECK("meminfo's total is sysinfo's", mem_total == (unsigned long)si.totalram * si.mem_unit / 1024);
    unsigned long shmem = 0;
    p = strstr(text, "Shmem:");
    CHECK("Shmem", p && sscanf(p, "Shmem: %lu kB", &shmem) == 1);
    /* Free and shared memory as meminfo says them are sysinfo's. Other processes start and end
       meanwhile, so meminfo is read between two sysinfo calls and must lie between what they say
       (to the kB rounding, and 1 MiB of slack); a few tries, so that only a real disagreement fails. */
    int agrees = 0;
    for (int try = 0; try < 5 && !agrees; try++) {
        struct sysinfo a, b;
        unsigned long f = 0, sh = 0;
        if (sysinfo(&a) || slurp("/proc/meminfo", text, sizeof text) <= 0 || sysinfo(&b)) break;
        char *q = strstr(text, "MemFree:"), *r = strstr(text, "Shmem:");
        if (!q || !r || sscanf(q, "MemFree: %lu kB", &f) != 1 || sscanf(r, "Shmem: %lu kB", &sh) != 1) break;
        unsigned long fa = a.freeram / 1024, fb = b.freeram / 1024, sa = a.sharedram / 1024, sb = b.sharedram / 1024;
        agrees = f + 1024 >= (fa < fb ? fa : fb) && f <= (fa > fb ? fa : fb) + 1024 && sh + 1024 >= (sa < sb ? sa : sb) && sh <= (sa > sb ? sa : sb) + 1024;
    }
    CHECK("meminfo's free and shared are sysinfo's", mem_free <= mem_total && agrees);
    CHECK("/proc/cpuinfo has a processor", slurp("/proc/cpuinfo", text, sizeof text) > 0 && strstr(text, "processor\t: 0\n") != NULL);
    CHECK("/proc/version", slurp("/proc/version", text, sizeof text) > 0 && strncmp(text, "OSSys version ", 14) == 0);
    CHECK("/proc/mounts lists /proc", slurp("/proc/mounts", text, sizeof text) > 0 && strstr(text, " /proc proc ") != NULL);
    CHECK("/proc/self/mountinfo has major:minor", slurp("/proc/self/mountinfo", text, sizeof text) > 0 && strstr(text, " - proc proc ") != NULL);

    /* It is read-only, and has its own kind of filing system. */
    CHECK("/proc cannot be written to", open("/proc/uptime", O_WRONLY) == -1 && errno == EACCES);
    CHECK("nor can files be made in it", mkdir("/proc/x", 0755) == -1 && (errno == EROFS || errno == EACCES));
    struct statfs sf;
    CHECK("statfs /proc is PROC_SUPER_MAGIC", statfs("/proc", &sf) == 0 && sf.f_type == 0x9fa0 && sf.f_blocks == 0);
    CHECK("stat /proc is a directory with its own device", stat("/proc", &st) == 0 && S_ISDIR(st.st_mode) && stat("/", &st) == 0 && ({ struct stat ps; stat("/proc", &ps); ps.st_dev != st.st_dev; }));

    /* Another process: its parent is us, and when it ends it is gone. */
    int sync_pipe[2];
    CHECK("another pipe", pipe(sync_pipe) == 0);
    pid_t child = fork();
    if (child == 0) {
        char c;
        close(sync_pipe[1]);
        (void)!read(sync_pipe[0], &c, 1);
        _exit(0);
    }
    close(sync_pipe[0]);
    snprintf(buf, sizeof buf, "/proc/%d/stat", (int)child);
    int cpid = 0, cppid = 0;
    CHECK("a child is in /proc", slurp(buf, text, sizeof text) > 0 && sscanf(text, "%d (", &cpid) == 1 && cpid == child);
    char *cp = strrchr(text, ')');
    CHECK("its ppid is us", cp && sscanf(cp + 1, " %c %d", &state, &cppid) == 2 && cppid == getpid());
    snprintf(buf, sizeof buf, "/proc/%d", (int)child);
    DIR *procs = opendir("/proc");
    int found = 0;
    while (procs && (e = readdir(procs))) if (atoi(e->d_name) == child) found = 1;
    if (procs) closedir(procs);
    CHECK("it is listed in /proc", found);
    (void)!write(sync_pipe[1], "x", 1);
    int status;
    CHECK("it ends", waitpid(child, &status, 0) == child);
    snprintf(buf, sizeof buf, "/proc/%d/stat", (int)child);
    CHECK("then it is gone", open(buf, O_RDONLY) == -1 && errno == ENOENT);

    /* An orphan: its parent ends while it waits. It has the signal it asked for, and getppid, stat and status agree on 1. */
    int ready[2], told[2];
    CHECK("two pipes", pipe(ready) == 0 && pipe(told) == 0);
    fflush(stdout);
    pid_t middle = fork();
    if (middle == 0) {
        pid_t before = getpid();
        if (fork() == 0) {
            sigset_t set;
            siginfo_t info = {0};
            struct timespec limit = {10, 0};
            int asked = 0, reaper = 7, said = 0;
            sigemptyset(&set);
            sigaddset(&set, SIGUSR1);
            sigprocmask(SIG_BLOCK, &set, NULL);
            prctl(PR_SET_PDEATHSIG, SIGUSR1);
            prctl(PR_GET_PDEATHSIG, &asked);
            prctl(PR_GET_CHILD_SUBREAPER, &reaper);
            int ok = getppid() == before && asked == SIGUSR1 && reaper == 0 && prctl(PR_SET_CHILD_SUBREAPER, 1) == -1 && errno == EINVAL;
            (void)!write(ready[1], "r", 1);
            int sig = sigtimedwait(&set, &info, &limit);
            slurp("/proc/self/stat", text, sizeof text);
            char *after = strrchr(text, ')');
            ok = ok && after && sscanf(after + 1, " %c %d", &state, &said) == 2;
            slurp("/proc/self/status", text, sizeof text);
            dprintf(told[1], "%d %d %d %d %d", ok, sig == SIGUSR1 && info.si_pid == before, getppid(), said, strstr(text, "\nPPid:\t1\n") != NULL);
            _exit(0);
        }
        (void)!read(ready[0], buf, 1);
        _exit(0);
    }
    close(told[1]);
    waitpid(middle, &status, 0);
    ssize_t heard = read(told[0], buf, sizeof buf - 1);
    buf[heard > 0 ? heard : 0] = 0;
    CHECK("an orphan has PR_SET_PDEATHSIG's signal, and its parent is 1 to getppid, stat and status", strcmp(buf, "1 1 1 1 1") == 0);
    if (strcmp(buf, "1 1 1 1 1")) printf("     (%s)\n", buf);

    printf("%s\n", failures ? "procfstest: FAILED" : "procfstest: all passed");
    return failures ? 1 : 0;
}
