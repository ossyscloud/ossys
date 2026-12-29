#include "probe.h"
#include <dirent.h>
#include <sys/statvfs.h>
#include <limits.h>
#include <utime.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <sys/sendfile.h>

static void wr(const char *p, const char *s) { int fd = open(p, O_WRONLY|O_CREAT|O_TRUNC, 0644); write(fd, s, strlen(s)); close(fd); }
static long long ns_(struct timespec t) { return t.tv_sec * 1000000000LL + t.tv_nsec; }
static void tick(void) { struct timespec t = {0, 5000000}; nanosleep(&t, 0); }
static int cat(const char *p, char *buf, int n) { int fd = open(p, O_RDONLY); if (fd < 0) return -1; int r = read(fd, buf, n); close(fd); if (r >= 0) buf[r] = 0; return r; }

int main(void) {
  char buf[8192]; struct stat st, st2; int fd, fd2, r;
  r = mkdir("/tmp/sw", 0755);
  AREA("files");
  PROBE("mkdir", r == 0 || errno == EEXIST, "errno %d", errno);
  chdir("/tmp/sw");

  /* unlink of an open file */
  wr("a", "hello");
  fd = open("a", O_RDONLY);
  r = unlink("a");
  PROBE("unlink-open-file-ok", r == 0, "unlink returned %d errno %d", r, errno);
  r = read(fd, buf, 10);
  PROBE("unlink-open-file-still-readable", r == 5, "read returned %d errno %d", r, errno);
  PROBE("unlinked-name-gone", stat("a", &st) < 0 && errno == ENOENT, "stat errno %d", errno);
  r = fstat(fd, &st);
  PROBE("fstat-unlinked-nlink0", r == 0 && st.st_nlink == 0, "fstat %d nlink %d", r, (int)st.st_nlink);
  close(fd);

  /* rename over an open file */
  wr("b", "old"); wr("c", "new");
  fd = open("b", O_RDONLY);
  r = rename("c", "b");
  PROBE("rename-over-open-ok", r == 0, "rename %d errno %d", r, errno);
  r = read(fd, buf, 10); buf[r > 0 ? r : 0] = 0;
  PROBE("rename-over-open-old-data", r == 3 && !strcmp(buf, "old"), "read %d '%s'", r, buf);
  cat("b", buf, 10);
  PROBE("rename-over-open-new-name", !strcmp(buf, "new"), "b is '%s'", buf);
  close(fd);

  /* O_APPEND: two descriptors append, neither overwrites */
  wr("ap", "");
  fd = open("ap", O_WRONLY|O_APPEND); fd2 = open("ap", O_WRONLY|O_APPEND);
  write(fd, "AAA", 3); write(fd2, "BBB", 3); write(fd, "CCC", 3);
  close(fd); close(fd2);
  cat("ap", buf, 20);
  PROBE("append-two-fds", !strcmp(buf, "AAABBBCCC"), "got '%s'", buf);
  fd = open("ap", O_WRONLY|O_APPEND); lseek(fd, 0, SEEK_SET); write(fd, "Z", 1); close(fd);
  cat("ap", buf, 20);
  PROBE("append-ignores-lseek", !strcmp(buf, "AAABBBCCCZ"), "got '%s'", buf);
  fd = open("ap", O_WRONLY|O_APPEND);
  PROBE("getfl-append", (fcntl(fd, F_GETFL) & O_APPEND) != 0, "flags %x", fcntl(fd, F_GETFL));
  close(fd);

  /* readdir while modifying */
  mkdir("d", 0755);
  for (int i = 0; i < 20; i++) { char n[16]; sprintf(n, "d/f%02d", i); wr(n, "x"); }
  DIR *d = opendir("d"); int seen = 0, removed = 0; struct dirent *e;
  while ((e = readdir(d))) {
    if (e->d_name[0] == 'f') { seen++; char n[32]; sprintf(n, "d/%s", e->d_name); if (unlink(n) == 0) removed++; }
  }
  closedir(d);
  PROBE("readdir-unlink-all-seen", seen == 20 && removed == 20, "saw %d removed %d", seen, removed);
  r = rmdir("d");
  PROBE("rmdir-after-emptying", r == 0, "rmdir %d errno %d", r, errno);

  /* d_type and order */
  mkdir("t", 0755); wr("t/file", "x"); mkdir("t/sub", 0755);
  d = opendir("t"); int ft = -1, dt = -1, dd = -1;
  while ((e = readdir(d))) { if (!strcmp(e->d_name, "file")) ft = e->d_type; if (!strcmp(e->d_name, "sub")) dt = e->d_type; if (!strcmp(e->d_name, ".")) dd = e->d_type; }
  closedir(d);
  PROBE("d_type-regular", ft == DT_REG, "d_type %d", ft);
  PROBE("d_type-dir", dt == DT_DIR && dd == DT_DIR, "sub %d dot %d", dt, dd);
  d = opendir("t"); long pos = 0; int n1 = 0; while (readdir(d)) { if (++n1 == 2) pos = telldir(d); }
  rewinddir(d); int n2 = 0; while (readdir(d)) n2++;
  seekdir(d, pos); int n3 = 0; while (readdir(d)) n3++;
  PROBE("rewinddir", n1 == n2 && n1 == 4, "first %d again %d", n1, n2);
  PROBE("seekdir-telldir", n3 == n1 - 2, "after seekdir %d of %d", n3, n1);
  closedir(d);

  /* sparse files and large offsets */
  fd = open("sp", O_RDWR|O_CREAT|O_TRUNC, 0644);
  lseek(fd, 100000, SEEK_SET); write(fd, "E", 1);
  fstat(fd, &st);
  PROBE("sparse-size", st.st_size == 100001, "size %lld", (long long)st.st_size);
  lseek(fd, 50000, SEEK_SET); read(fd, buf, 4); 
  PROBE("sparse-reads-zero", buf[0] == 0 && buf[3] == 0, "bytes %d %d", buf[0], buf[3]);
  PROBE("sparse-blocks-small", st.st_blocks < 100001 / 512, "blocks %lld (a hole costs nothing on Linux)", (long long)st.st_blocks);
  off_t big = lseek(fd, 5LL << 30, SEEK_SET);
  PROBE("lseek-5GiB", big == (5LL << 30), "lseek returned %lld errno %d", (long long)big, errno);
  big = lseek(fd, 0x80000001LL, SEEK_SET);
  PROBE("lseek-2GiB-plus-1", big == 0x80000001LL, "lseek returned %lld errno %d", (long long)big, errno);
  big = lseek(fd, -1, SEEK_SET);
  PROBE("lseek-negative-EINVAL", big == -1 && errno == EINVAL, "returned %lld errno %d", (long long)big, errno);
  big = lseek(fd, 0, SEEK_END);
  PROBE("lseek-end", big == 100001, "returned %lld", (long long)big);
  r = lseek(fd, 0, SEEK_DATA);
  PROBE("lseek-SEEK_DATA", r >= 0, "returned %d errno %d", r, errno);
  /* past 4 GiB, all of it holes: no real gigabytes */
  r = ftruncate(fd, 5LL << 30); fstat(fd, &st);
  PROBE("ftruncate-5GiB-sparse", r == 0 && st.st_size == (5LL << 30) && st.st_blocks < 1024, "r %d errno %d size %lld blocks %lld", r, errno, (long long)st.st_size, (long long)st.st_blocks);
  { ssize_t w = pwrite(fd, "WXYZ", 4, (4LL << 30) - 2); char got[4] = {0}, low[2] = {1, 1}; ssize_t g = pread(fd, got, 4, (4LL << 30) - 2), l = pread(fd, low, 2, 2);
    PROBE("pwrite-read-across-4GiB", w == 4 && g == 4 && !memcmp(got, "WXYZ", 4) && l == 2 && low[0] == 0 && low[1] == 0, "wrote %zd read %zd '%.4s', at 2: %zd %d %d (an offset cut to 32 bits)", w, g, got, l, low[0], low[1]); }
  close(fd);
  unlink("sp");
  fd = open("sp3", O_RDWR|O_CREAT|O_TRUNC, 0644);
  { ssize_t w = pwrite(fd, "T", 1, 3LL << 30); fstat(fd, &st);
    PROBE("pwrite-at-3GiB-blocks", w == 1 && st.st_size == (3LL << 30) + 1 && st.st_blocks > 0 && st.st_blocks < 1024, "wrote %zd size %lld blocks %lld", w, (long long)st.st_size, (long long)st.st_blocks); }
  close(fd);
  unlink("sp3");
  /* holes: found, made, and kept by a copy (1 MiB pieces at 0, 4 and 6 MiB of 8; tmpfs and ext4 agree on these) */
  { const off_t M = 1 << 20; char *p = malloc(M); struct stat a, b; memset(p, 'd', M);
    fd = open("ho", O_RDWR|O_CREAT|O_TRUNC, 0644); ftruncate(fd, 8 * M);
    pwrite(fd, p, M, 0); pwrite(fd, p, M, 4 * M); pwrite(fd, p, M, 6 * M);
    off_t h = lseek(fd, 0, SEEK_HOLE), d = lseek(fd, h, SEEK_DATA), h2 = lseek(fd, d + 5, SEEK_HOLE), h3 = lseek(fd, 2 * M, SEEK_HOLE);
    PROBE("SEEK_HOLE-finds-holes", h == M && d == 4 * M && h2 == 5 * M && h3 == 2 * M, "hole %lld data %lld hole %lld in a hole %lld", (long long)h, (long long)d, (long long)h2, (long long)h3);
    d = lseek(fd, 7 * M, SEEK_DATA); int e1 = errno; h = lseek(fd, 8 * M, SEEK_HOLE);
    PROBE("SEEK_DATA-after-the-last-ENXIO", d == -1 && e1 == ENXIO && h == -1 && errno == ENXIO, "data %lld errno %d, at the end %lld errno %d", (long long)d, e1, (long long)h, errno);
    fstat(fd, &a); r = fallocate(fd, 3, 4 * M, M); fstat(fd, &b); char z[2] = {1, 1}; pread(fd, z, 2, 5 * M - 2);
    PROBE("fallocate-PUNCH_HOLE", r == 0 && b.st_size == 8 * M && a.st_blocks - b.st_blocks == M / 512 && !z[0] && !z[1] && lseek(fd, M, SEEK_DATA) == 6 * M, "r %d errno %d size %lld blocks %lld then %lld", r, errno, (long long)b.st_size, (long long)a.st_blocks, (long long)b.st_blocks);
    r = fallocate(fd, 2, 0, M); PROBE("fallocate-PUNCH_HOLE-alone-EOPNOTSUPP", r == -1 && errno == EOPNOTSUPP, "r %d errno %d", r, errno);
    r = fallocate(fd, 1, 8 * M, M); fstat(fd, &b); PROBE("fallocate-KEEP_SIZE", r == 0 && b.st_size == 8 * M, "r %d errno %d size %lld", r, errno, (long long)b.st_size);
    int ro = open("ho", O_RDONLY); r = fallocate(ro, 3, 0, M); PROBE("fallocate-PUNCH_HOLE-read-only-EBADF", r == -1 && errno == EBADF, "r %d errno %d", r, errno); close(ro);
    /* (Linux's copy_file_range may write the holes out: only what is read back is checked, over what was there before.) */
    int o2 = open("ho2", O_RDWR|O_CREAT|O_TRUNC, 0644); for (int i = 0; i < 3; i++) write(o2, p, M);
    lseek(fd, 0, SEEK_SET); lseek(o2, 0, SEEK_SET); long long done = 0; ssize_t c; while ((c = copy_file_range(fd, 0, o2, 0, 1 << 30, 0)) > 0) done += c;
    char *q = malloc(M), *q2 = malloc(M); int same = done == 8 * M && lseek(fd, 0, SEEK_CUR) == 8 * M && lseek(o2, 0, SEEK_CUR) == 8 * M;
    for (int i = 0; i < 8; i++) same = same && pread(fd, q, M, i * M) == M && pread(o2, q2, M, i * M) == M && !memcmp(q, q2, M);
    PROBE("copy_file_range-holes", same, "copied %lld errno %d", done, errno);
    free(p); free(q); free(q2); close(fd); close(o2); unlink("ho"); unlink("ho2"); }

  /* ftruncate, truncate */
  wr("tr", "0123456789");
  fd = open("tr", O_RDWR);
  r = ftruncate(fd, 4); fstat(fd, &st);
  PROBE("ftruncate-shrink", r == 0 && st.st_size == 4, "r %d size %lld", r, (long long)st.st_size);
  r = ftruncate(fd, 8); fstat(fd, &st); lseek(fd, 0, SEEK_SET); read(fd, buf, 8);
  PROBE("ftruncate-grow-zero-fill", r == 0 && st.st_size == 8 && buf[3] == '3' && buf[4] == 0, "r %d size %lld", r, (long long)st.st_size);
  close(fd);
  r = truncate("tr", 2); stat("tr", &st);
  PROBE("truncate-path", r == 0 && st.st_size == 2, "truncate returned %d errno %d size %lld", r, errno, (long long)st.st_size);
  fd = open("tr", O_RDWR);
  r = fsync(fd); PROBE("fsync", r == 0, "r %d errno %d", r, errno);
  r = fdatasync(fd); PROBE("fdatasync", r == 0, "r %d errno %d", r, errno);
  r = posix_fallocate(fd, 0, 100); fstat(fd, &st);
  PROBE("posix_fallocate", r == 0 && st.st_size == 100, "r %d size %lld", r, (long long)st.st_size);
  r = syscall(SYS_fallocate, fd, 0, 0, 0, 200, 0);
  PROBE("fallocate", r == 0, "r %d errno %d", r, errno);
  sync(); PROBE("sync-returns", 1, "");
  close(fd);

  /* timestamps */
  wr("ts", "x"); stat("ts", &st);
  struct timespec ts2[2] = {{1000000000, 123}, {1100000000, 456000000}};
  r = utimensat(AT_FDCWD, "ts", ts2, 0); stat("ts", &st);
  PROBE("utimensat-mtime", r == 0 && st.st_mtim.tv_sec == 1100000000 && st.st_mtim.tv_nsec == 456000000, "r %d mtime %lld.%09ld", r, (long long)st.st_mtim.tv_sec, st.st_mtim.tv_nsec);
  PROBE("utimensat-atime-separate", st.st_atim.tv_sec == 1000000000, "atime %lld", (long long)st.st_atim.tv_sec);
  struct timespec om[2] = {{0, UTIME_OMIT}, {0, UTIME_OMIT}};
  r = utimensat(AT_FDCWD, "ts", om, 0); stat("ts", &st2);
  PROBE("utimensat-omit", r == 0 && st2.st_mtim.tv_sec == 1100000000, "r %d mtime %lld", r, (long long)st2.st_mtim.tv_sec);
  struct timespec zero[2] = {{0, 0}, {0, 0}};
  r = utimensat(AT_FDCWD, "ts", zero, 0); stat("ts", &st2);
  PROBE("utimensat-epoch", r == 0 && st2.st_mtim.tv_sec == 0, "r %d mtime %lld (0 must mean 1970, not now)", r, (long long)st2.st_mtim.tv_sec);
  time_t t0 = time(0);
  wr("w", "a"); stat("w", &st); 
  PROBE("mtime-on-create-is-now", st.st_mtim.tv_sec >= t0 - 1 && st.st_mtim.tv_sec <= t0 + 2, "mtime %lld now %lld", (long long)st.st_mtim.tv_sec, (long long)t0);
  utimensat(AT_FDCWD, "w", ts2, 0);
  fd = open("w", O_WRONLY|O_APPEND); write(fd, "b", 1); close(fd); stat("w", &st);
  PROBE("mtime-moves-on-write", st.st_mtim.tv_sec >= t0 - 1, "mtime %lld", (long long)st.st_mtim.tv_sec);
  utimensat(AT_FDCWD, "w", ts2, 0);
  fd = open("w", O_RDONLY); read(fd, buf, 1); close(fd); stat("w", &st);
  PROBE("mtime-unchanged-by-read", st.st_mtim.tv_sec == 1100000000, "mtime %lld", (long long)st.st_mtim.tv_sec);
  mkdir("dm", 0755); stat("dm", &st); utimensat(AT_FDCWD, "dm", ts2, 0); wr("dm/x", "x"); stat("dm", &st);
  PROBE("dir-mtime-moves-on-create", st.st_mtim.tv_sec >= t0 - 1, "dir mtime %lld", (long long)st.st_mtim.tv_sec);
  PROBE("ctime-present", st.st_ctim.tv_sec > 0, "ctime %lld", (long long)st.st_ctim.tv_sec);
  /* st_ctime: moved by any change to a file's details, the modification time only by its contents */
  wr("ct", "x"); stat("ct", &st); tick();
  r = chmod("ct", 0600); stat("ct", &st2);
  PROBE("ctime-chmod", r == 0 && ns_(st2.st_ctim) > ns_(st.st_ctim) && ns_(st2.st_mtim) == ns_(st.st_mtim), "r %d ctime %lld -> %lld mtime %lld -> %lld", r, ns_(st.st_ctim), ns_(st2.st_ctim), ns_(st.st_mtim), ns_(st2.st_mtim));
  st = st2; tick(); r = rename("ct", "ct2"); stat("ct2", &st2);
  PROBE("ctime-rename", r == 0 && ns_(st2.st_ctim) > ns_(st.st_ctim) && ns_(st2.st_mtim) == ns_(st.st_mtim), "r %d ctime %lld -> %lld", r, ns_(st.st_ctim), ns_(st2.st_ctim));
  st = st2; tick(); r = link("ct2", "ct3"); stat("ct2", &st2);
  PROBE("ctime-link", r == 0 && st2.st_nlink == 2 && ns_(st2.st_ctim) > ns_(st.st_ctim) && ns_(st2.st_mtim) == ns_(st.st_mtim), "r %d nlink %d ctime %lld -> %lld", r, (int)st2.st_nlink, ns_(st.st_ctim), ns_(st2.st_ctim));
  st = st2; tick(); r = unlink("ct3"); stat("ct2", &st2);
  PROBE("ctime-unlink-other-name", r == 0 && st2.st_nlink == 1 && ns_(st2.st_ctim) > ns_(st.st_ctim), "r %d ctime %lld -> %lld", r, ns_(st.st_ctim), ns_(st2.st_ctim));
  st = st2; tick(); r = utimensat(AT_FDCWD, "ct2", ts2, 0); stat("ct2", &st2);
  PROBE("ctime-utimensat-past", r == 0 && st2.st_mtim.tv_sec == 1100000000 && ns_(st2.st_ctim) > ns_(st.st_ctim), "r %d mtime %lld ctime %lld -> %lld (a time set in the past makes the change time now)", r, (long long)st2.st_mtim.tv_sec, ns_(st.st_ctim), ns_(st2.st_ctim));
  st = st2; tick(); fd = open("ct2", O_WRONLY|O_APPEND); write(fd, "y", 1); close(fd); stat("ct2", &st2);
  PROBE("ctime-write", ns_(st2.st_mtim) > ns_(st.st_mtim) && ns_(st2.st_ctim) > ns_(st.st_ctim) && ns_(st2.st_ctim) >= ns_(st2.st_mtim), "mtime %lld ctime %lld (before %lld)", ns_(st2.st_mtim), ns_(st2.st_ctim), ns_(st.st_ctim));
  mkdir("cd", 0755); stat("cd", &st); tick(); wr("cd/x", "x"); stat("cd", &st2);
  PROBE("ctime-dir-create", ns_(st2.st_ctim) > ns_(st.st_ctim) && ns_(st2.st_mtim) > ns_(st.st_mtim), "ctime %lld -> %lld", ns_(st.st_ctim), ns_(st2.st_ctim));
  unlink("ct2"); unlink("cd/x"); rmdir("cd");
  struct timeval tv[2] = {{1000, 0}, {2000, 0}};
  r = utimes("w", tv); stat("w", &st);
  PROBE("utimes", r == 0 && st.st_mtim.tv_sec == 2000, "r %d mtime %lld", r, (long long)st.st_mtim.tv_sec);

  /* permission bits */
  wr("pm", "x"); r = chmod("pm", 0600); stat("pm", &st);
  PROBE("chmod-sticks", r == 0 && (st.st_mode & 07777) == 0600, "r %d mode %o", r, st.st_mode & 07777);
  chmod("pm", 0444); fd = open("pm", O_WRONLY);
  PROBE("no-write-bit-EACCES", fd < 0 && errno == EACCES, "open for write: fd %d errno %d", fd, errno);
  if (fd >= 0) close(fd);
  chmod("pm", 0200); fd = open("pm", O_RDONLY);
  PROBE("no-read-bit-EACCES", fd < 0 && errno == EACCES, "open for read: fd %d errno %d", fd, errno);
  if (fd >= 0) close(fd);
  r = access("pm", W_OK); PROBE("access-W_OK-ok", r == 0, "r %d", r);
  r = access("pm", R_OK); PROBE("access-R_OK-denied", r < 0 && errno == EACCES, "r %d errno %d", r, errno);
  chmod("pm", 0644); r = access("pm", X_OK); PROBE("access-X_OK-denied", r < 0 && errno == EACCES, "r %d errno %d", r, errno);
  chmod("pm", 0755); wr("sx", "#!/bin/sh\necho hi\n"); chmod("sx", 0644); r = execl("sx", "sx", (char*)0);
  PROBE("exec-without-x-EACCES", r < 0 && errno == EACCES, "errno %d", errno);
  mode_t um = umask(077); wr("um", "x"); stat("um", &st); umask(um);
  PROBE("umask-applied", (st.st_mode & 0777) == 0600, "mode %o", st.st_mode & 0777);
  mkdir("dmask", 0777); stat("dmask", &st);
  PROBE("mkdir-mode-umask", (st.st_mode & 0777) == (0777 & ~um), "mode %o umask %o", st.st_mode & 0777, um);
  r = fchown(open("pm", O_RDONLY), 0, 0); NOTE("chown-to-root", "returned %d errno %d", r, errno);
  stat("pm", &st);
  PROBE("owner-is-getuid", st.st_uid == getuid() && st.st_gid == getgid(), "st_uid %d getuid %d gid %d/%d", st.st_uid, getuid(), st.st_gid, getgid());

  /* name errors */
  r = open("", O_RDONLY); PROBE("open-empty-ENOENT", r < 0 && errno == ENOENT, "errno %d", errno);
  wr("plain", "x"); r = open("plain/", O_RDONLY); PROBE("trailing-slash-on-file-ENOTDIR", r < 0 && errno == ENOTDIR, "r %d errno %d", r, errno);
  r = open("plain/x", O_RDONLY); PROBE("file-as-dir-ENOTDIR", r < 0 && errno == ENOTDIR, "errno %d", errno);
  r = open("plain", O_RDONLY|O_DIRECTORY); PROBE("O_DIRECTORY-on-file", r < 0 && errno == ENOTDIR, "r %d errno %d", r, errno);
  r = open("plain", O_CREAT|O_EXCL|O_WRONLY, 0644); PROBE("O_EXCL-EEXIST", r < 0 && errno == EEXIST, "errno %d", errno);
  r = open(".", O_WRONLY); PROBE("open-dir-for-write-EISDIR", r < 0 && errno == EISDIR, "r %d errno %d", r, errno);
  fd = open(".", O_RDONLY); r = read(fd, buf, 10); PROBE("read-dir-EISDIR", r < 0 && errno == EISDIR, "r %d errno %d", r, errno); close(fd);
  r = mkdir("t", 0755); PROBE("mkdir-EEXIST", r < 0 && errno == EEXIST, "errno %d", errno);
  r = rmdir("t"); PROBE("rmdir-nonempty-ENOTEMPTY", r < 0 && errno == ENOTEMPTY, "errno %d", errno);
  r = unlink("t"); PROBE("unlink-dir-EISDIR", r < 0 && (errno == EISDIR || errno == EPERM), "errno %d", errno);
  r = rmdir("plain"); PROBE("rmdir-file-ENOTDIR", r < 0 && errno == ENOTDIR, "errno %d", errno);
  r = rename("t", "t/sub/x"); PROBE("rename-into-itself-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno);
  mkdir("ed", 0755); mkdir("ed2", 0755);
  r = rename("ed", "t"); PROBE("rename-over-nonempty-ENOTEMPTY", r < 0 && (errno == ENOTEMPTY || errno == EEXIST), "r %d errno %d", r, errno);
  r = rename("plain", "ed"); PROBE("rename-file-over-dir-EISDIR", r < 0 && errno == EISDIR, "r %d errno %d", r, errno);
  r = rename("ed", "plain"); PROBE("rename-dir-over-file-ENOTDIR", r < 0 && errno == ENOTDIR, "r %d errno %d", r, errno);
  wr("rn", "new"); r = link("rn", "plain"); PROBE("link-over-existing-EEXIST", r < 0 && errno == EEXIST, "r %d errno %d", r, errno);
  { /* renameat2: RENAME_NOREPLACE (1) honoured, a dangling link counting as there; RENAME_EXCHANGE (2) and unknown bits EINVAL */
    symlink("nowhere", "dangle");
    r = syscall(SYS_renameat2, AT_FDCWD, "rn", AT_FDCWD, "plain", 1); int e1 = errno; cat("plain", buf, 10);
    PROBE("renameat2-NOREPLACE-EEXIST", r < 0 && e1 == EEXIST && !strcmp(buf, "x") && access("rn", F_OK) == 0, "r %d errno %d plain '%s'", r, e1, buf);
    r = syscall(SYS_renameat2, AT_FDCWD, "rn", AT_FDCWD, "dangle", 1); PROBE("renameat2-NOREPLACE-dangling-link-EEXIST", r < 0 && errno == EEXIST, "r %d errno %d", r, errno);
    r = syscall(SYS_renameat2, AT_FDCWD, "ed", AT_FDCWD, "ed2", 1); PROBE("renameat2-NOREPLACE-empty-dir-EEXIST", r < 0 && errno == EEXIST, "r %d errno %d", r, errno);
    r = syscall(SYS_renameat2, AT_FDCWD, "rn", AT_FDCWD, "rn2", 1); PROBE("renameat2-NOREPLACE-absent-ok", r == 0 && access("rn2", F_OK) == 0 && access("rn", F_OK) < 0, "r %d errno %d", r, errno);
    r = syscall(SYS_renameat2, AT_FDCWD, "rn2", AT_FDCWD, "plain", 2); PROBE("renameat2-EXCHANGE-EINVAL", r < 0 && errno == EINVAL, "r %d errno %d", r, errno);
    r = syscall(SYS_renameat2, AT_FDCWD, "rn2", AT_FDCWD, "rn3", 1 << 8); PROBE("renameat2-bad-flag-EINVAL", r < 0 && errno == EINVAL && access("rn2", F_OK) == 0, "r %d errno %d", r, errno);
    unlink("dangle"); unlink("rn2"); rmdir("ed"); rmdir("ed2");
  }
  char longname[400]; memset(longname, 'a', 399); longname[399] = 0;
  r = open(longname, O_RDONLY); PROBE("ENAMETOOLONG-component", r < 0 && errno == ENAMETOOLONG, "errno %d", errno);
  char *lp = malloc(5000); memset(lp, 'a', 4999); lp[4999] = 0; for (int i = 100; i < 4999; i += 100) lp[i] = '/';
  r = open(lp, O_RDONLY); PROBE("ENAMETOOLONG-path", r < 0 && errno == ENAMETOOLONG, "errno %d", errno);
  r = stat("/tmp/sw/../sw/./plain", &st); PROBE("dot-dotdot", r == 0, "errno %d", errno);
  { struct stat up; int d = open("/tmp/sw", O_RDONLY | O_DIRECTORY), u = openat(d, "..", O_RDONLY | O_DIRECTORY);
    PROBE("openat-dotdot-from-a-directory", u >= 0 && fstat(u, &up) == 0 && stat("/tmp", &st) == 0 && up.st_ino == st.st_ino, "fd %d errno %d", u, errno);
    if (u >= 0) close(u);
    close(d); }
  r = stat("/..", &st); PROBE("root-dotdot-is-root", r == 0, "errno %d", errno);
  r = stat("/tmp//sw///plain", &st); PROBE("double-slashes", r == 0, "errno %d", errno);
  char rp[PATH_MAX]; 
  PROBE("realpath", realpath("/tmp/sw/../sw/plain", rp) && !strcmp(rp, "/tmp/sw/plain"), "got %s errno %d", realpath("/tmp/sw/plain", rp) ? rp : "(null)", errno);
  PROBE("getcwd-after-chdir", getcwd(buf, sizeof buf) && !strcmp(buf, "/tmp/sw"), "got %s", buf);

  /* links and special files */
  r = link("plain", "hard"); stat("plain", &st);
  PROBE("hard-link", r == 0 && st.st_nlink == 2, "link returned %d errno %d nlink %d", r, errno, (int)st.st_nlink);
  r = symlink("plain", "sym");
  PROBE("symlink", r == 0, "returned %d errno %d", r, errno);
  r = readlink("sym", buf, sizeof buf); PROBE("readlink", r == 5, "returned %d errno %d", r, errno);
  r = lstat("sym", &st); PROBE("lstat-symlink", r == 0 && S_ISLNK(st.st_mode), "r %d mode %o", r, st.st_mode);
  r = mkfifo("ff", 0644); PROBE("mkfifo", r == 0, "returned %d errno %d", r, errno);
  { /* named pipes: O_NONBLOCK rules, then a blocking open that waits for a writer from a child */
    r = stat("ff", &st); PROBE("fifo-stat", r == 0 && S_ISFIFO(st.st_mode), "r %d mode %o", r, st.st_mode);
    fd = open("ff", O_WRONLY|O_NONBLOCK); PROBE("fifo-nonblock-writer-ENXIO", fd < 0 && errno == ENXIO, "fd %d errno %d", fd, errno);
    fd = open("ff", O_RDONLY|O_NONBLOCK); r = fd >= 0 ? (int)read(fd, buf, 4) : -2;
    PROBE("fifo-nonblock-reader-eof", fd >= 0 && r == 0, "fd %d read %d errno %d", fd, r, errno); if (fd >= 0) close(fd);
    pid_t c = fork();
    if (c == 0) { usleep(100000); int w = open("ff", O_WRONLY); write(w, "pipe", 4); close(w); _exit(0); }
    fd = open("ff", O_RDONLY); r = fd >= 0 ? (int)read(fd, buf, 8) : -2; int eof = fd >= 0 ? (int)read(fd, buf + 8, 8) : -2;
    PROBE("fifo-blocking-open-meets-writer", r == 4 && !memcmp(buf, "pipe", 4) && eof == 0, "fd %d read %d then %d errno %d", fd, r, eof, errno);
    if (fd >= 0) close(fd); waitpid(c, 0, 0);
  }
  r = mknod("nn", S_IFCHR | 0644, 0); NOTE("mknod-char", "returned %d errno %d", r, errno);
  fd = open("plain", O_RDONLY|O_NOFOLLOW); PROBE("O_NOFOLLOW-on-file-ok", fd >= 0, "errno %d", errno); if (fd >= 0) close(fd);
  fd = open("/tmp/sw", O_PATH|O_DIRECTORY); PROBE("O_PATH", fd >= 0, "errno %d", errno); if (fd >= 0) close(fd);
  fd = open("/tmp/sw", O_TMPFILE|O_RDWR, 0600); PROBE("O_TMPFILE", fd >= 0, "errno %d", errno); if (fd >= 0) close(fd);
  fd = open("sync", O_CREAT|O_WRONLY|O_SYNC, 0644); PROBE("O_SYNC-accepted", fd >= 0, "errno %d", errno);
  PROBE("O_SYNC-in-getfl", fd >= 0 && (fcntl(fd, F_GETFL) & O_SYNC) == O_SYNC, "flags %x", fcntl(fd, F_GETFL)); if (fd >= 0) close(fd);

  /* descriptor behaviour */
  wr("dp", "0123456789");
  fd = open("dp", O_RDONLY); fd2 = dup(fd); read(fd, buf, 3); read(fd2, buf, 3); r = lseek(fd, 0, SEEK_CUR);
  PROBE("dup-shares-offset", r == 6, "offset %d", r);
  r = dup3(fd, 100, O_CLOEXEC); PROBE("dup3-cloexec", r == 100 && (fcntl(100, F_GETFD) & FD_CLOEXEC), "r %d fdflags %d", r, fcntl(100, F_GETFD));
  r = fcntl(fd, F_DUPFD_CLOEXEC, 50); PROBE("F_DUPFD_CLOEXEC-min", r >= 50 && (fcntl(r, F_GETFD) & FD_CLOEXEC), "r %d", r);
  r = dup2(fd, fd); PROBE("dup2-same", r == fd, "r %d", r);
  r = fcntl(fd, F_SETFL, O_NONBLOCK); PROBE("F_SETFL-nonblock", r == 0 && (fcntl(fd, F_GETFL) & O_NONBLOCK), "r %d", r);
  struct iovec iov[2] = {{buf, 2}, {buf + 10, 3}}; lseek(fd, 0, SEEK_SET);
  r = readv(fd, iov, 2); PROBE("readv", r == 5 && buf[10] == '2', "r %d", r);
  r = pread(fd, buf, 3, 7); PROBE("pread", r == 3 && buf[0] == '7', "r %d", r);
  r = lseek(fd, 0, SEEK_CUR); PROBE("pread-keeps-offset", r == 5, "offset %d", r);
  close(fd); close(fd2);
  fd = open("dp", O_RDWR); r = pwrite(fd, "XY", 2, 3); lseek(fd, 0, SEEK_SET); read(fd, buf, 10); buf[10] = 0;
  PROBE("pwrite", r == 2 && !strcmp(buf, "012XY56789"), "r %d '%s'", r, buf);
  struct statvfs sv; r = statvfs("/tmp/sw", &sv);
  PROBE("statvfs", r == 0 && sv.f_bsize > 0, "r %d errno %d", r, errno);
  /* sendfile / copy_file_range */
  int o = open("copy", O_CREAT|O_WRONLY|O_TRUNC, 0644); lseek(fd, 0, SEEK_SET);
  off_t off = 0; r = sendfile(o, fd, &off, 10);
  PROBE("sendfile", r == 10, "returned %d errno %d", r, errno);
  r = copy_file_range(fd, 0, o, 0, 10, 0); PROBE("copy_file_range", r == 10, "returned %d errno %d", r, errno);
  close(o); close(fd);
  /* a large write and read back */
  { size_t n = 3 << 20; char *p = malloc(n); for (size_t i = 0; i < n; i++) p[i] = i * 7; fd = open("big", O_RDWR|O_CREAT|O_TRUNC, 0644);
    r = write(fd, p, n); lseek(fd, 0, SEEK_SET); char *q = calloc(1, n); int rr = read(fd, q, n);
    PROBE("write-read-3MiB", r == n && rr == n && !memcmp(p, q, n), "wrote %d read %d", r, rr); close(fd); free(p); free(q); }
  /* statx fields */
  struct statx sx; r = statx(AT_FDCWD, "plain", 0, STATX_BASIC_STATS | STATX_BTIME, &sx);
  PROBE("statx", r == 0 && sx.stx_size == 1, "r %d", r);
  PROBE("statx-btime-reported", r == 0 && (sx.stx_mask & STATX_BTIME), "mask %x", sx.stx_mask);
  /* special names */
  PROBE("dev-null", (fd = open("/dev/null", O_RDWR)) >= 0 && write(fd, "x", 1) == 1 && read(fd, buf, 1) == 0, "errno %d", errno);
  fd = open("/dev/zero", O_RDONLY); memset(buf, 1, 4); r = read(fd, buf, 4); PROBE("dev-zero", r == 4 && !buf[0] && !buf[3], "r %d", r);
  fd = open("/dev/full", O_WRONLY); r = write(fd, "x", 1); PROBE("dev-full-ENOSPC", r < 0 && errno == ENOSPC, "r %d errno %d", r, errno);
  fd = open("/dev/urandom", O_RDONLY); r = read(fd, buf, 16); PROBE("dev-urandom", r == 16, "r %d", r);
  fd = open("/dev/random", O_RDONLY); r = read(fd, buf, 16); PROBE("dev-random", r == 16, "r %d", r);
  const char *paths[] = {"/dev/stdin", "/dev/stdout", "/dev/stderr", "/dev/fd", "/dev/ptmx", "/dev/pts", "/dev/shm", "/dev/tty", "/dev/console", "/proc/self/exe", "/proc/self/fd", "/proc/self/cwd", "/proc/self/maps", "/proc/self/environ", "/proc/self/cmdline", "/proc/self/status", "/proc/cpuinfo", "/proc/meminfo", "/proc/uptime", "/proc/mounts", "/proc/self/mounts", "/etc/passwd", "/etc/group", "/etc/hosts", "/etc/resolv.conf", "/etc/services", "/etc/protocols", "/etc/shells", "/etc/nsswitch.conf", "/etc/localtime", "/etc/timezone", "/etc/hostname", "/etc/fstab", "/etc/mtab", "/etc/profile", "/etc/termcap", "/etc/ld.so.conf", "/tmp", "/var/tmp", "/var", "/run", "/usr/share/zoneinfo", "/usr/bin", "/usr/bin/env", "/usr/local", "/bin/sh", "/usr/bin/sh", "/root", "/home", "/lib", "/usr/lib", "/usr/include", "/opt", "/mnt", "/sys", "/bin/env", 0};
  for (int i = 0; paths[i]; i++) { char nm[80]; snprintf(nm, sizeof nm, "exists:%s", paths[i]); int ex = access(paths[i], F_OK) == 0; PROBE(nm, ex, "absent"); }
  return 0;
}
