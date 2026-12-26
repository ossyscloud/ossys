#include "probe.h"
#include <sys/mman.h>
#include <malloc.h>

int main(void) {
  AREA("mem"); void *p; int r; char *c; long pg = sysconf(_SC_PAGESIZE);
  p = mmap(0, 1 << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0); PROBE("mmap-anon-private", p != MAP_FAILED, "errno %d", errno);
  c = p; c[0] = 1; c[(1 << 20) - 1] = 2; PROBE("mmap-anon-usable", c[0] == 1 && c[(1 << 20) - 1] == 2, "bad");
  PROBE("mmap-anon-zeroed", c[500000] == 0, "byte %d", c[500000]);
  r = munmap(c + pg, pg); PROBE("munmap-part", r == 0, "r %d errno %d", r, errno);
  r = mprotect(p, pg, PROT_READ); PROBE("mprotect", r == 0, "r %d errno %d", r, errno);
  r = madvise(p, 4 * pg, MADV_DONTNEED); PROBE("madvise-DONTNEED", r == 0, "r %d errno %d", r, errno);
  void *q = mremap(p, 1 << 20, 2 << 20, MREMAP_MAYMOVE); PROBE("mremap-grow", q != MAP_FAILED, "errno %d", errno);
  void *f = mmap((void *)0x40000000, pg, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0); PROBE("mmap-MAP_FIXED", f != MAP_FAILED, "errno %d", errno);
  void *s = mmap(0, pg, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0); PROBE("mmap-anon-shared", s != MAP_FAILED, "errno %d", errno);
  if (s != MAP_FAILED) { *(volatile int *)s = 1; pid_t k = fork(); if (k == 0) { *(volatile int *)s = 7; _exit(0); } waitpid(k, 0, 0); PROBE("anon-shared-visible-across-fork", *(volatile int *)s == 7, "value %d (fork copies memory here)", *(volatile int *)s); }
  void *big = mmap(0, 256 << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0); PROBE("mmap-256MiB", big != MAP_FAILED, "errno %d", errno); if (big != MAP_FAILED) { ((char *)big)[(256 << 20) - 1] = 1; munmap(big, 256 << 20); }
  int fd = open("/etc/hosts", O_RDONLY); void *fm = mmap(0, 100, PROT_READ, MAP_PRIVATE, fd, 0); PROBE("mmap-file-private-read", fm != MAP_FAILED, "errno %d", errno);
  if (fm != MAP_FAILED) PROBE("mmap-file-contents", !memcmp(fm, "127.0.0.1", 4) || ((char *)fm)[0] != 0, "first bytes %02x", ((unsigned char *)fm)[0]);
  fd = open("/tmp/mm", O_RDWR | O_CREAT | O_TRUNC, 0644); ftruncate(fd, 4096); fm = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0); PROBE("mmap-file-shared", fm != MAP_FAILED, "errno %d", errno);
  if (fm != MAP_FAILED) { memcpy(fm, "hello", 5); msync(fm, 4096, MS_SYNC); char b[8] = {0}; pread(fd, b, 5, 0); PROBE("mmap-shared-write-visible-by-read", !strcmp(b, "hello"), "read back '%s'", b); }
  { /* a mapped file grows (Python's mmap.resize: ftruncate, then mremap): the new part is the file's, and a shared one writes back */
    int g = open("/tmp/mm-grow", O_RDWR | O_CREAT | O_TRUNC, 0644); ftruncate(g, 4096); pwrite(g, "start", 5, 0);
    char *gm = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, g, 0);
    ftruncate(g, 200000); pwrite(g, "later", 5, 150000);
    char *gm2 = gm == MAP_FAILED ? MAP_FAILED : mremap(gm, 4096, 200000, MREMAP_MAYMOVE);
    PROBE("mremap-grow-file-MAYMOVE", gm2 != MAP_FAILED && !memcmp(gm2, "start", 5) && !memcmp(gm2 + 150000, "later", 5) && gm2[199999] == 0, "p %p errno %d", (void *)gm2, errno);
    if (gm2 != MAP_FAILED) { memcpy(gm2 + 180000, "mapped", 6); msync(gm2, 200000, MS_SYNC); char b[8] = {0}; pread(g, b, 6, 180000);
      PROBE("mremap-grown-file-writes-back", !strcmp(b, "mapped"), "read back '%s'", b); munmap(gm2, 200000); }
    close(g); unlink("/tmp/mm-grow"); }
  r = mlock(p, pg); PROBE("mlock", r == 0 || errno == ENOMEM || errno == EPERM, "errno %d", errno);
  r = mincore(p, pg, (unsigned char[4]){0}); NOTE("mincore", "r %d errno %d", r, errno);
  /* brk, malloc */
  void *b0 = sbrk(0); PROBE("sbrk-0", b0 != (void *)-1, "errno %d", errno); void *b1 = sbrk(4096); NOTE("sbrk-grow", "returned %p (then %p)", b1, sbrk(0));
  { void *m = malloc(64 << 20); PROBE("malloc-64MiB", m != 0, "null"); if (m) { memset(m, 1, 64 << 20); free(m); } void *m2 = malloc(64 << 20); PROBE("malloc-after-free-64MiB", m2 != 0, "null"); free(m2); }
  { void *ptrs[2000]; int ok = 1; for (int i = 0; i < 2000; i++) { ptrs[i] = malloc(1 + (i * 37) % 5000); if (!ptrs[i]) ok = 0; else memset(ptrs[i], i, 1 + (i * 37) % 5000); } for (int i = 0; i < 2000; i += 2) free(ptrs[i]); for (int i = 0; i < 2000; i += 2) ptrs[i] = malloc(100); for (int i = 0; i < 2000; i++) free(ptrs[i]); PROBE("malloc-churn", ok, "failed"); }
  { void *huge = malloc((size_t)3 << 30); PROBE("malloc-3GiB-fails-cleanly", huge == 0 && errno == ENOMEM, "got %p errno %d", huge, errno); if (huge) free(huge); }
  { void *a = 0; r = posix_memalign(&a, 4096, 8192); PROBE("posix_memalign-4096", r == 0 && ((unsigned long)a & 4095) == 0, "r %d a %p", r, a); free(a); }
  { char *s2 = malloc(10); strcpy(s2, "x"); s2 = realloc(s2, 1 << 20); PROBE("realloc-grow", s2 && !strcmp(s2, "x"), "bad"); free(s2); }
  { pid_t k = fork(); if (k == 0) { char *m = malloc(8 << 20); memset(m, 9, 8 << 20); _exit(m[100] == 9 ? 0 : 1); } int st; waitpid(k, &st, 0); PROBE("fork-with-big-heap", WIFEXITED(st) && WEXITSTATUS(st) == 0, "st %x", st); }
  return 0;
}
