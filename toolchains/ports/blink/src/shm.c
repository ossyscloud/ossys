// Memory shared between Linux programs of one confinement tree, for Blink on OSSys. Part of OSSys's Blink port; ISC
// licence, as Blink (ADR 0109).
//
// OSSys's processes share no memory: each is a WebAssembly instance with its own. What they can share is the system's
// one shared buffer, of which the Sync module hands out regions (ossys:sync/regions), reached by a handle and an
// offset through the personality's imports (ossys/shared.h). Here a guest's shared mappings are pages of such regions:
// mmap(MAP_SHARED) of anonymous memory (a region of its own, which fork passes on), of a file (the region the tree's
// scope keys by the file's device and inode, filled from the file by the first to map it and written back at msync,
// munmap, exit and exec), of a file in /dev/shm (a directory of the tree's own under /tmp, its regions kept by name
// until unlinked and never written to the file), and System V's segments (shmget, shmat, shmdt, shmctl). The Sync
// module keeps keys, names and ids within the tree's scope: another tree, or a program of OSSys's own, does not see
// them.
//
// A shared page's entry (shm.h) has PAGE_U clear, so a guest's access fails the test every access makes anyway
// (LookupAddress2's `(entry & mask) != need`) and comes here: nothing is added to the path of an access to private
// memory. Here the page is copied from the region into a buffer of the thread's for the length of the instruction,
// and at its end (CommitStash, which the interpreter and translated code call after any instruction that set
// m->stashaddr) the bytes the instruction changed are written back. Each instruction that touches shared memory
// holds the tree's lock (a word in a region of the scope's own, keyed ".blink-lock") from its first touch to its end:
// so every instruction, locked or not, cmpxchg16b and an operand that crosses a page included, is atomic with
// respect to every other instruction of the tree on shared memory, and they are seen in one order by all (the lock is
// taken and given with sequentially consistent atomics). A system call does not hold it while it waits: what it
// reads of a shared page is copied without the lock, and what it changed is written back under the lock, byte by
// byte, at its end. A holder that died holding the lock (killed between two of its own instructions' ends) is found
// by kill(pid, 0) after 100 ms and the lock taken from it.
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <ossys/shared.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#include "blink/assert.h"
#include "blink/bus.h"
#include "blink/endian.h"
#include "blink/errno.h"
#include "blink/flag.h"
#include "blink/linux.h"
#include "blink/machine.h"
#include "blink/macros.h"
#include "blink/shm.h"
#include "blink/syscall.h"
#include "blink/thread.h"
#include "blink/tunables.h"

__attribute__((import_module("ossys"), import_name("shared_lock"))) int __ossys_shared_lock(int, u32, int, int);
__attribute__((import_module("ossys"), import_name("shared_unlock"))) int __ossys_shared_unlock(int, u32);

// OSSys's region call's operations beyond shared.h's (packages/personalities/src/posix.ts, REGION).
enum { kKeyed = 7, kUnkeep = 8, kScope = 9, kShmget = 10, kShmat = 11, kShmctl = 12, kShmlist = 13 };
enum { kShmctlRmid = 0, kShmctlSet = 1, kShmctlStat = 2 };

enum { kFree, kAnon, kFile, kKept, kSysv };

// What a shared mapping maps: its region's handle and size, what kind it is, whether it may be written (a file opened
// for reading alone may not), the file's descriptor (dup'd, for writing back) and the offset of the mapping's first
// page in the file, and how many page entries refer to it (it goes with the last).
struct ShmSlot {
  int kind;
  int handle;
  u32 size;
  bool maywrite;
  int fd;
  i64 fileoff;
  i64 pages;
  long refs;
};

static struct ShmSlot g_slot[kShmSlots];
static pthread_mutex_t g_slotlock = PTHREAD_MUTEX_INITIALIZER;
static int g_lockh = -1;
static char g_shmdir[96];

// A page touched by the instruction under way: where it is in its region, its copy, and the copy as it was read.
struct ShmTouch {
  i64 page;
  int handle;
  u32 off;
  u32 len;
  bool rw;
  u8 *data;
  u8 *twin;
};

static _Thread_local struct ShmTouch *t_touch;
static _Thread_local int t_n, t_cap;
static _Thread_local bool t_locked;

static bool InSyscall(struct Machine *m) {
  return m->insyscall || m->sysdepth;
}

static int LockHandle(void) {
  int h;
  if (g_lockh >= 0) return g_lockh;
  LOCK(&g_slotlock);
  if (g_lockh < 0 && (h = (int)syscall(OSSYS_SYS_SHARED, kKeyed, ".blink-lock", 64, 1)) >= 0) g_lockh = h;
  UNLOCK(&g_slotlock);
  return g_lockh;
}

static void ShmLock(void) {
  int h, me, r;
  if ((h = LockHandle()) < 0) return;
  me = getpid();
  for (;;) {
    if (!(r = __ossys_shared_lock(h, 0, me, 100))) break;
    if (r > 0 && r != me && kill(r, 0) == -1 && errno == ESRCH &&
        (ossys_shared_cas32(h, 0, r, me) == r || ossys_shared_cas32(h, 0, r | 0x40000000, me) == (r | 0x40000000)))
      break;
  }
  t_locked = true;
}

static void ShmUnlock(void) {
  if (!t_locked) return;
  __ossys_shared_unlock(g_lockh, 0);
  t_locked = false;
}

bool ShmAllows(u64 entry, u64 mask, u64 need) {
  if (entry & PAGE_SHMR) entry |= PAGE_U;
  return (entry & mask) == need;
}

u8 *ShmLookup(struct Machine *m, i64 virt, u64 entry, u64 mask, u64 need) {
  int i;
  u32 size;
  i64 page;
  struct ShmTouch *t;
  if (!ShmAllows(entry, mask, need)) {
    m->segvcode = SEGV_ACCERR_LINUX;
    return (u8 *)efault0();
  }
  page = virt & -4096;
  for (i = 0; i < t_n; ++i) {
    if (t_touch[i].page == page) {
      return t_touch[i].data + (virt & 4095);
    }
  }
  if (t_n == t_cap) {
    int cap = t_cap ? t_cap * 2 : 8;
    struct ShmTouch *more = (struct ShmTouch *)realloc(t_touch, cap * sizeof(*more));
    if (!more) return (u8 *)efault0();
    for (i = t_cap; i < cap; ++i) {
      more[i].data = (u8 *)malloc(4096);
      more[i].twin = (u8 *)malloc(4096);
      unassert(more[i].data && more[i].twin);
    }
    t_touch = more;
    t_cap = cap;
  }
  t = t_touch + t_n;
  t->page = page;
  t->handle = g_slot[SHM_SLOT(entry)].handle;
  size = g_slot[SHM_SLOT(entry)].size;
  t->off = SHM_INDEX(entry) * 4096;
  t->len = t->off < size ? MIN(4096, size - t->off) : 0;
  t->rw = !!(entry & PAGE_RW);
  if (!InSyscall(m) && !t_locked) ShmLock();
  if (!t->len || __ossys_shared_read(t->handle, t->off, t->data, t->len) < 0) {
    // (The region went under us: another thread unmapped the page.)
    m->segvcode = SEGV_MAPERR_LINUX;
    return (u8 *)efault0();
  }
  if (t->len < 4096) memset(t->data + t->len, 0, 4096 - t->len);
  if (t->rw) __builtin_memcpy(t->twin, t->data, 4096);
  ++t_n;
  if (!m->stashaddr) m->stashaddr = kShmOnly;
  return t->data + (virt & 4095);
}

// Whether the 64 bytes at i of two pages differ.
static inline bool Differ(const u8 *a, const u8 *b, u32 i) {
  u64 x[8], y[8], d = 0;
  int k;
  __builtin_memcpy(x, a + i, 64);
  __builtin_memcpy(y, b + i, 64);
  for (k = 0; k < 8; ++k) d |= x[k] ^ y[k];
  return d != 0;
}

// Writes back what changed of a touched page. Holding the lock all along (an instruction), the span from the first
// change to the last, at once; after a system call, which held none while it ran, each run of changed bytes, so that
// bytes another process changed meanwhile are left as it made them. Whether anything was.
static bool WriteBack(struct ShmTouch *t, bool exact) {
  u32 j, lo, hi, run = 0;
  bool in = false;
  for (lo = 0; lo < 4096 && !Differ(t->data, t->twin, lo); lo += 64) {
  }
  if (lo >= t->len) return false;
  for (hi = 4096; hi > lo && !Differ(t->data, t->twin, hi - 64); hi -= 64) {
  }
  while (t->data[lo] == t->twin[lo]) ++lo;
  while (t->data[hi - 1] == t->twin[hi - 1]) --hi;
  hi = MIN(hi, t->len);
  if (lo >= hi) return false;
  if (!t_locked) ShmLock();
  if (!exact) {
    __ossys_shared_write(t->handle, t->off + lo, t->data + lo, hi - lo);
    return true;
  }
  for (j = lo; j < hi; ++j) {
    if (t->data[j] != t->twin[j]) {
      if (!in) {
        run = j;
        in = true;
      }
    } else if (in) {
      __ossys_shared_write(t->handle, t->off + run, t->data + run, j - run);
      in = false;
    }
  }
  if (in) __ossys_shared_write(t->handle, t->off + run, t->data + run, hi - run);
  return true;
}

void ShmCommit(struct Machine *m) {
  int i;
  bool exact;
  if (!t_n && !t_locked) return;  // (an operand that overlapped a page, of private memory)
  // (Without the lock, a system call's: it is taken for the writing, if there is any.)
  exact = !t_locked;
  for (i = 0; i < t_n; ++i) {
    if (t_touch[i].rw) WriteBack(t_touch + i, exact);
  }
  t_n = 0;
  ShmUnlock();
  // (A page of code may have been among them: its copy is not to be fetched from again.)
  m->opcache->codevirt = 0;
  m->opcache->codehost = 0;
}

void ShmAbandon(struct Machine *m) {
  if (m->stashaddr == kShmOnly) m->stashaddr = 0;
  if (!t_n && !t_locked) return;
  t_n = 0;
  ShmUnlock();
  m->opcache->codevirt = 0;
  m->opcache->codehost = 0;
}

////////////////////////////////////////////////////////////////////////////////
// MAPPINGS

static int NewSlot(int kind, int handle, bool maywrite, int fd, i64 fileoff, i64 pages) {
  int i, size;
  if ((size = (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_SIZE, handle)) < 0) return -1;
  LOCK(&g_slotlock);
  for (i = 0; i < kShmSlots; ++i) {
    if (g_slot[i].kind == kFree) {
      g_slot[i].kind = kind;
      g_slot[i].handle = handle;
      g_slot[i].size = size;
      g_slot[i].maywrite = maywrite;
      g_slot[i].fd = fd;
      g_slot[i].fileoff = fileoff;
      g_slot[i].pages = pages;
      g_slot[i].refs = pages;
      break;
    }
  }
  UNLOCK(&g_slotlock);
  if (i == kShmSlots) {
    errno = ENOMEM;
    return -1;
  }
  return i;
}

// A file's mapping written back: each page of it, within the file, that differs from the file.
static void WriteBackFile(struct ShmSlot *s) {
  struct stat st;
  i64 off, end, n;
  u8 mine[4096], theirs[4096];
  if (s->kind != kFile || !s->maywrite || s->fd < 0 || fstat(s->fd, &st)) return;
  end = MIN((i64)st.st_size, s->fileoff + s->pages * 4096);
  for (off = s->fileoff; off < end; off += 4096) {
    n = MIN(4096, end - off);
    if (off + n > s->size || __ossys_shared_read(s->handle, (u32)off, mine, (u32)n) < 0) break;
    if (pread(s->fd, theirs, n, off) != n || memcmp(mine, theirs, n)) {
      if (pwrite(s->fd, mine, n, off) != n) break;
    }
  }
}

static void FreeSlot(struct ShmSlot *s) {
  WriteBackFile(s);
  syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_CLOSE, s->handle);
  if (s->fd >= 0) close(s->fd);
  memset(s, 0, sizeof(*s));
}

void ShmUnref(u64 entry) {
  struct ShmSlot *s = g_slot + SHM_SLOT(entry);
  LOCK(&g_slotlock);
  if (s->kind != kFree && --s->refs <= 0) FreeSlot(s);
  UNLOCK(&g_slotlock);
}

u64 ShmProtect(u64 pt, u64 key) {
  u64 e = pt & ~(u64)(PAGE_U | PAGE_RW | PAGE_XD | PAGE_SHMR);
  if (key & PAGE_U) e |= PAGE_SHMR;
  if ((key & PAGE_RW) && g_slot[SHM_SLOT(pt)].maywrite) e |= PAGE_RW;
  return e | (key & PAGE_XD);
}

// The tree's /dev/shm: /tmp/.ossys-shm/<the scope's name>, made when first named. The directory above it may not be
// listed (mode 0300), so the names of other trees' are not seen there in passing; what they hold is in their regions.
static bool ShmDir(void) {
  char scope[33];
  if (g_shmdir[0]) return true;
  if (syscall(OSSYS_SYS_SHARED, kScope, scope)) return false;
  mkdir("/tmp/.ossys-shm", 0300);
  snprintf(g_shmdir, sizeof(g_shmdir), "/tmp/.ossys-shm/%s", scope);
  if (mkdir(g_shmdir, 0700) && errno != EEXIST) {
    g_shmdir[0] = 0;
    return false;
  }
  return true;
}

const char *ShmPath(const char *path, char *buf, unsigned long size) {
  if (!path || strncmp(path, "/dev/shm", 8) || (path[8] && path[8] != '/')) return path;
  if (!ShmDir()) return path;
  snprintf(buf, size, "%s%s", g_shmdir, path + 8);
  return buf;
}

static void FileKey(char *key, size_t n, const struct stat *st) {
  snprintf(key, n, "f:%llx:%llx", (unsigned long long)st->st_dev, (unsigned long long)st->st_ino);
}

void ShmUnlinking(const char *path) {
  struct stat st;
  char key[64];
  if (!g_shmdir[0] || strncmp(path, g_shmdir, strlen(g_shmdir)) || stat(path, &st)) return;
  FileKey(key, sizeof(key), &st);
  syscall(OSSYS_SYS_SHARED, kUnkeep, key);
}

// Whether the file is one of the tree's /dev/shm.
static bool InShmDir(const struct stat *st) {
  DIR *d;
  bool found = false;
  struct dirent *e;
  struct stat there;
  if (!ShmDir() || !(d = opendir(g_shmdir))) return false;
  while (!found && (e = readdir(d))) {
    found = !fstatat(dirfd(d), e->d_name, &there, 0) && there.st_dev == st->st_dev && there.st_ino == st->st_ino;
  }
  closedir(d);
  return found;
}

static int FillFromFile(int handle, int fd, i64 size, u32 room) {
  i64 off, n;
  static u8 buf[65536];
  static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
  LOCK(&lock);
  for (off = 0; off < size && off < room; off += n) {
    if ((n = pread(fd, buf, MIN(sizeof(buf), MIN(size, room) - off), off)) <= 0) break;
    __ossys_shared_write(handle, (u32)off, buf, (u32)n);
  }
  UNLOCK(&lock);
  return 0;
}

// mmap(MAP_SHARED), where the address is chosen: called under mmap_lock.
i64 ShmMmap(struct Machine *m, i64 virt, i64 size, u64 key, int fildes, i64 offset, bool fixedmap) {
  struct stat st;
  char name[64];
  bool maywrite = true, kept = false;
  int h, slot, kind = kAnon, fd = -1, state;
  i64 total;
  u32 index0 = 0, room;
  size = ROUNDUP(size, 4096);
  if (fildes != -1) {
    if (fstat(fildes, &st)) return -1;
    if (S_ISCHR(st.st_mode)) {
      fildes = -1;  // /dev/zero: anonymous
    } else if (!S_ISREG(st.st_mode)) {
      return enodev();
    }
  }
  if (fildes == -1) {
    if (size > 0x40000000) return enomem();
    if ((h = (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_CREATE, (u32)size)) < 0) return -1;
  } else {
    maywrite = (fcntl(fildes, F_GETFL) & O_ACCMODE) == O_RDWR;
    kept = InShmDir(&st);
    total = ROUNDUP(MAX((i64)st.st_size, offset + size), 4096);
    if (total > 0x40000000) return enomem();
    FileKey(name, sizeof(name), &st);
    if ((h = (int)syscall(OSSYS_SYS_SHARED, kKeyed, name, (u32)total + 16, kept)) < 0) return -1;
    // The last 16 bytes: 0 new, 1 being filled from the file, 2 ready (the first to map it fills it).
    room = (u32)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_SIZE, h) - 16;
    if (ossys_shared_cas32(h, room, 0, 1) == 0) {
      if (!kept) FillFromFile(h, fildes, st.st_size, room);
      ossys_shared_store32(h, room, 2);
      ossys_shared_wake(h, room, -1);
    } else {
      while ((state = ossys_shared_load32(h, room)) != 2 && !m->killed) {
        ossys_shared_wait(h, room, state, kPollingMs);
      }
    }
    if (maywrite && !kept) fd = fcntl(fildes, F_DUPFD_CLOEXEC, 0);
    kind = kept ? kKept : kFile;
    index0 = offset / 4096;
  }
  if ((slot = NewSlot(kind, h, maywrite, fd, offset, size / 4096)) == -1) {
    syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_CLOSE, h);
    if (fd >= 0) close(fd);
    return -1;
  }
  if (!maywrite) key &= ~(u64)PAGE_RW;
  if ((virt = ReserveVirtualShared(m->system, virt, size, key, slot, index0, fixedmap)) == -1) {
    LOCK(&g_slotlock);
    FreeSlot(g_slot + slot);
    UNLOCK(&g_slotlock);
  }
  return virt;
}

static u64 RawPte(struct System *s, i64 virt) {
  u64 pt;
  int level;
  for (pt = s->cr3, level = 39; level >= 12; level -= 9) {
    pt = LoadPte(GetPageAddress(s, pt, level == 39) + ((virt >> level) & 511) * 8);
    if (!(pt & PAGE_V)) return 0;
  }
  return pt;
}

// msync: the files mapped in the interval written back.
int ShmSync(struct System *s, i64 virt, i64 size) {
  u64 e;
  int last = -1;
  i64 v;
  for (v = virt & -4096; v < virt + size; v += 4096) {
    if (((e = RawPte(s, v)) & PAGE_SHM) && SHM_SLOT(e) != last) {
      last = SHM_SLOT(e);
      LOCK(&g_slotlock);
      WriteBackFile(g_slot + last);
      UNLOCK(&g_slotlock);
    }
  }
  return 0;
}

// At exit and before a program replaces this one (exec of what is not ELF): every file mapping written back.
void ShmFinish(void) {
  int i;
  LOCK(&g_slotlock);
  for (i = 0; i < kShmSlots; ++i) WriteBackFile(g_slot + i);
  UNLOCK(&g_slotlock);
}

////////////////////////////////////////////////////////////////////////////////
// FUTEXES

bool ShmFutexEntry(struct Machine *m, i64 uaddr, int *handle, u32 *off) {
  u64 e;
  if (!(e = FindPageTableEntry(m, uaddr & -4096)) || !(e & PAGE_SHM)) return false;
  *handle = g_slot[SHM_SLOT(e)].handle;
  *off = SHM_INDEX(e) * 4096 + (uaddr & 4095);
  return true;
}

static i64 NowMs(int clock) {
  struct timespec ts;
  clock_gettime(clock, &ts);
  return (i64)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static int Wake(int handle, u32 off, u32 count) {
  return (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_WAKE, handle, off, count > INT_MAX ? -1 : (int)count);
}

static bool WakeOpCompare(u32 old, int cmp, int arg) {
  switch (cmp) {
    case 0: return (int)old == arg;
    case 1: return (int)old != arg;
    case 2: return (int)old < arg;
    case 3: return (int)old <= arg;
    case 4: return (int)old > arg;
    case 5: return (int)old >= arg;
    default: return false;
  }
}

// A futex whose word is in shared memory, and not FUTEX_PRIVATE_FLAG's: its waiters wait on the region's word (OSSys's
// region wait, which compares and sleeps at once), so a wake from any process of the tree reaches them.
int ShmFutex(struct Machine *m, int cmd, u32 val, int handle, u32 off, i64 timeout_addr, int handle2, i64 uaddr2,
             u32 val3, bool realtime) {
  i64 deadline = -1, left;
  u8 ts[16];
  int r, n, op, cmp, arg, cmparg;
  u32 old, val2, off2;
  switch (cmd) {
    case FUTEX_WAIT_LINUX:
    case FUTEX_WAIT_BITSET_LINUX:
      if (cmd == FUTEX_WAIT_BITSET_LINUX && !val3) return einval();
      if (timeout_addr) {
        if (CopyFromUser(m, ts, timeout_addr, 16) == -1) return -1;
        deadline = (i64)Read64(ts) * 1000 + (i64)Read64(ts + 8) / 1000000;
        if (cmd == FUTEX_WAIT_BITSET_LINUX) {
          deadline -= NowMs(realtime ? CLOCK_REALTIME : CLOCK_MONOTONIC);
        }
        deadline += NowMs(CLOCK_MONOTONIC);
      }
      for (;;) {
        left = deadline < 0 ? kPollingMs : deadline - NowMs(CLOCK_MONOTONIC);
        if (left <= 0) {
          errno = ETIMEDOUT;
          return -1;
        }
        r = (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_WAIT, handle, off, (int)val, (int)MIN(left, kPollingMs));
        if (!r) return 0;
        if (errno == EAGAIN) return eagain();
        if (errno != EINTR && errno != ETIMEDOUT) return -1;
        if (m->killed) return eagain();
        if (CheckInterrupt(m, true)) return eintr();
      }
    case FUTEX_WAKE_LINUX:
    case FUTEX_WAKE_BITSET_LINUX:
      if (cmd == FUTEX_WAKE_BITSET_LINUX && !val3) return einval();
      return Wake(handle, off, val);
    case FUTEX_REQUEUE_LINUX:
    case FUTEX_CMP_REQUEUE_LINUX:
      // (Requeued waiters are woken instead: they look at their word again, as after any wake.)
      if (cmd == FUTEX_CMP_REQUEUE_LINUX && (u32)ossys_shared_load32(handle, off) != val3) return eagain();
      return Wake(handle, off, UINT_MAX);
    case FUTEX_WAKE_OP_LINUX:
      if (handle2 < 0) return enosys();
      off2 = (u32)uaddr2;
      val2 = (u32)timeout_addr;
      op = (val3 >> 28) & 15;
      cmp = (val3 >> 24) & 15;
      arg = (int)(val3 << 8) >> 20;
      cmparg = (int)(val3 << 20) >> 20;
      if (op & 8) arg = 1 << (arg & 31);
      ShmLock();
      old = (u32)ossys_shared_load32(handle2, off2);
      switch (op & 7) {
        case 0: n = arg; break;
        case 1: n = (int)old + arg; break;
        case 2: n = (int)(old | arg); break;
        case 3: n = (int)(old & ~arg); break;
        case 4: n = (int)(old ^ arg); break;
        default: ShmUnlock(); return enosys();
      }
      ossys_shared_store32(handle2, off2, n);
      ShmUnlock();
      n = Wake(handle, off, val);
      if (WakeOpCompare(old, cmp, cmparg)) n += Wake(handle2, off2, val2);
      return n;
    default:
      return enosys();
  }
}

////////////////////////////////////////////////////////////////////////////////
// SYSTEM V

#define IPC_CREAT_LINUX  01000
#define IPC_EXCL_LINUX   02000
#define SHM_RDONLY_LINUX 010000
#define SHM_RND_LINUX    020000
#define SHM_REMAP_LINUX  040000
#define SHM_EXEC_LINUX   0100000
#define SHM_DEST_LINUX   01000

i64 SysShmget(struct Machine *m, i32 key, u64 size, i32 flags) {
  if (size > 0x40000000) return einval();
  return syscall(OSSYS_SYS_SHARED, kShmget, key, (u32)size, flags & (IPC_CREAT_LINUX | IPC_EXCL_LINUX | 0777));
}

i64 SysShmat(struct Machine *m, i32 id, i64 addr, i32 flags) {
  int h, slot, size;
  i64 virt, pages;
  bool write = !(flags & SHM_RDONLY_LINUX);
  u64 key = PAGE_U | (write ? PAGE_RW : 0) | (flags & SHM_EXEC_LINUX ? 0 : PAGE_XD);
  if (addr) {
    if (flags & SHM_RND_LINUX) addr &= -4096;
    if (addr & 4095) return einval();
  }
  if ((h = (int)syscall(OSSYS_SYS_SHARED, kShmat, id, write)) < 0) return -1;
  if ((size = (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_SIZE, h)) < 0) return -1;
  pages = ROUNDUP(size, 4096) / 4096;
  LOCK(&m->system->mmap_lock);
  if (addr) {
    virt = addr;
    if (!(flags & SHM_REMAP_LINUX) && !IsFullyUnmapped(m->system, virt, pages * 4096)) {
      UNLOCK(&m->system->mmap_lock);
      syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_CLOSE, h);
      return einval();
    }
  } else if ((virt = FindVirtual(m->system, m->system->automap, pages * 4096)) != -1) {
    m->system->automap = ROUNDUP(virt + pages * 4096, 4096);
    if (m->system->automap >= FLAG_automapend) m->system->automap = FLAG_automapstart;
  }
  if (virt == -1 || (slot = NewSlot(kSysv, h, write, -1, 0, pages)) == -1) {
    UNLOCK(&m->system->mmap_lock);
    syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_CLOSE, h);
    return enomem();
  }
  if ((virt = ReserveVirtualShared(m->system, virt, pages * 4096, key, slot, 0, true)) == -1) {
    LOCK(&g_slotlock);
    FreeSlot(g_slot + slot);
    UNLOCK(&g_slotlock);
  }
  UNLOCK(&m->system->mmap_lock);
  return virt;
}

int SysShmdt(struct Machine *m, i64 addr) {
  u64 e;
  i64 v;
  int slot, rc;
  BEGIN_NO_PAGE_FAULTS;
  LOCK(&m->system->mmap_lock);
  e = RawPte(m->system, addr & -4096);
  if ((addr & 4095) || !(e & PAGE_SHM) || g_slot[(slot = SHM_SLOT(e))].kind != kSysv || SHM_INDEX(e)) {
    rc = einval();
  } else {
    for (v = addr; v - addr < g_slot[slot].pages * 4096; v += 4096) {
      e = RawPte(m->system, v);
      if (!(e & PAGE_SHM) || SHM_SLOT(e) != slot || SHM_INDEX(e) != (v - addr) / 4096) break;
    }
    rc = FreeVirtual(m->system, addr, v - addr);
  }
  UNLOCK(&m->system->mmap_lock);
  END_NO_PAGE_FAULTS;
  return rc;
}

// shmctl's ids walked by index (SHM_STAT, ipcs): the id at `index`, or -1.
static int ShmIdAt(int index, int *count) {
  int ids[512], n;
  n = (int)syscall(OSSYS_SYS_SHARED, kShmlist, ids, 512);
  *count = n < 0 ? 0 : n;
  return index >= 0 && index < MIN(n, 512) ? ids[index] : -1;
}

// Linux's struct shmid64_ds (112 bytes) from what OSSys's region call says of a segment.
static int StatSegment(struct Machine *m, int id, i64 buf) {
  u8 st[56], ds[112];
  if (syscall(OSSYS_SYS_SHARED, kShmctl, id, kShmctlStat, st)) return -1;
  memset(ds, 0, sizeof(ds));
  Write32(ds + 0, Read32(st + 0));                                   // key
  Write32(ds + 4, getuid());
  Write32(ds + 8, getgid());
  Write32(ds + 12, getuid());
  Write32(ds + 16, getgid());
  Write32(ds + 20, Read32(st + 8) | (Read32(st + 24) ? SHM_DEST_LINUX : 0));
  Write64(ds + 48, Read32(st + 4));                                  // size
  Write64(ds + 56, Read64(st + 32));                                 // atime
  Write64(ds + 64, Read64(st + 40));                                 // dtime
  Write64(ds + 72, Read64(st + 48));                                 // ctime
  Write32(ds + 80, Read32(st + 12));                                 // cpid
  Write32(ds + 84, Read32(st + 16));                                 // lpid
  Write64(ds + 88, Read32(st + 20));                                 // nattch
  return CopyToUser(m, buf, ds, sizeof(ds));
}

int SysShmctl(struct Machine *m, i32 id, i32 cmd, i64 buf) {
  u8 ds[112], info[72];
  int count, i, total;
  cmd &= ~0x100;  // IPC_64
  switch (cmd) {
    case 0:  // IPC_RMID
      return (int)syscall(OSSYS_SYS_SHARED, kShmctl, id, kShmctlRmid, 0);
    case 1:  // IPC_SET
      if (CopyFromUser(m, ds, buf, sizeof(ds)) == -1) return -1;
      return (int)syscall(OSSYS_SYS_SHARED, kShmctl, id, kShmctlSet, Read32(ds + 20) & 0777);
    case 2:  // IPC_STAT
      return StatSegment(m, id, buf);
    case 3:  // IPC_INFO
      memset(info, 0, sizeof(info));
      Write64(info + 0, 0x40000000);   // shmmax: the shared buffer's most
      Write64(info + 8, 1);            // shmmin
      Write64(info + 16, 4096);        // shmmni
      Write64(info + 24, 4096);        // shmseg
      Write64(info + 32, 0x40000);     // shmall, in pages
      if (CopyToUser(m, buf, info, sizeof(info)) == -1) return -1;
      ShmIdAt(0, &count);
      return MAX(count - 1, 0);
    case 11:  // SHM_LOCK
    case 12:  // SHM_UNLOCK
      return 0;
    case 13:  // SHM_STAT
    case 15:  // SHM_STAT_ANY
      if ((i = ShmIdAt(id, &count)) == -1) return einval();
      if (StatSegment(m, i, buf) == -1) return -1;
      return i;
    case 14:  // SHM_INFO
      ShmIdAt(0, &count);
      for (total = 0, i = 0; i < count; ++i) {
        int sid = ShmIdAt(i, &count);
        u8 st[56];
        if (sid != -1 && !syscall(OSSYS_SYS_SHARED, kShmctl, sid, kShmctlStat, st)) {
          total += ROUNDUP(Read32(st + 4), 4096) / 4096;
        }
      }
      memset(info, 0, 48);
      Write32(info + 0, count);        // used_ids
      Write64(info + 8, total);        // shm_tot
      Write64(info + 16, total);       // shm_rss
      if (CopyToUser(m, buf, info, 48) == -1) return -1;
      return MAX(count - 1, 0);
    default:
      return einval();
  }
}
