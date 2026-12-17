/* A stand-in for ssh in sshfs's tests: an SFTP version 3 server on standard input and output, serving this system's own
   files. sshfs runs it in place of ssh (SSHFS_SSH=/bin/posix/sftpfake, or -o ssh_command=...); its arguments, ssh's,
   are ignored. It offers no extensions, so a rename that would replace a file fails, as SFTP 3's does. With
   SFTPFAKE_FAIL set (not empty) it ends at once, saying so on standard error, as an ssh that cannot connect does. With
   SFTPFAKE_ASK set it first asks a password through SSH_ASKPASS as ssh does (up to three times; any answer will do). */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <spawn.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <unistd.h>

enum { INIT = 1, VERSION, OPEN, CLOSE, READ, WRITE, LSTAT, FSTAT, SETSTAT, FSETSTAT, OPENDIR, READDIR, REMOVE, MKDIR, RMDIR,
       REALPATH, STAT, RENAME, STATUS = 101, HANDLE, DATA, NAME, ATTRS };
enum { OK, END, NOFILE, DENIED, FAILURE, BADMSG, UNSUPPORTED = 8 };

static uint8_t in[1 << 20], out[1 << 20];
static size_t inn, at, outn;
static uint32_t get32(void) { if (at + 4 > inn) return 0; uint32_t v = (uint32_t)in[at] << 24 | (uint32_t)in[at + 1] << 16 | (uint32_t)in[at + 2] << 8 | in[at + 3]; at += 4; return v; }
static uint64_t get64(void) { uint64_t h = get32(); return h << 32 | get32(); }
static char *getstr(uint32_t *len) {
  static char s[4][PATH_MAX + 8];
  static int which;
  uint32_t n = get32();
  char *p = s[which++ & 3];
  if (n > inn - at) n = (uint32_t)(inn - at);
  uint32_t k = n < PATH_MAX ? n : PATH_MAX;
  memcpy(p, in + at, k);
  p[k] = 0;
  at += n;
  if (len) *len = n;
  return p;
}
static const uint8_t *getbytes(uint32_t *len) { *len = get32(); if (*len > inn - at) *len = (uint32_t)(inn - at); const uint8_t *p = in + at; at += *len; return p; }
static void put8(uint8_t v) { if (outn < sizeof out) out[outn++] = v; }
static void put32(uint32_t v) { put8((uint8_t)(v >> 24)); put8((uint8_t)(v >> 16)); put8((uint8_t)(v >> 8)); put8((uint8_t)v); }
static void put64(uint64_t v) { put32((uint32_t)(v >> 32)); put32((uint32_t)v); }
static void putbytes(const void *p, size_t n) { put32((uint32_t)n); if (outn + n <= sizeof out) { memcpy(out + outn, p, n); outn += n; } }
static void begin(uint8_t type, uint32_t id) { outn = 4; put8(type); put32(id); }
static void finish(void) {
  uint32_t n = (uint32_t)outn - 4;
  out[0] = (uint8_t)(n >> 24); out[1] = (uint8_t)(n >> 16); out[2] = (uint8_t)(n >> 8); out[3] = (uint8_t)n;
  for (size_t o = 0; o < outn;) { ssize_t k = write(1, out + o, outn - o); if (k <= 0) exit(1); o += (size_t)k; }
}
static void status(uint32_t id, uint32_t code) { begin(STATUS, id); put32(code); putbytes("", 0); putbytes("", 0); finish(); }
static uint32_t code_of(int e) { return e == ENOENT || e == ENOTDIR ? NOFILE : e == EACCES || e == EPERM ? DENIED : FAILURE; }
static void attrs(const struct stat *st) { put32(1 | 4 | 8); put64((uint64_t)st->st_size); put32(st->st_mode); put32((uint32_t)st->st_atime); put32((uint32_t)st->st_mtime); }

/* Handles: a file's descriptor, or an open directory and its path. */
static struct { int fd; DIR *dir; char path[PATH_MAX]; } h[64];
static int handle_of(void) {
  uint32_t n;
  char *s = getstr(&n);
  int i = n == 1 ? s[0] - 'A' : -1;
  return i >= 0 && i < 64 && (h[i].fd >= 0 || h[i].dir) ? i : -1;
}
static void give_handle(uint32_t id, int i) { char c = (char)('A' + i); begin(HANDLE, id); putbytes(&c, 1); finish(); }
static int free_handle(void) { for (int i = 0; i < 64; i++) if (h[i].fd < 0 && !h[i].dir) return i; return -1; }
static void skip_attrs(struct timeval tv[2], int *timed) {
  uint32_t f = get32();
  *timed = 0;
  if (f & 1) get64();
  if (f & 2) { get32(); get32(); }
  if (f & 4) get32();
  if (f & 8) { tv[0].tv_sec = get32(); tv[1].tv_sec = get32(); tv[0].tv_usec = tv[1].tv_usec = 0; *timed = 1; }
}

extern char **environ;

/* A password asked as ssh asks one with no terminal: 0 once one is given. */
static int ask(const char *askpass) {
  for (int tries = 0; tries < 3; tries++) {
    int p[2];
    if (pipe(p)) return -1;
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_adddup2(&fa, p[1], 1);
    posix_spawn_file_actions_addclose(&fa, p[0]);
    char *argv[] = { (char *)askpass, "box's password:", NULL };
    pid_t pid;
    int r = posix_spawn(&pid, askpass, &fa, NULL, argv, environ);
    posix_spawn_file_actions_destroy(&fa);
    close(p[1]);
    char got[256];
    ssize_t k = r ? -1 : read(p[0], got, sizeof got);
    close(p[0]);
    int status = 0;
    if (!r) waitpid(pid, &status, 0);
    if (k > 1 && WIFEXITED(status) && WEXITSTATUS(status) == 0) return 0;
  }
  fprintf(stderr, "box: Permission denied (password).\n");
  return -1;
}

int main(void) {
  const char *fail = getenv("SFTPFAKE_FAIL"), *asks = getenv("SFTPFAKE_ASK"), *askpass = getenv("SSH_ASKPASS");
  if (fail && *fail) { fprintf(stderr, "ssh: connect to host stand-in port 22: Connection refused\n"); return 255; }
  if (asks && *asks && askpass && ask(askpass)) return 255;
  for (int i = 0; i < 64; i++) h[i].fd = -1;
  for (;;) {
    uint8_t head[4];
    for (size_t o = 0; o < 4;) { ssize_t k = read(0, head + o, 4 - o); if (k <= 0) return 0; o += (size_t)k; }
    inn = (size_t)head[0] << 24 | (size_t)head[1] << 16 | (size_t)head[2] << 8 | head[3];
    if (inn < 1 || inn > sizeof in) return 1;
    for (size_t o = 0; o < inn;) { ssize_t k = read(0, in + o, inn - o); if (k <= 0) return 1; o += (size_t)k; }
    at = 1;
    uint8_t type = in[0];
    if (type == INIT) { begin(VERSION, 3); finish(); continue; }
    uint32_t id = get32();
    struct stat st;
    struct timeval tv[2];
    int timed, i;
    if (type == REALPATH) {
      char *p = getstr(NULL), real[PATH_MAX];
      if (!realpath(*p ? p : ".", real)) { status(id, code_of(errno)); continue; }
      begin(NAME, id); put32(1); putbytes(real, strlen(real)); putbytes(real, strlen(real)); put32(0); finish();
    } else if (type == STAT || type == LSTAT) {
      char *p = getstr(NULL);
      if ((type == STAT ? stat(p, &st) : lstat(p, &st))) { status(id, code_of(errno)); continue; }
      begin(ATTRS, id); attrs(&st); finish();
    } else if (type == OPEN) {
      char *p = getstr(NULL);
      uint32_t pf = get32();
      skip_attrs(tv, &timed);
      int flags = (pf & 3) == 3 ? O_RDWR : pf & 2 ? O_WRONLY : O_RDONLY;
      if (pf & 4) flags |= O_APPEND;
      if (pf & 8) flags |= O_CREAT;
      if (pf & 16) flags |= O_TRUNC;
      if (pf & 32) flags |= O_EXCL;
      if ((i = free_handle()) < 0) { status(id, FAILURE); continue; }
      if (stat(p, &st) == 0 && S_ISDIR(st.st_mode)) { status(id, FAILURE); continue; }
      if ((h[i].fd = open(p, flags, 0644)) < 0) { status(id, code_of(errno)); continue; }
      give_handle(id, i);
    } else if (type == OPENDIR) {
      char *p = getstr(NULL);
      if ((i = free_handle()) < 0) { status(id, FAILURE); continue; }
      if (!(h[i].dir = opendir(p))) { status(id, code_of(errno)); continue; }
      snprintf(h[i].path, sizeof h[i].path, "%s", p);
      give_handle(id, i);
    } else if (type == CLOSE) {
      if ((i = handle_of()) < 0) { status(id, FAILURE); continue; }
      if (h[i].dir) closedir(h[i].dir); else close(h[i].fd);
      h[i].dir = NULL; h[i].fd = -1;
      status(id, OK);
    } else if (type == READ) {
      i = handle_of();
      uint64_t off = get64();
      uint32_t len = get32();
      if (i < 0 || h[i].fd < 0) { status(id, FAILURE); continue; }
      static uint8_t data[65536];
      if (len > sizeof data) len = sizeof data;
      ssize_t k = pread(h[i].fd, data, len, (off_t)off);
      if (k < 0) { status(id, code_of(errno)); continue; }
      if (k == 0) { status(id, END); continue; }
      begin(DATA, id); putbytes(data, (size_t)k); finish();
    } else if (type == WRITE) {
      i = handle_of();
      uint64_t off = get64();
      uint32_t len;
      const uint8_t *data = getbytes(&len);
      if (i < 0 || h[i].fd < 0) { status(id, FAILURE); continue; }
      status(id, pwrite(h[i].fd, data, len, (off_t)off) == (ssize_t)len ? OK : FAILURE);
    } else if (type == READDIR) {
      if ((i = handle_of()) < 0 || !h[i].dir) { status(id, FAILURE); continue; }
      struct dirent *d = readdir(h[i].dir);
      if (!d) { status(id, END); continue; }
      char full[PATH_MAX * 2];
      snprintf(full, sizeof full, "%s/%s", h[i].path, d->d_name);
      if (lstat(full, &st)) memset(&st, 0, sizeof st);
      begin(NAME, id); put32(1); putbytes(d->d_name, strlen(d->d_name)); putbytes(d->d_name, strlen(d->d_name)); attrs(&st); finish();
    } else if (type == REMOVE) status(id, unlink(getstr(NULL)) ? code_of(errno) : OK);
    else if (type == RMDIR) status(id, rmdir(getstr(NULL)) ? code_of(errno) : OK);
    else if (type == MKDIR) { char *p = getstr(NULL); skip_attrs(tv, &timed); status(id, mkdir(p, 0755) ? code_of(errno) : OK); }
    else if (type == RENAME) {
      char *from = getstr(NULL), *to = getstr(NULL);
      if (lstat(to, &st) == 0) { status(id, FAILURE); continue; }
      status(id, rename(from, to) ? code_of(errno) : OK);
    } else if (type == SETSTAT) {
      char *p = getstr(NULL);
      skip_attrs(tv, &timed);
      status(id, timed && utimes(p, tv) ? code_of(errno) : OK);
    } else status(id, UNSUPPORTED);
  }
}
