// build: -Ipackages/c/include packages/c/ossys.c packages/c/wimp.c
/* sshfs: a directory on an SSH server mounted in OSSys, read and written like any other. ssh (OpenSSH's, so
   ~/.ssh/config, the user's keys and ssh-agent apply) is run with its SFTP subsystem, and this program speaks SFTP
   (version 3) to it over the pipes and answers ServedFS's questions about the tree, which ServedFS mounts at the
   mount point (`servefs ... -at <mount point>`). Our own code, written from the SFTP draft (filexfer-02) and ServedFS's
   protocol.

   sshfs [user@]host:[dir] MOUNTPOINT [-p PORT] [-F CONFIG] [-i IDENTITY] [-C] [-f] [-d] [-o OPTION[,OPTION...]]...
   sshfs -u MOUNTPOINT        (fusermount -u MOUNTPOINT does the same)

   It connects, asks any password or passphrase as ssh does (on the terminal; with none, ssh-askpass, which is this
   program under that name: a box on the desktop), mounts, and goes on in the background (with -f, it stays in the
   foreground and prints the mount point once mounted, which is how Configure's Storage starts it). The mount goes
   when the connection ends, when it is killed, and with -u. A password is passed from the box to ssh and kept by
   neither this program nor OSSys.

   Options (-o): ro, rw; port=N; ssh_command=CMD (in place of ssh: words split at spaces; also the variable SSHFS_SSH);
   sftp_server=PATH (run that on the server in place of the subsystem); compression=yes|no; an option of ssh's own
   (a name beginning with a capital: IdentityFile=..., ServerAliveInterval=15) is passed to ssh as -o; FUSE's that
   mean nothing here (allow_other, reconnect, idmap=..., follow_symlinks...) are taken and left.

   The tree: files and directories; a symbolic link on the server is shown as what it leads to (one leading nowhere,
   as an empty file). Modes are not shown (ServedFS's own), times to the second. A file written is sent whole when it
   is closed (as ServedFS gives it), its time set after if one was asked for; a rename replaces what is at the new name
   (OpenSSH's posix-rename where the server has it). Reads ask for up to 32 pieces of 32 KiB at once.

   Run by Configure's Storage (SSHFS_STORAGE set: "connect", or "reconnect" when a connection that had ended is made
   again), its standard input is a pipe whose other end Storage holds: when that end closes (Storage has ended), this
   program ends and the mount goes. A password box says which folder and server it is for, and why it asks: ssh passes
   SSHFS_MOUNT, SSHFS_SERVER, SSHFS_PID and SSHFS_STORAGE, set here, on to ssh-askpass. Cancelled, ssh is ended, so it
   does not ask again, and "ssh-askpass: no password given" is said on standard error.

   Costs: one process (and ssh's) for each mount; ServedFS keeps a listing five seconds, so a change made on the
   server shows within that. Exit status 0, 1 when it cannot connect or mount, 2 for a wrong call. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <ossys.h>
#include <ossys/abi.h>
#include <ossys/wimp.h>

extern char **environ;

/* ServedFS's statuses and kinds. */
enum { ST_OK, ST_NOENT, ST_NOTDIR, ST_ISDIR, ST_IO, ST_ACCESS, ST_INVAL, ST_EXIST, ST_NOTEMPTY, ST_ROFS };
enum { K_FILE = 1, K_DIR = 2 };
/* SFTP version 3: packet types, open flags, attribute flags and statuses. */
enum { FXP_INIT = 1, FXP_VERSION, FXP_OPEN, FXP_CLOSE, FXP_READ, FXP_WRITE, FXP_LSTAT, FXP_FSTAT, FXP_SETSTAT, FXP_FSETSTAT,
       FXP_OPENDIR, FXP_READDIR, FXP_REMOVE, FXP_MKDIR, FXP_RMDIR, FXP_REALPATH, FXP_STAT, FXP_RENAME, FXP_READLINK, FXP_SYMLINK,
       FXP_STATUS = 101, FXP_HANDLE, FXP_DATA, FXP_NAME, FXP_ATTRS, FXP_EXTENDED = 200, FXP_EXTENDED_REPLY };
enum { FXF_READ = 1, FXF_WRITE = 2, FXF_APPEND = 4, FXF_CREAT = 8, FXF_TRUNC = 16, FXF_EXCL = 32 };
enum { ATTR_SIZE = 1, ATTR_UIDGID = 2, ATTR_PERMISSIONS = 4, ATTR_ACMODTIME = 8, ATTR_EXTENDED = 0x80000000u };
enum { FX_OK, FX_EOF, FX_NO_SUCH_FILE, FX_PERMISSION_DENIED, FX_FAILURE, FX_BAD_MESSAGE, FX_NO_CONNECTION, FX_CONNECTION_LOST, FX_OP_UNSUPPORTED };
/* What ServedFS asks for at most at once, a piece of it asked of the server, and how many pieces are asked ahead. */
#define PIECE (1u << 20)
#define CHUNK 32768u
#define AHEAD 32
/* The most a packet from the server may be (OpenSSH's limit is 256 KiB). */
#define MOST_PACKET (1u << 20)

static const char *me = "sshfs";
static int verbose;
/* Run by Configure's Storage: standard input is the pipe it holds. */
static int held;

static void *grab(size_t n) { void *p = calloc(1, n ? n : 1); if (!p) { fprintf(stderr, "%s: out of memory\n", me); exit(1); } return p; }
static void *regrab(void *p, size_t n) { p = realloc(p, n ? n : 1); if (!p) { fprintf(stderr, "%s: out of memory\n", me); exit(1); } return p; }
static uint32_t be32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static uint64_t be64(const uint8_t *p) { return (uint64_t)be32(p) << 32 | be32(p + 4); }
static uint32_t le32(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24; }
static uint64_t le64(const uint8_t *p) { return le32(p) | (uint64_t)le32(p + 4) << 32; }
static void put_le16(uint8_t *p, uint32_t v) { p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); }
static void put_le32(uint8_t *p, uint32_t v) { put_le16(p, v); put_le16(p + 2, v >> 16); }
static void put_le64(uint8_t *p, uint64_t v) { put_le32(p, (uint32_t)v); put_le32(p + 4, (uint32_t)(v >> 32)); }

static int write_all(int fd, const void *p, size_t n) {
  for (const uint8_t *b = p; n;) {
    ssize_t k = write(fd, b, n);
    if (k < 0 && errno == EINTR) continue;
    if (k <= 0) return -1;
    b += k; n -= (size_t)k;
  }
  return 0;
}

static int read_all(int fd, void *p, size_t n) {
  for (uint8_t *b = p; n;) {
    ssize_t k = read(fd, b, n);
    if (k < 0 && errno == EINTR) continue;
    if (k <= 0) return -1;
    b += k; n -= (size_t)k;
  }
  return 0;
}

static double now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

/* ---- Bytes being put together ----------------------------------------------------------------------------- */

typedef struct { uint8_t *p; size_t n, cap; } Buf;
static void b_room(Buf *b, size_t more) { if (b->n + more > b->cap) { b->cap = (b->n + more) * 2 + 64; b->p = regrab(b->p, b->cap); } }
static void b_put(Buf *b, const void *p, size_t n) { b_room(b, n); if (n) memcpy(b->p + b->n, p, n); b->n += n; }
static void b_u8(Buf *b, uint8_t v) { b_put(b, &v, 1); }
static void b_u32(Buf *b, uint32_t v) { uint8_t x[4] = { (uint8_t)(v >> 24), (uint8_t)(v >> 16), (uint8_t)(v >> 8), (uint8_t)v }; b_put(b, x, 4); }
static void b_u64(Buf *b, uint64_t v) { b_u32(b, (uint32_t)(v >> 32)); b_u32(b, (uint32_t)v); }
static void b_str(Buf *b, const void *p, size_t n) { b_u32(b, (uint32_t)n); b_put(b, p, n); }
static void b_cstr(Buf *b, const char *s) { b_str(b, s, strlen(s)); }

/* What a reply holds, read from its start. */
typedef struct { const uint8_t *p; size_t n, at; int bad; } Cur;
static uint32_t c_u32(Cur *c) { if (c->at + 4 > c->n) { c->bad = 1; c->at = c->n; return 0; } uint32_t v = be32(c->p + c->at); c->at += 4; return v; }
static uint64_t c_u64(Cur *c) { if (c->at + 8 > c->n) { c->bad = 1; c->at = c->n; return 0; } uint64_t v = be64(c->p + c->at); c->at += 8; return v; }
static const uint8_t *c_str(Cur *c, uint32_t *len) {
  *len = c_u32(c);
  if (c->bad || *len > c->n - c->at) { c->bad = 1; c->at = c->n; *len = 0; return (const uint8_t *)""; }
  const uint8_t *s = c->p + c->at;
  c->at += *len;
  return s;
}

/* ---- SFTP ------------------------------------------------------------------------------------------------- */

static int to_ssh = -1, from_ssh = -1;
static uint32_t next_id = 1;
static int posix_rename;            /* the server has OpenSSH's posix-rename@openssh.com */
static int lost;                    /* the connection has ended */

typedef struct { uint32_t flags, perm, mtime; uint64_t size; } Attrs;

static void parse_attrs(Cur *c, Attrs *a) {
  memset(a, 0, sizeof *a);
  a->flags = c_u32(c);
  if (a->flags & ATTR_SIZE) a->size = c_u64(c);
  if (a->flags & ATTR_UIDGID) { c_u32(c); c_u32(c); }
  if (a->flags & ATTR_PERMISSIONS) a->perm = c_u32(c);
  if (a->flags & ATTR_ACMODTIME) { c_u32(c); a->mtime = c_u32(c); }
  if (a->flags & ATTR_EXTENDED) {
    uint32_t n = c_u32(c), l;
    for (uint32_t i = 0; i < n && !c->bad; i++) { c_str(c, &l); c_str(c, &l); }
  }
}

/* Sends a request: its type, a new id (returned), and what follows. */
static uint32_t request(uint8_t type, const Buf *rest) {
  uint32_t id = next_id++;
  Buf b = { 0 };
  b_u32(&b, (uint32_t)(1 + 4 + (rest ? rest->n : 0)));
  b_u8(&b, type);
  b_u32(&b, id);
  if (rest) b_put(&b, rest->p, rest->n);
  if (!lost && write_all(to_ssh, b.p, b.n)) lost = 1;
  free(b.p);
  return id;
}

/* The next packet from the server: its type, id and what follows (in *body, which lasts until the next call). -1 if the
   connection has ended. */
static int reply(uint8_t *type, uint32_t *id, Cur *body) {
  static uint8_t *buf;
  static size_t cap;
  uint8_t head[4];
  if (lost || read_all(from_ssh, head, 4)) { lost = 1; return -1; }
  uint32_t n = be32(head);
  if (n < 1 || n > MOST_PACKET) { lost = 1; return -1; }
  if (n > cap) { cap = n; buf = regrab(buf, cap); }
  if (read_all(from_ssh, buf, n)) { lost = 1; return -1; }
  *type = buf[0];
  size_t at = 1;
  *id = 0;
  if (*type != FXP_VERSION) { if (n < 5) { lost = 1; return -1; } *id = be32(buf + 1); at = 5; }
  *body = (Cur){ buf + at, n - at, 0, 0 };
  return 0;
}

/* The reply to request `id` (each request is answered before the next question is asked, so a reply to another is a
   fault). */
static int reply_to(uint32_t id, uint8_t *type, Cur *body) {
  uint32_t got;
  if (reply(type, &got, body)) return -1;
  if (got != id) { lost = 1; return -1; }
  return 0;
}

/* A status reply's code (FX_FAILURE for a reply of another kind, -1 if the connection ended). */
static int status_of(uint8_t type, Cur *body) {
  if (type != FXP_STATUS) return FX_FAILURE;
  return (int)c_u32(body);
}

static int wait_status(uint32_t id) {
  uint8_t type;
  Cur body;
  if (reply_to(id, &type, &body)) return -1;
  return status_of(type, &body);
}

/* ServedFS's status for an SFTP one. */
static uint8_t served_status(int fx) {
  switch (fx) {
    case FX_OK: return ST_OK;
    case FX_NO_SUCH_FILE: return ST_NOENT;
    case FX_PERMISSION_DENIED: return ST_ACCESS;
    default: return ST_IO;
  }
}

static int sftp_stat(const char *path, int follow, Attrs *a) {
  Buf b = { 0 };
  b_cstr(&b, path);
  uint32_t id = request(follow ? FXP_STAT : FXP_LSTAT, &b);
  free(b.p);
  uint8_t type;
  Cur body;
  if (reply_to(id, &type, &body)) return -1;
  if (type != FXP_ATTRS) return status_of(type, &body);
  parse_attrs(&body, a);
  return body.bad ? FX_BAD_MESSAGE : FX_OK;
}

/* A handle, opened (a file, or with `dir` a directory). Its bytes in *h (malloc'd), or an SFTP status. */
static int sftp_open(const char *path, int dir, uint32_t flags, uint8_t **h, uint32_t *hlen) {
  Buf b = { 0 };
  b_cstr(&b, path);
  if (!dir) { b_u32(&b, flags); if (flags & FXF_CREAT) { b_u32(&b, ATTR_PERMISSIONS); b_u32(&b, 0644); } else b_u32(&b, 0); }
  uint32_t id = request(dir ? FXP_OPENDIR : FXP_OPEN, &b);
  free(b.p);
  uint8_t type;
  Cur body;
  if (reply_to(id, &type, &body)) return -1;
  if (type != FXP_HANDLE) return status_of(type, &body);
  uint32_t n;
  const uint8_t *s = c_str(&body, &n);
  if (body.bad) return FX_BAD_MESSAGE;
  *h = grab(n);
  memcpy(*h, s, n);
  *hlen = n;
  return FX_OK;
}

static int sftp_close(uint8_t *h, uint32_t hlen) {
  Buf b = { 0 };
  b_str(&b, h, hlen);
  uint32_t id = request(FXP_CLOSE, &b);
  free(b.p);
  return wait_status(id);
}

static int sftp_path_op(uint8_t type, const char *path, const Attrs *a) {
  Buf b = { 0 };
  b_cstr(&b, path);
  if (a) { b_u32(&b, a->flags); if (a->flags & ATTR_PERMISSIONS) b_u32(&b, a->perm); if (a->flags & ATTR_ACMODTIME) { b_u32(&b, a->mtime); b_u32(&b, a->mtime); } }
  uint32_t id = request(type, &b);
  free(b.p);
  return wait_status(id);
}

static int sftp_rename(const char *from, const char *to) {
  Buf b = { 0 };
  if (posix_rename) b_cstr(&b, "posix-rename@openssh.com");
  b_cstr(&b, from);
  b_cstr(&b, to);
  uint32_t id = request(posix_rename ? FXP_EXTENDED : FXP_RENAME, &b);
  free(b.p);
  return wait_status(id);
}

/* The server's whole path for one (its home for "."). Malloc'd, or NULL with *fx set. */
static char *sftp_realpath(const char *path, int *fx) {
  Buf b = { 0 };
  b_cstr(&b, path);
  uint32_t id = request(FXP_REALPATH, &b);
  free(b.p);
  uint8_t type;
  Cur body;
  if (reply_to(id, &type, &body)) { *fx = -1; return NULL; }
  if (type != FXP_NAME) { *fx = status_of(type, &body); return NULL; }
  uint32_t count = c_u32(&body), n;
  const uint8_t *s = c_str(&body, &n);
  if (body.bad || count < 1) { *fx = FX_BAD_MESSAGE; return NULL; }
  char *out = grab(n + 1);
  memcpy(out, s, n);
  return out;
}

/* Bytes `len` from `off` of an open file into out: how many (fewer only at its end), or -status. Up to AHEAD pieces
   are asked at once; a piece the server answers short is asked again for the rest. */
static long sftp_read(const uint8_t *h, uint32_t hlen, uint64_t off, uint32_t len, uint8_t *out) {
  uint32_t done = 0;
  while (done < len) {
    uint32_t ids[AHEAD], want[AHEAD], got[AHEAD];
    int n = 0, end = 0, fault = 0;
    for (uint32_t at = done; at < len && n < AHEAD; n++) {
      want[n] = len - at < CHUNK ? len - at : CHUNK;
      Buf b = { 0 };
      b_str(&b, h, hlen);
      b_u64(&b, off + at);
      b_u32(&b, want[n]);
      ids[n] = request(FXP_READ, &b);
      free(b.p);
      at += want[n];
    }
    /* (Every reply is taken, even after a short one, so that none is left to be taken for the next request.) */
    uint32_t pos = done;
    int whole = 1;
    for (int i = 0; i < n; i++) {
      uint8_t type;
      Cur body;
      got[i] = 0;
      if (reply_to(ids[i], &type, &body)) return -ST_IO;
      if (type == FXP_DATA) {
        uint32_t k;
        const uint8_t *s = c_str(&body, &k);
        if (k > want[i]) k = want[i];
        if (whole) { memcpy(out + pos, s, k); pos += k; got[i] = k; if (k < want[i]) whole = 0; }
      } else {
        int fx = status_of(type, &body);
        if (fx == FX_EOF) { if (whole) end = 1; whole = 0; }
        else if (whole) { fault = fx; whole = 0; }
      }
    }
    if (fault && pos == done) return -(long)served_status(fault);
    if (verbose) fprintf(stderr, "%s: read %u at %llu: %u%s\n", me, pos - done, (unsigned long long)(off + done), n, end ? " (end)" : fault ? " (fault)" : "");
    done = pos;
    if (end || fault) break;
  }
  return done;
}

/* A file written whole: made or emptied, its bytes sent AHEAD pieces at a time, closed. An SFTP status. */
static int sftp_write_file(const char *path, const uint8_t *data, size_t n) {
  uint8_t *h;
  uint32_t hlen;
  int fx = sftp_open(path, 0, FXF_WRITE | FXF_CREAT | FXF_TRUNC, &h, &hlen);
  if (fx) return fx;
  uint32_t ids[AHEAD];
  int bad = FX_OK;
  for (size_t at = 0; at < n && !lost;) {
    int k = 0;
    for (; k < AHEAD && at < n; k++) {
      size_t part = n - at < CHUNK ? n - at : CHUNK;
      Buf b = { 0 };
      b_str(&b, h, hlen);
      b_u64(&b, at);
      b_str(&b, data + at, part);
      ids[k] = request(FXP_WRITE, &b);
      free(b.p);
      at += part;
    }
    for (int i = 0; i < k; i++) { int s = wait_status(ids[i]); if (s && !bad) bad = s; }
    if (bad) break;
  }
  int closed = sftp_close(h, hlen);
  free(h);
  return lost ? -1 : bad ? bad : closed;
}

/* ---- The tree --------------------------------------------------------------------------------------------- */

static char *base;                 /* the server's directory the tree is */
static int writable;
static int served = -1;            /* ServedFS's connection */

/* The server's path for one in the tree. Malloc'd. */
static char *remote(const char *path) {
  size_t bl = strlen(base), pl = strlen(path);
  char *out = grab(bl + pl + 2);
  memcpy(out, base, bl);
  size_t o = bl;
  if (pl) { if (!o || out[o - 1] != '/') out[o++] = '/'; memcpy(out + o, path, pl); o += pl; }
  out[o] = 0;
  return out;
}

/* The file open for reading, kept from one piece to the next: let go when anything else is asked. */
static struct { char *path; uint8_t *h; uint32_t hlen; } reading;
static void reading_close(void) {
  if (reading.h) sftp_close(reading.h, reading.hlen);
  free(reading.h);
  free(reading.path);
  memset(&reading, 0, sizeof reading);
}

static void send_msg(uint8_t status, const void *rest, size_t n) {
  if (served < 0) return;
  uint8_t head[5];
  put_le32(head, (uint32_t)(n + 1));
  head[4] = status;
  if (write_all(served, head, 5) || (n && write_all(served, rest, n))) { close(served); served = -1; }
}

/* A kind for attributes: a directory, else a file. */
static int kind_of(const Attrs *a) { return (a->flags & ATTR_PERMISSIONS) && S_ISDIR(a->perm) ? K_DIR : K_FILE; }

static void answer_stat(const char *path) {
  char *r = remote(path);
  Attrs a;
  int fx = sftp_stat(r, 1, &a);
  free(r);
  if (fx) { send_msg(fx < 0 ? ST_IO : served_status(fx), 0, 0); return; }
  uint8_t out[17];
  out[0] = (uint8_t)kind_of(&a);
  put_le64(out + 1, kind_of(&a) == K_FILE ? a.size : 0);
  put_le64(out + 9, (uint64_t)a.mtime * 1000);
  send_msg(ST_OK, out, sizeof out);
}

static void answer_list(const char *path) {
  char *r = remote(path);
  uint8_t *h;
  uint32_t hlen;
  int fx = sftp_open(r, 1, 0, &h, &hlen);
  if (fx) {
    /* (A file is not a directory: said so, as ServedFS asks it.) */
    Attrs a;
    if (fx == FX_FAILURE && !sftp_stat(r, 1, &a) && kind_of(&a) == K_FILE) send_msg(ST_NOTDIR, 0, 0);
    else send_msg(fx < 0 ? ST_IO : served_status(fx), 0, 0);
    free(r);
    return;
  }
  Buf out = { 0 };
  for (;;) {
    Buf b = { 0 };
    b_str(&b, h, hlen);
    uint32_t id = request(FXP_READDIR, &b);
    free(b.p);
    uint8_t type;
    Cur body;
    if (reply_to(id, &type, &body)) break;
    if (type != FXP_NAME) break;            /* EOF, or a fault: what was read is the list */
    uint32_t count = c_u32(&body);
    /* (The names are kept before any is looked up again, as the reply's buffer is the next reply's.) */
    typedef struct { char *name; Attrs a; } One;
    One *got = grab((count ? count : 1) * sizeof *got);
    uint32_t k = 0;
    for (uint32_t i = 0; i < count && !body.bad; i++) {
      uint32_t nl, ll;
      const uint8_t *name = c_str(&body, &nl);
      c_str(&body, &ll);
      Attrs a;
      parse_attrs(&body, &a);
      if (body.bad || !nl || nl > 255 || (nl == 1 && name[0] == '.') || (nl == 2 && name[0] == '.' && name[1] == '.') || memchr(name, '/', nl)) continue;
      got[k].name = grab(nl + 1);
      memcpy(got[k].name, name, nl);
      got[k++].a = a;
    }
    for (uint32_t i = 0; i < k; i++) {
      Attrs a = got[i].a;
      if ((a.flags & ATTR_PERMISSIONS) && S_ISLNK(a.perm)) {
        /* A link: what it leads to, or an empty file if nothing. */
        Buf p = { 0 };
        b_put(&p, r, strlen(r));
        if (!p.n || p.p[p.n - 1] != '/') b_u8(&p, '/');
        b_put(&p, got[i].name, strlen(got[i].name) + 1);
        Attrs t;
        if (sftp_stat((char *)p.p, 1, &t) == FX_OK) a = t; else { a.perm = S_IFREG; a.size = 0; }
        free(p.p);
      }
      size_t nl = strlen(got[i].name);
      uint8_t e[19];
      e[0] = (uint8_t)kind_of(&a);
      put_le64(e + 1, kind_of(&a) == K_FILE ? a.size : 0);
      put_le64(e + 9, (uint64_t)a.mtime * 1000);
      put_le16(e + 17, (uint32_t)nl);
      b_put(&out, e, sizeof e);
      b_put(&out, got[i].name, nl);
      free(got[i].name);
    }
    free(got);
    if (lost) break;
  }
  sftp_close(h, hlen);
  free(h);
  free(r);
  if (lost) send_msg(ST_IO, 0, 0); else send_msg(ST_OK, out.p, out.n);
  free(out.p);
}

static void answer_read(const char *path, uint64_t off, uint32_t want) {
  static uint8_t *buf;
  if (!buf) buf = grab(PIECE);
  if (want > PIECE) want = PIECE;
  if (!reading.path || strcmp(reading.path, path)) {
    reading_close();
    char *r = remote(path);
    int fx = sftp_open(r, 0, FXF_READ, &reading.h, &reading.hlen);
    if (fx) {
      Attrs a;
      int dir = fx == FX_FAILURE && !sftp_stat(r, 1, &a) && kind_of(&a) == K_DIR;
      free(r);
      reading.h = NULL;
      send_msg(dir ? ST_ISDIR : fx < 0 ? ST_IO : served_status(fx), 0, 0);
      return;
    }
    free(r);
    reading.path = strdup(path);
  }
  long got = sftp_read(reading.h, reading.hlen, off, want, buf);
  if (got < 0) { send_msg((uint8_t)-got, 0, 0); reading_close(); }
  else send_msg(ST_OK, buf, (size_t)got);
}

static void answer_write(const char *path, const uint8_t *data, size_t n, uint64_t mtime_ms) {
  char *r = remote(path);
  int fx = sftp_write_file(r, data, n);
  if (!fx && mtime_ms) {
    Attrs a = { ATTR_ACMODTIME, 0, (uint32_t)(mtime_ms / 1000), 0 };
    sftp_path_op(FXP_SETSTAT, r, &a);
  }
  free(r);
  send_msg(fx < 0 ? ST_IO : served_status(fx), 0, 0);
}

static void answer_delete(const char *path) {
  char *r = remote(path);
  Attrs a;
  int fx = sftp_stat(r, 0, &a);
  if (!fx) fx = sftp_path_op((a.flags & ATTR_PERMISSIONS) && S_ISDIR(a.perm) ? FXP_RMDIR : FXP_REMOVE, r, NULL);
  free(r);
  send_msg(fx < 0 ? ST_IO : fx == FX_FAILURE && S_ISDIR(a.perm) ? ST_NOTEMPTY : served_status(fx), 0, 0);
}

static void answer_mkdir(const char *path) {
  char *r = remote(path);
  Attrs a = { ATTR_PERMISSIONS, 0755, 0, 0 };
  int fx = sftp_path_op(FXP_MKDIR, r, &a);
  if (fx == FX_FAILURE) { Attrs t; if (!sftp_stat(r, 0, &t)) fx = -2; }
  free(r);
  send_msg(fx == -2 ? ST_EXIST : fx < 0 ? ST_IO : served_status(fx), 0, 0);
}

static void answer_rename(const char *from, const char *to) {
  char *f = remote(from), *t = remote(to);
  int fx = sftp_rename(f, t);
  if (fx == FX_FAILURE && !posix_rename) {
    /* (SFTP 3's rename will not replace: a file at the new name goes first.) */
    Attrs a;
    if (!sftp_stat(t, 0, &a) && !((a.flags & ATTR_PERMISSIONS) && S_ISDIR(a.perm)) && !sftp_path_op(FXP_REMOVE, t, NULL)) fx = sftp_rename(f, t);
  }
  free(f);
  free(t);
  send_msg(fx < 0 ? ST_IO : served_status(fx), 0, 0);
}

static void answer_time(const char *path, uint64_t mtime_ms) {
  char *r = remote(path);
  Attrs a = { ATTR_ACMODTIME, 0, (uint32_t)(mtime_ms / 1000), 0 };
  int fx = sftp_path_op(FXP_SETSTAT, r, &a);
  free(r);
  send_msg(fx < 0 ? ST_IO : served_status(fx), 0, 0);
}

/* A path as ServedFS gives it, made safe: no "." or ".." or empty names. Malloc'd, or NULL. */
static char *tree_path(const uint8_t *p, size_t n) {
  char *out = grab(n + 1);
  size_t o = 0;
  for (size_t i = 0; i < n;) {
    size_t j = i;
    while (j < n && p[j] != '/') j++;
    size_t len = j - i;
    if (memchr(p + i, 0, len)) { free(out); return NULL; }
    if (len == 2 && p[i] == '.' && p[i + 1] == '.') { free(out); return NULL; }
    if (len && !(len == 1 && p[i] == '.')) { if (o) out[o++] = '/'; memcpy(out + o, p + i, len); o += len; }
    i = j + 1;
  }
  out[o] = 0;
  return out;
}

static void answer(const uint8_t *q, uint32_t n) {
  if (!n) return;
  uint8_t op = q[0];
  const uint8_t *p = q + 1, *data = NULL;
  uint32_t pn = n - 1, want = 0, dn = 0;
  uint64_t num = 0;
  if (op == 'R') { if (pn < 12) { send_msg(ST_IO, 0, 0); return; } num = le64(p); want = le32(p + 8); p += 12; pn -= 12; }
  if (op == 'T' || op == 'W') { if (pn < 8) { send_msg(ST_INVAL, 0, 0); return; } num = le64(p); p += 8; pn -= 8; }
  if (op == 'W' || op == 'N') {
    uint32_t l;
    if (pn < 4 || (l = le32(p)) > pn - 4) { send_msg(ST_INVAL, 0, 0); return; }
    data = p + 4 + l; dn = pn - 4 - l; p += 4; pn = l;
  }
  char *path = tree_path(p, pn);
  if (!path) { send_msg(ST_NOENT, 0, 0); return; }
  if (verbose) fprintf(stderr, "%s: asked %c %s\n", me, op, path);
  if (op != 'R') reading_close();
  int changes = op == 'W' || op == 'D' || op == 'M' || op == 'N' || op == 'T';
  if (changes && !writable) send_msg(ST_ROFS, 0, 0);
  else if (op == 'S') answer_stat(path);
  else if (op == 'L') answer_list(path);
  else if (op == 'R') answer_read(path, num, want);
  else if (op == 'W') answer_write(path, data, dn, num);
  else if (op == 'D') answer_delete(path);
  else if (op == 'M') answer_mkdir(path);
  else if (op == 'T') answer_time(path, num);
  else if (op == 'N') {
    char *to = tree_path(data, dn);
    if (to && *to && *path) answer_rename(path, to); else send_msg(ST_INVAL, 0, 0);
    free(to);
  } else send_msg(ST_IO, 0, 0);
  if (verbose) fprintf(stderr, "%s: answered %c%s\n", me, op, lost ? " (connection lost)" : "");
  free(path);
}

/* ---- Talking to the system -------------------------------------------------------------------------------- */

static void abstract_name(struct sockaddr_un *a, socklen_t *len, const char *name) {
  memset(a, 0, sizeof *a);
  a->sun_family = AF_UNIX;
  size_t n = strlen(name);
  if (n > sizeof a->sun_path - 2) n = sizeof a->sun_path - 2;
  memcpy(a->sun_path + 1, name, n);
  *len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + n);
}

static int connect_to(const char *name) {
  struct sockaddr_un a;
  socklen_t len;
  abstract_name(&a, &len, name);
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd >= 0 && connect(fd, (struct sockaddr *)&a, len)) { close(fd); fd = -1; }
  return fd;
}

/* A line read, waiting at most `ms`: its length, or -1. */
static int read_line(int fd, char *buf, size_t size, int ms) {
  size_t got = 0;
  double until = now_ms() + ms;
  while (got < size - 1) {
    struct pollfd pf = { fd, POLLIN, 0 };
    int left = (int)(until - now_ms());
    if (left <= 0 || poll(&pf, 1, left) <= 0) break;
    ssize_t k = read(fd, buf + got, size - 1 - got);
    if (k <= 0) break;
    got += (size_t)k;
    if (memchr(buf, '\n', got)) break;
  }
  buf[got] = 0;
  char *nl = strchr(buf, '\n');
  if (nl) *nl = 0;
  return got ? (int)strlen(buf) : -1;
}

/* Runs one of OSSys's *commands: its code, and what it printed in `said`; -1 if it could not be run. */
static int star_command(const char *line, char *said, size_t size) {
  static ossys_handle modules;
  int p[2];
  said[0] = 0;
  if ((!modules && ossys_lookup(OSSYS_KERNEL_MODULES, &modules) != 0) || pipe(p)) { snprintf(said, size, "%s", ossys_error()); return -1; }
  int32_t code = -1;
  ossys_kernel_error_t kerr;
  int r = ossys_kernel_modules_run_command(modules, line, (ossys_handle)ossys_fd_handle(p[1]), &code, &kerr);
  close(p[1]);
  size_t got = 0;
  for (ssize_t k; got < size - 1 && (k = read(p[0], said + got, size - 1 - got)) > 0;) got += (size_t)k;
  close(p[0]);
  said[got] = 0;
  if (r) { snprintf(said, size, "%s", kerr == OSSYS_KERNEL_ERROR_NOT_FOUND ? "ServedFS is not loaded" : "*servefs could not be run"); return -1; }
  return code;
}

/* The mount point's program is found by an abstract socket named from its path. */
static void socket_name(char *out, size_t size, const char *mount) {
  uint64_t h = 0xcbf29ce484222325ull;
  for (const char *c = mount; *c; c++) h = (h ^ (uint8_t)*c) * 0x100000001b3ull;
  snprintf(out, size, "sshfs-%016llx", (unsigned long long)h);
}

/* A path made whole and plain: from the working directory if relative, "." and ".." taken out; the real path if
   there is one. */
static int whole_path(const char *given, char *out, size_t size) {
  char real[PATH_MAX];
  if (realpath(given, real)) { snprintf(out, size, "%s", real); return 0; }
  char joined[PATH_MAX * 2];
  if (given[0] == '/') snprintf(joined, sizeof joined, "%s", given);
  else {
    char cwd[PATH_MAX];
    if (!getcwd(cwd, sizeof cwd)) return -1;
    snprintf(joined, sizeof joined, "%s/%s", cwd, given);
  }
  size_t o = 0;
  out[0] = 0;
  for (char *save, *part = strtok_r(joined, "/", &save); part; part = strtok_r(NULL, "/", &save)) {
    if (!strcmp(part, ".")) continue;
    if (!strcmp(part, "..")) { while (o && out[o - 1] != '/') o--; if (o) o--; out[o] = 0; continue; }
    if (o + strlen(part) + 2 > size) return -1;
    o += (size_t)snprintf(out + o, size - o, "/%s", part);
  }
  if (!o) snprintf(out, size, "/");
  return 0;
}

static volatile sig_atomic_t stop;
static void on_stop(int sig) { (void)sig; stop = 1; }
/* (Without SA_RESTART: a wait is cut short, so that the program hears it.) */
static void stop_on_signals(void) {
  struct sigaction sa;
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = on_stop;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);
}

/* Whether the holder's end of standard input has closed (anything written on it is passed over). */
static int holder_gone(void) {
  char b[64];
  ssize_t k = read(0, b, sizeof b);
  return k == 0 || (k < 0 && errno != EINTR && errno != EAGAIN);
}

/* Unmounts what this program mounted at `mount`: asks it to end, and waits for the mount to go. */
static int unmount(const char *given, int quiet) {
  char mount[PATH_MAX], sock[64], line[64];
  if (whole_path(given, mount, sizeof mount)) { fprintf(stderr, "%s: %s: %s\n", me, given, strerror(errno)); return 1; }
  socket_name(sock, sizeof sock, mount);
  /* (Looked at before asking: a look at the mount point once connected would wait for the program, which waits for
     the word.) */
  struct stat before;
  int had = !stat(mount, &before);
  int fd = connect_to(sock);
  if (fd < 0) { if (!quiet) fprintf(stderr, "%s: %s is not mounted by sshfs\n", me, mount); return 1; }
  signal(SIGPIPE, SIG_IGN);
  int k = write_all(fd, "end\n", 4) ? -1 : read_line(fd, line, sizeof line, 10000);
  close(fd);
  if (k < 0) { fprintf(stderr, "%s: the program serving %s did not answer\n", me, mount); return 1; }
  /* (ServedFS takes the mount away once the connection has closed: a moment later.) */
  for (int i = 0; had && i < 60; i++) {
    struct stat now;
    if (stat(mount, &now) || now.st_dev != before.st_dev) break;
    usleep(50000);
  }
  return 0;
}

/* ---- Asking for a password (ssh-askpass) ------------------------------------------------------------------ */

/* A process's parent, from /proc/<pid>/stat; -1 if it cannot be read. */
static pid_t parent_of(pid_t pid) {
  char path[64], buf[512];
  snprintf(path, sizeof path, "/proc/%d/stat", (int)pid);
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  ssize_t k = read(fd, buf, sizeof buf - 1);
  close(fd);
  if (k <= 0) return -1;
  buf[k] = 0;
  /* ("pid (name) state ppid ...": the name may hold anything, so the last ")" ends it.) */
  char *end = strrchr(buf, ')');
  char state;
  int ppid;
  return end && sscanf(end + 1, " %c %d", &state, &ppid) == 2 ? (pid_t)ppid : -1;
}

/* ssh runs this program as ssh-askpass when it has no terminal to ask on: the question in a window on the desktop. A
   secret is typed in a field that shows nothing of it; "confirm" (SSH_ASKPASS_PROMPT) is a yes or no; "none" a notice.
   Run for sshfs (SSHFS_MOUNT and SSHFS_SERVER set), the window says which folder and server it is for and why it asks.
   What is typed goes to standard output, for ssh, and nowhere else. The window goes if ssh ends meanwhile. Exit 1 if
   cancelled, or with no desktop; a password cancelled for sshfs also ends the ssh sshfs started (which would only ask
   again) and says so on standard error, where sshfs's starter reads it. */
static int askpass(int argc, char **argv) {
  const char *prompt = argc > 1 && argv[1][0] ? argv[1] : "Password:";
  const char *how = getenv("SSH_ASKPASS_PROMPT");
  const char *mount = getenv("SSHFS_MOUNT"), *server = getenv("SSHFS_SERVER"), *storage = getenv("SSHFS_STORAGE"), *by = getenv("SSHFS_PID");
  ossys_handle wimp, win;
  if (ossys_lookup(OSSYS_DESKTOP_WIMP, &wimp) != 0) { fprintf(stderr, "ssh-askpass: no desktop to ask on\n"); return 1; }
  int secret = !how || !*how, confirm = how && !strcmp(how, "confirm");
  int for_sshfs = mount && *mount && server && *server;
  const char *title = "SSH";
  char about[PATH_MAX + 768];
  about[0] = 0;
  if (for_sshfs && storage && !strcmp(storage, "reconnect")) {
    title = "SSH folder";
    snprintf(about, sizeof about, "The connection to %s ended; OSSys is connecting the folder %s again.", server, mount);
  } else if (for_sshfs && storage && *storage) {
    title = "SSH folder";
    snprintf(about, sizeof about, "OSSys is connecting the folder %s to %s.", mount, server);
  } else if (for_sshfs) {
    title = "sshfs";
    snprintf(about, sizeof about, "sshfs is connecting to %s, to mount it at %s.", server, mount);
  }
  if (about[0] && secret) strncat(about, " What you type goes to ssh alone and is not kept.", sizeof about - strlen(about) - 1);

  /* The window: what it is for, beside a padlock; ssh's own words, a line each; the field; the buttons, the last
     the default that Return presses. */
  enum { MOST = 24 };
  ossys_desktop_control_t c[MOST + 4];
  const char *none[] = { NULL }, *masked[] = { "secret" }, *beside[] = { "wrap", "padlock" };
  uint32_t n = 0;
  if (about[0]) c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_LABEL, "about", about, "", { beside, 2 } };
  char *words = strdup(prompt);
  int lines = 0;
  for (char *save, *line = strtok_r(words, "\r\n", &save); line && lines < MOST; line = strtok_r(NULL, "\r\n", &save), lines++) {
    static char names[MOST][12];
    snprintf(names[lines], sizeof names[lines], "prompt%d", lines);
    c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_LABEL, lines ? names[lines] : "prompt", line, "", { none, 0 } };
  }
  if (secret) c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_FIELD, "secret", "", "", { masked, 1 } };
  if (secret || confirm) c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "cancel", secret ? "Cancel" : "No", "", { none, 0 } };
  c[n++] = (ossys_desktop_control_t){ OSSYS_DESKTOP_CONTROL_KIND_BUTTON, "ok", secret ? (for_sshfs ? "Connect" : "OK") : confirm ? "Yes" : "OK", "", { none, 0 } };
  int made = ossys_desktop_wimp_create_form(wimp, title, (ossys_desktop_control_list_t){ c, n }, &win, NULL);
  free(words);
  if (made != 0) return 1;

  pid_t parent = getppid();
  int answer = -1;
  while (answer < 0) {
    ossys_desktop_event_t e;
    /* (Looked at once a second: the ssh that asked may have ended, and then nobody waits for the answer.) */
    ossys_wimp_poll(1000, &e);
    if (e.kind == OSSYS_DESKTOP_EVENT_KIND_NONE) {
      if (parent > 1 && (getppid() != parent || (kill(parent, 0) && errno == ESRCH))) { ossys_desktop_window_close(win); return 1; }
      continue;
    }
    if (e.kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED) answer = 0;
    else if (e.kind == OSSYS_DESKTOP_EVENT_KIND_FORM_BUTTON && !strcmp(e.text, "cancel")) answer = 0;
    else if (e.kind == OSSYS_DESKTOP_EVENT_KIND_FORM_BUTTON && !strcmp(e.text, "ok")) answer = 1;
  }
  if (!answer) {
    ossys_desktop_window_close(win);
    if (secret && for_sshfs) {
      /* (ssh would ask again, as for a password refused: the ssh of this sshfs is ended, and nothing else.) */
      fprintf(stderr, "ssh-askpass: no password given\n");
      if (by && parent > 1 && parent_of(parent) == (pid_t)atoi(by)) kill(parent, SIGTERM);
    }
    return 1;
  }
  if (!secret) {
    ossys_desktop_window_close(win);
    if (confirm) printf("yes\n");
    return 0;
  }
  ossys_string_string_tuple_list_t values = { NULL, 0 };
  if (ossys_desktop_window_get_values(win, &values) != 0) return 1;
  for (uint32_t i = 0; i < values.len; i++) {
    if (strcmp(values.items[i].f0, "secret")) continue;
    printf("%s\n", values.items[i].f1);
    fflush(stdout);
    ossys_desktop_window_close(win);
    return 0;
  }
  return 1;
}

/* ---- Connecting ------------------------------------------------------------------------------------------- */

typedef struct { char **v; int n, cap; } Args;
static void arg(Args *a, const char *s) {
  if (a->n + 2 > a->cap) { a->cap = a->cap * 2 + 16; a->v = regrab(a->v, (size_t)a->cap * sizeof *a->v); }
  a->v[a->n++] = strdup(s);
  a->v[a->n] = NULL;
}
/* Words separated by spaces, each an argument. */
static void words(Args *a, const char *s) {
  char *copy = strdup(s);
  for (char *save, *w = strtok_r(copy, " \t", &save); w; w = strtok_r(NULL, " \t", &save)) arg(a, w);
  free(copy);
}

static pid_t ssh_pid = -1;

/* ssh started, its standard input and output our pipes, its errors ours. 0, or -1 having said why. */
static int start_ssh(Args *ssh) {
  int in[2], out[2];
  if (pipe(in) || pipe(out)) { fprintf(stderr, "%s: %s\n", me, strerror(errno)); return -1; }
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_adddup2(&fa, in[0], 0);
  posix_spawn_file_actions_adddup2(&fa, out[1], 1);
  posix_spawn_file_actions_addclose(&fa, in[1]);
  posix_spawn_file_actions_addclose(&fa, out[0]);
  /* With no terminal to ask a password on, ssh asks through the desktop (this program as ssh-askpass). */
  int tty = open("/dev/tty", O_RDWR | O_CLOEXEC);
  if (tty >= 0) close(tty);
  else if (!getenv("SSH_ASKPASS") && !access("/bin/ssh-askpass", X_OK)) { setenv("SSH_ASKPASS", "/bin/ssh-askpass", 1); setenv("SSH_ASKPASS_REQUIRE", "force", 1); }
  if (verbose) { fprintf(stderr, "%s: running", me); for (int i = 0; i < ssh->n; i++) fprintf(stderr, " %s", ssh->v[i]); fprintf(stderr, "\n"); }
  int r = posix_spawnp(&ssh_pid, ssh->v[0], &fa, NULL, ssh->v, environ);
  posix_spawn_file_actions_destroy(&fa);
  close(in[0]);
  close(out[1]);
  if (r) { fprintf(stderr, "%s: %s cannot be started: %s\n", me, ssh->v[0], strerror(r)); close(in[1]); close(out[0]); return -1; }
  to_ssh = in[1];
  from_ssh = out[0];
  fcntl(to_ssh, F_SETFD, FD_CLOEXEC);
  fcntl(from_ssh, F_SETFD, FD_CLOEXEC);
  return 0;
}

/* Waits for ssh's first word, while it connects and perhaps asks a password: 0, or -1 if this program is to stop
   meanwhile (a signal, or the holder's end closing). */
static int wait_for_ssh(void) {
  for (;;) {
    struct pollfd pf[2] = { { from_ssh, POLLIN, 0 }, { 0, POLLIN, 0 } };
    int r = poll(pf, held ? 2 : 1, -1);
    if (stop) return -1;
    if (r < 0 && errno != EINTR) return 0;
    if (r <= 0) continue;
    if (held && pf[1].revents && holder_gone()) return -1;
    if (pf[0].revents) return 0;
  }
}

/* SFTP's opening: version 3, and the extensions the server offers. 0, or -1 having said why (nothing, if stopped). */
static int sftp_init(const char *host) {
  uint8_t init[9] = { 0, 0, 0, 5, FXP_INIT, 0, 0, 0, 3 };
  uint8_t type;
  uint32_t id;
  Cur body;
  if (write_all(to_ssh, init, sizeof init) == 0 && wait_for_ssh()) { if (ssh_pid > 0) kill(ssh_pid, SIGTERM); return -1; }
  if (reply(&type, &id, &body) || type != FXP_VERSION) {
    fprintf(stderr, "%s: %s: the connection ended (or the server has no SFTP)\n", me, host);
    return -1;
  }
  uint32_t version = c_u32(&body);
  if (version < 3) { fprintf(stderr, "%s: %s: SFTP version %u is too old\n", me, host, version); return -1; }
  while (body.at < body.n && !body.bad) {
    uint32_t nl, dl;
    const uint8_t *name = c_str(&body, &nl);
    c_str(&body, &dl);
    if (nl == 24 && !memcmp(name, "posix-rename@openssh.com", 24)) posix_rename = 1;
  }
  return 0;
}

/* What -u and the background serving share: everything the tree needs to be served. */
typedef struct { char mount[PATH_MAX], sock[64], label[256]; int foreground, ready; } Serving;

/* Serves the tree until the connection, ServedFS's or ssh's, ends, or -u or a signal asks: 0, or 1 having said why. */
static int serve(Serving *s) {
  int listener = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  struct sockaddr_un addr;
  socklen_t alen;
  abstract_name(&addr, &alen, s->sock);
  char said[PATH_MAX + 256], line[PATH_MAX * 2 + 384];
  if (listener < 0 || bind(listener, (struct sockaddr *)&addr, alen) || listen(listener, 8)) {
    snprintf(said, sizeof said, "%s %s", s->mount, errno == EADDRINUSE ? "is mounted already" : "cannot be served (no socket)");
    goto failed;
  }
  snprintf(line, sizeof line, "servefs @%s \"%s\"%s -at \"%s\"", s->sock, s->label, writable ? " -rw" : "", s->mount);
  int code = star_command(line, said, sizeof said);
  if (code != 0 || said[0] != '/') {
    size_t sl = strlen(said);
    while (sl && said[sl - 1] == '\n') said[--sl] = 0;
    if (!strncmp(said, "servefs: ", 9)) memmove(said, said + 9, strlen(said + 9) + 1);
    if (!*said) snprintf(said, sizeof said, "ServedFS did not say why");
    goto failed;
  }
  served = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
  if (served < 0) { snprintf(said, sizeof said, "ServedFS did not connect"); goto failed; }
  signal(SIGPIPE, SIG_IGN);
  stop_on_signals();
  if (s->foreground) { printf("%s\n", s->mount); fflush(stdout); }
  if (s->ready >= 0) {
    write_all(s->ready, "ok\n", 3);
    /* (In the background now: nothing more is said on the terminal it came from.) */
    int null = open("/dev/null", O_RDWR);
    close(s->ready);
    if (null >= 0) { dup2(null, 0); dup2(null, 1); dup2(null, 2); if (null > 2) close(null); }
  }

  uint8_t *buf = grab(65536);
  size_t cap = 65536, len = 0;
  /* (Run by Storage, standard input is watched too: its holder's end closing ends this.) */
  int watch = held && s->foreground;
  while (!stop && served >= 0 && !lost) {
    struct pollfd pf[4] = { { served, POLLIN, 0 }, { listener, POLLIN, 0 }, { from_ssh, POLLIN, 0 }, { 0, POLLIN, 0 } };
    int ready = poll(pf, watch ? 4 : 3, -1);
    if (ready < 0 && errno != EINTR) break;
    if (ready <= 0) continue;
    /* (Nothing is asked of the server between questions: anything from it now is its end.) */
    if (pf[2].revents) break;
    if (watch && pf[3].revents && holder_gone()) break;
    if (pf[0].revents) {
      if (len + 65536 > cap) { cap *= 2; buf = regrab(buf, cap); }
      ssize_t k = read(served, buf + len, cap - len);
      if (k <= 0) { if (k < 0 && errno == EINTR) continue; break; }
      len += (size_t)k;
      size_t at = 0;
      while (len - at >= 4) {
        uint32_t n = le32(buf + at);
        if (len - at - 4 < n) { if (4 + (size_t)n > cap) { cap = 4 + (size_t)n + 65536; buf = regrab(buf, cap); } break; }
        answer(buf + at + 4, n);
        at += 4 + (size_t)n;
      }
      memmove(buf, buf + at, len - at);
      len -= at;
    }
    if (pf[1].revents) {
      /* Another sshfs for this mount point: where (the mount), end (-u). */
      int c = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
      char word[64];
      if (c >= 0 && read_line(c, word, sizeof word, 1000) >= 0) {
        if (!strcmp(word, "where")) { snprintf(line, sizeof line, "%s\n", s->mount); write_all(c, line, strlen(line)); }
        else if (!strcmp(word, "end")) { stop = 1; if (served >= 0) close(served); served = -1; write_all(c, "ok\n", 3); }
      }
      if (c >= 0) close(c);
    }
  }
  reading_close();
  if (served >= 0) close(served);
  if (lost && verbose) fprintf(stderr, "%s: the connection to the server ended\n", me);
  close(to_ssh);
  if (ssh_pid > 0) kill(ssh_pid, SIGTERM);
  return 0;

failed:
  if (s->ready >= 0) { size_t n = strlen(said); said[n] = '\n'; write_all(s->ready, said, n + 1); }
  else fprintf(stderr, "%s: %s\n", me, said);
  close(to_ssh);
  if (ssh_pid > 0) kill(ssh_pid, SIGTERM);
  return 1;
}

static void usage(FILE *to) {
  fprintf(to, "usage: sshfs [user@]host:[dir] MOUNTPOINT [-p PORT] [-F CONFIG] [-i IDENTITY] [-C] [-f] [-d] [-o OPTION[,...]]\n"
              "       sshfs -u MOUNTPOINT\n"
              "Mounts a directory of an SSH server (through ssh's SFTP) at MOUNTPOINT. Options: ro, port=N, ssh_command=CMD,\n"
              "sftp_server=PATH, compression=yes|no, and ssh's own (IdentityFile=..., ServerAliveInterval=15...).\n");
}

int main(int argc, char **argv) {
  const char *slash = strrchr(argv[0], '/');
  const char *called = slash ? slash + 1 : argv[0];
  if (!strcmp(called, "ssh-askpass")) return askpass(argc, argv);

  /* The background half: the connection made by the program the user ran, handed over as descriptors 3 and 4, its
     answer to go on 5. "--serve <server's directory> <mount point> <label> <rw|ro> <posix-rename 0|1> <ssh's pid>". */
  if (argc == 8 && !strcmp(argv[1], "--serve")) {
    setsid();
    to_ssh = 3; from_ssh = 4;
    base = argv[2];
    writable = !strcmp(argv[5], "rw");
    posix_rename = !strcmp(argv[6], "1");
    ssh_pid = (pid_t)atoi(argv[7]);
    Serving s = { .foreground = 0, .ready = 5 };
    snprintf(s.mount, sizeof s.mount, "%s", argv[3]);
    snprintf(s.label, sizeof s.label, "%s", argv[4]);
    socket_name(s.sock, sizeof s.sock, s.mount);
    return serve(&s);
  }

  int unmounting = 0, quiet = 0, foreground = 0, compress = 0;
  const char *remote_spec = NULL, *mount_given = NULL, *port = NULL, *config = NULL, *identity = NULL, *command = getenv("SSHFS_SSH"), *server = NULL;
  Args sshopts = { 0 };
  writable = 1;
  if (!strcmp(called, "fusermount")) me = "fusermount";
  for (int i = 1; i < argc; i++) {
    const char *a = argv[i];
    const char *value = NULL;
    if (a[0] != '-' || !a[1]) {
      if (!remote_spec && !unmounting) remote_spec = a;
      else if (!mount_given) mount_given = a;
      else { usage(stderr); return 2; }
      continue;
    }
    char flag = a[1];
    if (strchr("opFi", flag)) {
      value = a[2] ? a + 2 : i + 1 < argc ? argv[++i] : NULL;
      if (!value) { fprintf(stderr, "%s: -%c needs a value\n", me, flag); return 2; }
    }
    if (flag == 'u') unmounting = 1;
    else if (flag == 'q' || flag == 'z') quiet |= flag == 'q';
    else if (flag == 'f') foreground = 1;
    else if (flag == 'd') { foreground = 1; verbose = 1; }
    else if (flag == 'C') compress = 1;
    else if (flag == 'p') port = value;
    else if (flag == 'F') config = value;
    else if (flag == 'i') identity = value;
    else if (flag == 'h' || !strcmp(a, "--help")) { usage(stdout); return 0; }
    else if (flag == 'V' || !strcmp(a, "--version")) { printf("sshfs (OSSys) 1.1, SFTP version 3\n"); return 0; }
    else if (flag == 'o') {
      char *list = strdup(value);
      for (char *save, *o = strtok_r(list, ",", &save); o; o = strtok_r(NULL, ",", &save)) {
        char *eq = strchr(o, '=');
        if (!strcmp(o, "ro")) writable = 0;
        else if (!strcmp(o, "rw")) writable = 1;
        else if (!strncmp(o, "port=", 5)) port = strdup(o + 5);
        else if (!strncmp(o, "ssh_command=", 12)) command = strdup(o + 12);
        else if (!strncmp(o, "sftp_server=", 12)) server = strdup(o + 12);
        else if (!strncmp(o, "compression=", 12)) compress = !strcmp(o + 12, "yes");
        else if (o[0] >= 'A' && o[0] <= 'Z' && eq) { arg(&sshopts, "-o"); arg(&sshopts, o); }
        else if (verbose) fprintf(stderr, "%s: option %s means nothing here: taken and left\n", me, o);
      }
      free(list);
    } else { usage(stderr); return 2; }
  }
  if (unmounting) {
    if (!mount_given && remote_spec) mount_given = remote_spec;
    if (!mount_given) { usage(stderr); return 2; }
    return unmount(mount_given, quiet);
  }
  if (!remote_spec || !mount_given) { usage(argc == 1 ? stdout : stderr); return argc == 1 ? 0 : 2; }

  /* [user@]host:[dir], the host perhaps [an IPv6 address]. */
  const char *colon = remote_spec[0] == '[' || strchr(remote_spec, '[') ? strchr(strchr(remote_spec, ']') ? strchr(remote_spec, ']') : remote_spec, ':') : strchr(remote_spec, ':');
  if (!colon || colon == remote_spec || remote_spec[0] == '-') { fprintf(stderr, "%s: %s: give the server as [user@]host:[dir]\n", me, remote_spec); return 2; }
  char host[512];
  snprintf(host, sizeof host, "%.*s", (int)(colon - remote_spec), remote_spec);
  /* (ssh takes [::1] as ::1.) */
  char *lb = strchr(host, '['), *rb = strchr(host, ']');
  if (lb && rb && rb > lb) { memmove(rb, rb + 1, strlen(rb)); memmove(lb, lb + 1, strlen(lb)); }
  const char *dir = *(colon + 1) ? colon + 1 : ".";

  Serving s = { .foreground = foreground, .ready = -1 };
  if (whole_path(mount_given, s.mount, sizeof s.mount) || strchr(s.mount, '"')) { fprintf(stderr, "%s: %s: not a path that can be mounted at\n", me, mount_given); return 1; }
  socket_name(s.sock, sizeof s.sock, s.mount);
  int there = connect_to(s.sock);
  if (there >= 0) { close(there); fprintf(stderr, "%s: %s is mounted already\n", me, s.mount); return 1; }
  snprintf(s.label, sizeof s.label, "%s:%s", host, dir);
  for (char *c = s.label; *c; c++) if (*c == '"' || *c < 32) *c = '_';

  /* What a password box says (ssh passes its environment to ssh-askpass), and Storage's holder. */
  const char *storage = getenv("SSHFS_STORAGE");
  held = storage && *storage && foreground;
  char pid_text[16];
  snprintf(pid_text, sizeof pid_text, "%d", (int)getpid());
  setenv("SSHFS_MOUNT", s.mount, 1);
  setenv("SSHFS_SERVER", host, 1);
  setenv("SSHFS_PID", pid_text, 1);
  stop_on_signals();

  Args ssh = { 0 };
  words(&ssh, command && *command ? command : "ssh");
  arg(&ssh, "-x"); arg(&ssh, "-a"); arg(&ssh, "-oClearAllForwardings=yes");
  if (port) { arg(&ssh, "-p"); arg(&ssh, port); }
  if (config) { arg(&ssh, "-F"); arg(&ssh, config); }
  if (identity) { arg(&ssh, "-i"); arg(&ssh, identity); }
  if (compress) arg(&ssh, "-C");
  for (int i = 0; i < sshopts.n; i++) arg(&ssh, sshopts.v[i]);
  if (!server) arg(&ssh, "-s");
  arg(&ssh, host);
  arg(&ssh, server ? server : "sftp");
  if (start_ssh(&ssh) || sftp_init(host)) return 1;
  int fx;
  base = sftp_realpath(dir, &fx);
  Attrs a;
  if (!base || (fx = sftp_stat(base, 1, &a))) {
    fprintf(stderr, "%s: %s:%s: %s\n", me, host, dir, fx == FX_NO_SUCH_FILE ? "No such file or directory" : fx == FX_PERMISSION_DENIED ? "Permission denied" : "cannot be reached");
    close(to_ssh);
    return 1;
  }
  if (kind_of(&a) != K_DIR) { fprintf(stderr, "%s: %s:%s: Not a directory\n", me, host, dir); close(to_ssh); return 1; }
  if (stop) { close(to_ssh); kill(ssh_pid, SIGTERM); return 1; }
  if (foreground) return serve(&s);

  /* Into the background: a second of this program takes the connection over and serves the tree, and this one says
     how the mount went and ends, as a mount command does. */
  int ready[2];
  if (pipe(ready)) { fprintf(stderr, "%s: %s\n", me, strerror(errno)); return 1; }
  char pid[16];
  snprintf(pid, sizeof pid, "%d", (int)ssh_pid);
  char self[PATH_MAX];
  ssize_t sl = readlink("/proc/self/exe", self, sizeof self - 1);
  if (sl > 0) self[sl] = 0; else snprintf(self, sizeof self, "%s", slash ? argv[0] : "/bin/sshfs");
  char *child[] = { self, "--serve", base, s.mount, s.label, writable ? "rw" : "ro", posix_rename ? "1" : "0", pid, NULL };
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
  posix_spawn_file_actions_adddup2(&fa, to_ssh, 3);
  posix_spawn_file_actions_adddup2(&fa, from_ssh, 4);
  posix_spawn_file_actions_adddup2(&fa, ready[1], 5);
  pid_t server_pid;
  int r = posix_spawn(&server_pid, self, &fa, NULL, child, environ);
  posix_spawn_file_actions_destroy(&fa);
  close(ready[1]);
  close(to_ssh);
  close(from_ssh);
  if (r) { fprintf(stderr, "%s: cannot go on in the background: %s\n", me, strerror(r)); kill(ssh_pid, SIGTERM); return 1; }
  char said[PATH_MAX + 256];
  int k = read_line(ready[0], said, sizeof said, 120000);
  close(ready[0]);
  if (k < 0) { fprintf(stderr, "%s: %s: the mount did not come\n", me, s.mount); return 1; }
  if (strcmp(said, "ok")) { fprintf(stderr, "%s: %s\n", me, said); return 1; }
  return 0;
}
