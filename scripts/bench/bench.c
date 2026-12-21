/* bench: the small measurements of the performance baseline, made inside OSSys by a program that
   times itself. Each mode prints one line of "name value unit" pairs for bench.ts to read.
     bench calls <n>               ns per call: getppid (answered in the process), getpgid and getsid (a call
                                   to the kernel), clock_gettime
     bench io <dir> <bytes> <size> write then read <bytes> in blocks of <size>: MB/s each
     bench files <dir> <n>         create, stat, open+close, readdir and unlink <n> files: rates
     bench pipe <n>                n round trips of one byte between two processes
     bench fork <n>                fork + wait of a child that exits at once
     bench spawn <n> <program>     fork + exec + wait of <program>
     bench posix_spawn <n> <program>  posix_spawn + wait of <program> (musl's, on fork and exec)
     bench poll <n>                latency of poll() on two pipes, the second made ready at a random moment; then on
                                   one pipe, and on 64 (63 that stay idle) */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; } /* ms */
static long long ns_now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000000000LL + t.tv_nsec; }
static int cmp(const void *a, const void *b) { long long x = *(const long long *)a, y = *(const long long *)b; return x < y ? -1 : x > y; }

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (argc < 3) return 2;
  const char *mode = argv[1];
  if (!strcmp(mode, "calls")) {
    long n = atol(argv[2]); double t = now(); for (long i = 0; i < n; i++) getppid(); double a = (now() - t) / n * 1e6;
    t = now(); for (long i = 0; i < n; i++) getpgid(0); double b = (now() - t) / n * 1e6;
    t = now(); for (long i = 0; i < n; i++) getsid(0); double c = (now() - t) / n * 1e6;
    struct timespec ts; t = now(); for (long i = 0; i < n; i++) clock_gettime(CLOCK_MONOTONIC, &ts); double d = (now() - t) / n * 1e6;
    printf("getppid_ns %.0f getpgid_ns %.0f getsid_ns %.0f clock_gettime_ns %.0f\n", a, b, c, d);
  } else if (!strcmp(mode, "io")) {
    char path[300]; snprintf(path, sizeof path, "%s/bench.dat", argv[2]); long total = atol(argv[3]), size = atol(argv[4]); char *buf = malloc(size); memset(buf, 'x', size);
    int fd = open(path, O_CREAT | O_TRUNC | O_RDWR, 0644); double t = now(); for (long done = 0; done < total; done += size) if (write(fd, buf, size) != size) { printf("write failed at %ld of %ld: %s\n", done, total, strerror(errno)); return 1; } double w = now() - t;
    lseek(fd, 0, SEEK_SET); t = now(); long got = 0; ssize_t r; while ((r = read(fd, buf, size)) > 0) got += r; double rd = now() - t; close(fd); unlink(path);
    printf("write_MBps %.1f read_MBps %.1f bytes %ld\n", total / 1048576.0 / (w / 1000), got / 1048576.0 / (rd / 1000), got);
  } else if (!strcmp(mode, "files")) {
    long n = atol(argv[3]); char p[320]; mkdir(argv[2], 0755); double t = now();
    for (long i = 0; i < n; i++) { snprintf(p, sizeof p, "%s/f%ld", argv[2], i); int fd = open(p, O_CREAT | O_WRONLY, 0644); close(fd); } double create = now() - t;
    struct stat st; t = now(); for (long i = 0; i < n; i++) { snprintf(p, sizeof p, "%s/f%ld", argv[2], i); stat(p, &st); } double stat_ms = now() - t;
    t = now(); for (long i = 0; i < n; i++) { snprintf(p, sizeof p, "%s/f%ld", argv[2], i); close(open(p, O_RDONLY)); } double oc = now() - t;
    t = now(); DIR *d = opendir(argv[2]); long cnt = 0; while (readdir(d)) cnt++; closedir(d); double rd = now() - t;
    t = now(); for (long i = 0; i < n; i++) { snprintf(p, sizeof p, "%s/f%ld", argv[2], i); unlink(p); } double un = now() - t; rmdir(argv[2]);
    printf("create_per_s %.0f stat_per_s %.0f openclose_per_s %.0f readdir_ms %.2f entries %ld unlink_per_s %.0f\n", n / (create / 1000), n / (stat_ms / 1000), n / (oc / 1000), rd, cnt, n / (un / 1000));
  } else if (!strcmp(mode, "pipe")) {
    long n = atol(argv[2]); int a[2], b[2]; pipe(a); pipe(b); pid_t p = fork();
    if (p == 0) { char c; close(a[1]); close(b[0]); while (read(a[0], &c, 1) == 1) write(b[1], &c, 1); _exit(0); }
    char c = 'x'; double t = now(); for (long i = 0; i < n; i++) { write(a[1], &c, 1); read(b[0], &c, 1); } double el = now() - t; close(a[1]); waitpid(p, 0, 0);
    printf("roundtrip_us %.1f per_s %.0f\n", el / n * 1000, n / (el / 1000));
  } else if (!strcmp(mode, "fork")) {
    long n = atol(argv[2]); double t = now(); for (long i = 0; i < n; i++) { pid_t p = fork(); if (p == 0) _exit(0); waitpid(p, 0, 0); } printf("fork_wait_ms %.2f\n", (now() - t) / n);
  } else if (!strcmp(mode, "spawn")) {
    long n = atol(argv[2]); double t = now(); for (long i = 0; i < n; i++) { pid_t p = fork(); if (p == 0) { int z = open("/dev/null", O_WRONLY); dup2(z, 1); execl(argv[3], argv[3], (char *)0); _exit(127); } int st; waitpid(p, &st, 0); if (!WIFEXITED(st) || WEXITSTATUS(st)) { printf("child failed %x\n", st); return 1; } }
    printf("fork_exec_wait_ms %.2f\n", (now() - t) / n);
  } else if (!strcmp(mode, "posix_spawn")) {
    long n = atol(argv[2]); posix_spawn_file_actions_t fa; posix_spawn_file_actions_init(&fa); posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_WRONLY, 0);
    double t = now(); for (long i = 0; i < n; i++) { pid_t p; int r = posix_spawn(&p, argv[3], &fa, 0, (char *[]){argv[3], 0}, environ); if (r) { printf("posix_spawn failed %d\n", r); return 1; } int st; waitpid(p, &st, 0); if (!WIFEXITED(st) || WEXITSTATUS(st)) { printf("child failed %x\n", st); return 1; } }
    printf("spawn_wait_ms %.2f\n", (now() - t) / n);
  } else if (!strcmp(mode, "poll")) {
    enum { MANY = 64 };
    long n = atol(argv[2]); long long *lat[3]; for (int k = 0; k < 3; k++) lat[k] = malloc(n * sizeof **lat);
    int a[2], b[2], c[2]; pipe(a); pipe(b); pipe(c); srand(7);
    struct pollfd many[MANY]; for (int k = 0; k < MANY - 1; k++) { int q[2]; pipe(q); many[k] = (struct pollfd){q[0], POLLIN, 0}; } many[MANY - 1] = (struct pollfd){b[0], POLLIN, 0};
    pid_t p = fork();
    if (p == 0) { /* ready on b after a random delay (0-40 ms), stamping the moment; then waits for the parent's ack on c */
      for (long i = 0; i < n * 3; i++) { char ack; if (read(c[0], &ack, 1) != 1) break; usleep((rand() % 40) * 1000); long long t = ns_now(); write(b[1], &t, sizeof t); }
      _exit(0); }
    for (int pass = 0; pass < 3; pass++) for (long i = 0; i < n; i++) {
      char go = 'g'; write(c[1], &go, 1); long long stamp;
      struct pollfd two[2] = {{a[0], POLLIN, 0}, {b[0], POLLIN, 0}}; struct pollfd one[1] = {{b[0], POLLIN, 0}};
      int r = pass == 0 ? poll(two, 2, 5000) : pass == 1 ? poll(one, 1, 5000) : poll(many, MANY, 5000); long long t1 = ns_now(); if (r != 1) { printf("poll gave %d\n", r); return 1; }
      read(b[0], &stamp, sizeof stamp); lat[pass][i] = t1 - stamp; }
    close(c[1]); waitpid(p, 0, 0); for (int k = 0; k < 3; k++) qsort(lat[k], n, sizeof **lat, cmp);
    const char *name[3] = {"two_fds", "one_fd", "many_fds"};
    for (int k = 0; k < 3; k++) printf("%s%s_median_us %.0f %s_p90_us %.0f %s_max_us %.0f", k ? " " : "", name[k], lat[k][n / 2] / 1e3, name[k], lat[k][n * 9 / 10] / 1e3, name[k], lat[k][n - 1] / 1e3);
    printf("\n");
  } else return 2;
  return 0;
}
