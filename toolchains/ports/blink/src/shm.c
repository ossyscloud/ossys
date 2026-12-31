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
// memory. Outside a system call the access begins (or continues) a run of the thread's (below, "Runs"; ADR 0137): the
// tree's lock (a word in a region of the scope's own, keyed ".blink-lock") is taken and kept across instructions, each
// page touched is copied from its region once and put in the thread's TLB as an ordinary page, so that further
// accesses cost what private memory costs, and at the run's end (before the next system call, or when another
// process or thread waits for the lock) the pages it wrote are written back and the lock given up. Every access of the
// tree to shared memory outside a system call is made within some run, under the one lock: so every instruction,
// locked or not, cmpxchg16b and an operand that crosses a page included, is atomic with respect to every other
// instruction of the tree on shared memory, and they are seen in one order by all (the lock is taken and given with
// sequentially consistent atomics). A system call does not hold it while it waits: what it reads of a shared page is
// copied without the lock, and what it changed is written back under the lock, byte by byte, at its end. A holder
// that died holding the lock is found by kill(pid, ...) and the lock taken from it.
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
#include "blink/wasmjit.h"
#include "blink/xlat.h"

__attribute__((import_module("ossys"), import_name("shared_lock"))) int __ossys_shared_lock(int, u32, int, int);
__attribute__((import_module("ossys"), import_name("shared_unlock"))) int __ossys_shared_unlock(int, u32);

// OSSys's region call's operations beyond shared.h's (packages/personalities/src/posix.ts, REGION).
enum { kKeyed = 7, kUnkeep = 8, kScope = 9, kShmget = 10, kShmat = 11, kShmctl = 12, kShmlist = 13 };
enum { kShmctlRmid = 0, kShmctlSet = 1, kShmctlStat = 2 };

enum { kFree, kAnon, kFile, kKept, kSysv };

// What a shared mapping maps: its region's handle and size, what kind it is, whether it may be written (a file opened
// for reading alone may not), the file's descriptor (dup'd, for writing back) and the offset of the mapping's first
// page in the file, and how many page entries refer to it (it goes with the last). The region itself is named by its
// token (two mappings of one region have different handles but the same token).
struct ShmSlot {
  int kind;
  int handle;
  u64 rid[2];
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

// The tree's lock word (packages/personalities/src/shared.ts): its holder's pid; kLockWaited while a waiter sleeps on
// it; kLockRun while the holder keeps it for a run (below), so that a waiter of a millisecond sends the holder
// kShmSignal, which ends the run. A process that holds the lock otherwise (a system call's write-back here, or a program
// of OSSys's own that reads a segment under the lock) leaves kLockRun clear and is never sent the signal.
#define kLockHolder 0x3fffffff
#define kLockWaited 0x40000000
#define kLockRun    ((int)0x80000000u)
// Blink's own host signal (xlat.c leaves it out of the guest's: the guest's signal 16 is not delivered). One below 32,
// so that a holder that has been stopped (SIGSTOP) still hears it: such a signal is taken from the signal word, with no
// call to the kernel, where a real-time signal's taking is a call, at which the kernel holds a stopped process. Its
// handler blocks nothing (InstallSignal), as a change of the mask is a call too.
#define kShmSignal  SIGSTKFLT
// The most pages a run keeps (32 MiB of copies): past it the run ends at the instruction's end.
#define kRunMax     8192
// How long a thread that gave up a run for a waiter lets the waiter take the lock before trying again (loads of the
// word, about 0.2 ms).
#define kYieldSpins 4000

// A page touched by a system call under way: where it is in its region, its copy, and the copy as it was read.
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

// A page of a region this thread's run holds: the region (its token) and the page's offset in it, by which the run
// finds it (two mappings of one region, at two addresses, share the copy), the first address it was reached at, the
// copy (4096-aligned, its address in the PAGE_SHMC entry), and whether the run may have changed it (whether it was
// writable when the run took it, or written since).
struct ShmPage {
  i64 page;
  u64 rid[2];
  u8 *data;
  int slot;
  int handle;
  u32 off;
  u32 len;
  bool dirty;
};

static _Thread_local struct ShmPage *r_page;
static _Thread_local int r_n, r_cap;
static _Thread_local int *r_hash;  // by page: an index into r_page plus one, 0 for none
static _Thread_local unsigned r_hcap;
static _Thread_local u8 **r_chunk;  // the copies, 16 pages a chunk
static _Thread_local int r_nchunk;
static _Thread_local bool t_run, t_end, t_yield;
static _Thread_local bool r_alias;  // some page reached at a second address: the whole TLB goes at the run's end
// The thread whose run holds the lock (one at most in a process, the lock being the tree's), and whether something
// asked it to end its run: set by kShmSignal's handler or by a thread of the process that waits for the lock.
static _Atomic(struct Machine *) g_runner;
static _Atomic(int) g_attend;
static pthread_once_t g_sigonce = PTHREAD_ONCE_INIT;

static u64 RawPte(struct System *, i64);
static void FreeSlot(struct ShmSlot *);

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

static void Attend(void) {
  struct Machine *r = atomic_load_explicit(&g_runner, memory_order_acquire);
  if (r) {
    atomic_store_explicit(&g_attend, 1, memory_order_release);
    atomic_store_explicit(&r->attention, true, memory_order_release);
  }
}

static void OnShmSignal(int sig) {
  Attend();
}

// Stopping (ADR 0137, step 2): a process stopped in the middle of a run would keep the tree's lock until continued,
// and every other process of the tree, and the X server reading a client's segment, would wait for it. So, once the
// process has taken a run, the stop signals a terminal sends (SIGTSTP, SIGTTIN, SIGTTOU) whose guest action is the
// default are caught (OnStopSignal, also installed by rt_sigaction when the guest asks for the default again:
// ShmStopDefault): a run under way is asked to end, and the thread whose run it was stops the process at the run's end
// (StopNow: the signal's default action for a moment, raised); with no run under way the handler stops it at once.
// The process is stopped by the same signal as before, so its parent sees the same status. SIGSTOP cannot be caught:
// but a process stopped by it goes on until its next system call, where the kernel holds it, and before that its run ends,
// at the call or when a waiter asks by kShmSignal. (In a run that itself calls the kernel first, a page's memory asked for,
// say, it keeps the lock until continued: the X server gives up on it after a while.) A run
// begun by another thread at the very moment the handler stops the process is not ended first.
static _Atomic(int) g_stopsig;
static bool g_stopping;

static bool IsStop(int sig) {
  return sig == SIGTSTP || sig == SIGTTIN || sig == SIGTTOU;
}

static void OnStopSignal(int, siginfo_t *, void *);

static void StopNow(int sig) {
  struct sigaction sa, was;
  sigset_t one, mask;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = SIG_DFL;
  sigemptyset(&sa.sa_mask);
  sigaction(sig, &sa, &was);
  sigemptyset(&one);
  sigaddset(&one, sig);
  pthread_sigmask(SIG_UNBLOCK, &one, &mask);
  kill(getpid(), sig);  // (stopped here until continued; the process, as a terminal stops it, not a thread)
  pthread_sigmask(SIG_SETMASK, &mask, 0);
  if (was.sa_sigaction == OnStopSignal) sigaction(sig, &was, 0);
}

static void OnStopSignal(int sig, siginfo_t *si, void *uc) {
  atomic_store(&g_stopsig, sig);
  if (atomic_load(&g_runner)) {
    Attend();
  } else if ((sig = atomic_exchange(&g_stopsig, 0))) {
    StopNow(sig);
  }
}

// rt_sigaction asked for a signal's default action: for a stop signal, once the process has had a run, this catches it.
void ShmStopDefault(int sig, struct sigaction *sa) {
  if (g_stopping && IsStop(sig)) {
    sa->sa_sigaction = OnStopSignal;
    sa->sa_flags |= SA_SIGINFO | SA_RESTART;
  }
}

static void InstallSignal(void) {
  static const int stops[] = {SIGTSTP, SIGTTIN, SIGTTOU};
  struct sigaction sa;
  struct System *s = g_machine ? g_machine->system : 0;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = OnShmSignal;
  sa.sa_flags = SA_RESTART | SA_NODEFER;  // (blocking nothing: so its delivery makes no call to the kernel either)
  sigemptyset(&sa.sa_mask);
  sigaction(kShmSignal, &sa, 0);
  if (!s) return;
  LOCK(&s->sig_lock);
  g_stopping = true;
  for (int i = 0; i < 3; ++i) {
    int guest = UnXlatSignal(stops[i]);
    if (guest < 1 || Read64(s->hands[guest - 1].handler) != SIG_DFL_LINUX) continue;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = OnStopSignal;
    sa.sa_flags = SA_SIGINFO | SA_RESTART;
    sigfillset(&sa.sa_mask);
    sigaction(stops[i], &sa, 0);
  }
  UNLOCK(&s->sig_lock);
}

// Takes the tree's lock, for a run or for a moment. A holder that keeps it for a run is asked to give it up after a
// millisecond's waiting, and again every 16 ms; one found dead (killed between two runs' ends) has it taken from it, a
// run's holder at once, another after 100 ms. A thread of this process that keeps it is told directly.
static void ShmLockAs(bool run) {
  int h, me, r, w, tries;
  if ((h = LockHandle()) < 0) return;
  me = getpid();
  if (t_yield) {
    t_yield = false;
    for (tries = 0; tries < kYieldSpins && !ossys_shared_load32(h, 0); ++tries) {
    }
  }
  for (tries = 0;; ++tries) {
    if (!(r = __ossys_shared_lock(h, 0, me, 1))) break;
    w = ossys_shared_load32(h, 0);
    if ((w & kLockHolder) != r) continue;
    if (r == me) {
      if (w & kLockRun) Attend();
    } else if (w & kLockRun) {
      if (!(tries & 15) && kill(r, kShmSignal) == -1 && errno == ESRCH && ossys_shared_cas32(h, 0, w, me) == w) break;
    } else if (tries % 100 == 99 && kill(r, 0) == -1 && errno == ESRCH && ossys_shared_cas32(h, 0, w, me) == w) {
      break;
    }
  }
  if (run) {
    do w = ossys_shared_load32(h, 0);
    while (ossys_shared_cas32(h, 0, w, w | kLockRun) != w);
  }
}

static void ShmLock(void) {
  if (t_run || t_locked) return;
  ShmLockAs(false);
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

////////////////////////////////////////////////////////////////////////////////
// RUNS
//
// Outside a system call, a thread's first access to a shared page takes the tree's lock and begins a run, which keeps
// the lock across instructions: each page the run touches is copied out of its region once, and the copy is put in
// the thread's TLB and its translator's page table as an ordinary page (PAGE_SHMC), so that the run's later accesses
// to it, interpreted or translated, cost what an access to private memory costs. The run ends, the writable pages it
// took copied back whole and the lock given up, before the thread's next system call (OpSyscall), at its exit or
// death, when a waiter asks (kShmSignal, or a thread of this process: the interpreter sees m->attention between
// instructions, translated code at each path's end), when the lock is found waited on as the run adds a page, at
// `pause` or at the translator's periodic return, and past kRunMax pages. A run holds the lock throughout, so no other
// access to the tree's shared memory comes between its copying and its writing back: writing whole pages back loses
// nothing, and the run is one critical section, a valid sequentially consistent order of its instructions. Other
// processes see all of a run's writes or none. A process killed during a run loses what the run wrote, which no other
// process could have seen: as if it had been killed at the run's start.

static unsigned PageHash(const u64 rid[2], u32 off) {
  return (unsigned)(((rid[0] ^ rid[1]) + (off >> 12)) * 0x9e3779b97f4a7c15ull >> 32);
}

static struct ShmPage *RunFind(const u64 rid[2], u32 off) {
  unsigned i;
  int k;
  if (!r_hcap) return 0;
  for (i = PageHash(rid, off) & (r_hcap - 1); (k = r_hash[i]); i = (i + 1) & (r_hcap - 1)) {
    struct ShmPage *p = r_page + k - 1;
    if (p->off == off && p->rid[0] == rid[0] && p->rid[1] == rid[1]) return p;
  }
  return 0;
}

static void RunHash(int k) {
  unsigned i;
  for (i = PageHash(r_page[k].rid, r_page[k].off) & (r_hcap - 1); r_hash[i]; i = (i + 1) & (r_hcap - 1)) {
  }
  r_hash[i] = k + 1;
}

static bool RunGrow(void) {
  int i, cap = r_cap ? r_cap * 2 : 16;
  int *hash;
  u8 **chunks, *chunk;
  struct ShmPage *more;
  if (!(more = (struct ShmPage *)realloc(r_page, cap * sizeof(*more)))) return false;
  r_page = more;
  if (!(chunks = (u8 **)realloc(r_chunk, (cap / 16) * sizeof(*chunks)))) return false;
  r_chunk = chunks;
  for (i = r_cap; i < cap; i += 16) {
    if (!(chunk = (u8 *)aligned_alloc(4096, 16 * 4096))) return false;
    r_chunk[r_nchunk++] = chunk;
    for (int j = 0; j < 16; ++j) r_page[i + j].data = chunk + j * 4096;
    r_cap = i + 16;
  }
  if (!(hash = (int *)calloc(cap * 4, sizeof(*hash)))) return false;
  free(r_hash);
  r_hash = hash;
  r_hcap = cap * 4;
  for (i = 0; i < r_n; ++i) RunHash(i);
  return true;
}

// The page, copied from its region into the run, its slot held until the run ends (an unmap by another thread
// meanwhile leaves the region to the run's write-back).
static struct ShmPage *RunAdd(i64 page, u64 entry) {
  struct ShmSlot *s;
  struct ShmPage *p;
  if (r_n == r_cap && !RunGrow()) return 0;
  p = r_page + r_n;
  p->page = page;
  p->slot = SHM_SLOT(entry);
  p->off = SHM_INDEX(entry) * 4096;
  // (Written back whole if it may be written at all: Blink's string instructions and CopyToUser store through
  // addresses looked up for reading, so a write cannot be told from a read here.)
  p->dirty = !!(entry & PAGE_RW);
  s = g_slot + p->slot;
  LOCK(&g_slotlock);
  if (s->kind == kFree || p->off >= s->size) {
    UNLOCK(&g_slotlock);
    return 0;
  }
  p->handle = s->handle;
  p->rid[0] = s->rid[0];
  p->rid[1] = s->rid[1];
  p->len = MIN(4096, s->size - p->off);
  ++s->refs;
  UNLOCK(&g_slotlock);
  if (__ossys_shared_read(p->handle, p->off, p->data, p->len) < 0) {
    ShmUnref(entry);
    return 0;
  }
  if (p->len < 4096) memset(p->data + p->len, 0, 4096 - p->len);
  RunHash(r_n++);
  return p;
}

// The copy as the thread's TLB and translator see it at `page`, as the page table's entry allows.
static void RunInstall(struct Machine *m, struct ShmPage *p, i64 page, u64 entry) {
  u64 e = PAGE_V | PAGE_SHM | PAGE_SHMC | PAGE_XD | (u64)(uintptr_t)p->data;
  long key = (page >> 12) & (ARRAYLEN(m->tlb) - 1);
  if (entry & PAGE_SHMR) e |= PAGE_U;
  if (p->dirty && (entry & PAGE_RW)) e |= PAGE_RW;
  m->tlb[key].page = page;
  m->tlb[key].entry = e;
  WasmJitFill(m, page, e);
}

// The run to end at this instruction's end (CommitStash calls ShmCommit when m->stashaddr is set).
static void RunEndSoon(struct Machine *m) {
  t_end = true;
  if (!m->stashaddr) m->stashaddr = kShmOnly;
}

static u8 *RunLookup(struct Machine *m, i64 virt, u64 entry, u64 need) {
  i64 page = virt & -4096;
  struct ShmPage *p;
  if (!t_run) {
    pthread_once(&g_sigonce, InstallSignal);
    ShmLockAs(true);
    t_run = true;
    atomic_store_explicit(&g_attend, 0, memory_order_relaxed);
    atomic_store_explicit(&g_runner, m, memory_order_release);
    if (atomic_load(&g_stopsig)) RunEndSoon(m);  // (a stop asked for as the run began)
  }
  if ((p = RunFind(g_slot[SHM_SLOT(entry)].rid, SHM_INDEX(entry) * 4096))) {
    if (p->page != page) r_alias = true;
  } else {
    if (!(p = RunAdd(page, entry))) {
      // (The region went under us: another thread unmapped the page.)
      m->segvcode = SEGV_MAPERR_LINUX;
      return (u8 *)efault0();
    }
    // (At each page the run adds: whether it has grown too large, or someone waits for the lock.)
    if (r_n >= kRunMax || (g_lockh >= 0 && (ossys_shared_load32(g_lockh, 0) & kLockWaited))) RunEndSoon(m);
  }
  if (need & PAGE_RW) p->dirty = true;
  RunInstall(m, p, page, entry);
  return p->data + (virt & 4095);
}

void ShmEndRun(struct Machine *m) {
  int i;
  long key;
  struct ShmPage *p;
  struct ShmSlot *s;
  if (!t_run) return;
  for (i = 0; i < r_n; ++i) {
    p = r_page + i;
    if (p->dirty) __ossys_shared_write(p->handle, p->off, p->data, p->len);
    key = (p->page >> 12) & (ARRAYLEN(m->tlb) - 1);
    if (m->tlb[key].page == p->page) m->tlb[key].entry = 0;
    WasmJitForget(m, p->page);
  }
  if (r_alias) {
    // (A copy was put in at other addresses too: every entry goes.)
    ResetTlb(m);
    r_alias = false;
  }
  LOCK(&g_slotlock);
  for (i = 0; i < r_n; ++i) {
    s = g_slot + r_page[i].slot;
    if (s->kind != kFree && --s->refs <= 0) FreeSlot(s);
  }
  UNLOCK(&g_slotlock);
  if ((unsigned)r_n * 8 > r_hcap) {
    memset(r_hash, 0, r_hcap * sizeof(*r_hash));
  } else {
    for (i = 0; i < r_n; ++i) {
      unsigned j = PageHash(r_page[i].rid, r_page[i].off) & (r_hcap - 1);
      while (r_hash[j] != i + 1) j = (j + 1) & (r_hcap - 1);
      r_hash[j] = 0;
    }
  }
  r_n = 0;
  // (Code may have been fetched from a copy.)
  m->opcache->codevirt = 0;
  m->opcache->codehost = 0;
  atomic_store_explicit(&g_runner, 0, memory_order_release);
  t_run = t_end = false;
  if (g_lockh >= 0) {
    // (Given up for a waiter: let it in before this thread tries again.)
    t_yield = (ossys_shared_load32(g_lockh, 0) & kLockWaited) || atomic_load_explicit(&g_attend, memory_order_relaxed);
    __ossys_shared_unlock(g_lockh, 0);
  }
  atomic_store_explicit(&g_attend, 0, memory_order_relaxed);
  int stop;
  if ((stop = atomic_exchange(&g_stopsig, 0))) StopNow(stop);  // (asked for during the run: now the lock is free)
}

// Between instructions, with m->attention set (CheckForSignals): a run asked to end ends.
void ShmAttend(struct Machine *m) {
  if (t_run && atomic_load_explicit(&g_attend, memory_order_acquire)) ShmEndRun(m);
}

// At `pause` (a spin-wait's hint) and at the translator's periodic return: a run ends if someone waits for the lock.
void ShmPause(struct Machine *m) {
  if (t_run && g_lockh >= 0 &&
      ((ossys_shared_load32(g_lockh, 0) & kLockWaited) || atomic_load_explicit(&g_attend, memory_order_acquire))) {
    ShmEndRun(m);
  }
}

// At the thread's exit: its run ends and its copies go.
void ShmExit(struct Machine *m) {
  int i;
  ShmEndRun(m);
  for (i = 0; i < r_nchunk; ++i) free(r_chunk[i]);
  free(r_chunk), free(r_page), free(r_hash);
  r_chunk = 0, r_page = 0, r_hash = 0;
  r_nchunk = r_cap = r_n = 0;
  r_hcap = 0;
}

////////////////////////////////////////////////////////////////////////////////
// ACCESSES

u8 *ShmLookup(struct Machine *m, i64 virt, u64 entry, u64 mask, u64 need) {
  int i;
  u32 size;
  i64 page = virt & -4096;
  struct ShmTouch *t;
  if (entry & PAGE_SHMC) {
    // (A copy of this thread's run, written where it may not be, or code fetched from it: as the page table says.)
    if (!((entry = RawPte(m->system, page)) & PAGE_SHM)) {
      m->segvcode = SEGV_MAPERR_LINUX;
      return (u8 *)efault0();
    }
  }
  if (!ShmAllows(entry, mask, need)) {
    m->segvcode = SEGV_ACCERR_LINUX;
    return (u8 *)efault0();
  }
  if (!InSyscall(m)) return RunLookup(m, virt, entry, need);
  // A system call's access: the page copied without the lock (the call may wait), each run of bytes it changed
  // written back under it at the call's end.
  if (t_run) ShmEndRun(m);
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

// Writes back what a system call changed of a touched page: each run of changed bytes, under the lock, so that bytes
// another process changed while the call ran (holding no lock) are left as it made them. Whether anything was.
static bool WriteBack(struct ShmTouch *t) {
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
  ShmLock();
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

// At an instruction's end, when it set m->stashaddr: a system call's pages written back; a run asked to end ends.
void ShmCommit(struct Machine *m) {
  int i;
  if (t_end) ShmEndRun(m);
  if (!t_n) return;  // (an operand that overlapped a page, of private memory)
  for (i = 0; i < t_n; ++i) {
    if (t_touch[i].rw) WriteBack(t_touch + i);
  }
  t_n = 0;
  ShmUnlock();
  m->opcache->codevirt = 0;
  m->opcache->codehost = 0;
}

// An instruction left by longjmp (a fault): a system call's pages are dropped. A run goes on: what it wrote before
// stands, as it would in private memory.
void ShmAbandon(struct Machine *m) {
  if (m->stashaddr == kShmOnly) m->stashaddr = 0;
  if (t_end) ShmEndRun(m);
  if (!t_n) return;
  t_n = 0;
  ShmUnlock();
  m->opcache->codevirt = 0;
  m->opcache->codehost = 0;
}

////////////////////////////////////////////////////////////////////////////////
// MAPPINGS

static int NewSlot(int kind, int handle, bool maywrite, int fd, i64 fileoff, i64 pages) {
  int i, size;
  char token[33];
  u64 rid[2] = {0, (u64)handle};
  if ((size = (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_SIZE, handle)) < 0) return -1;
  if (!syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_TOKEN, handle, token)) {
    token[32] = 0;
    rid[1] = strtoull(token + 16, 0, 16);
    token[16] = 0;
    rid[0] = strtoull(token, 0, 16) | 1;  // (never 0, which names a region by this handle alone)
  }
  LOCK(&g_slotlock);
  for (i = 0; i < kShmSlots; ++i) {
    if (g_slot[i].kind == kFree) {
      g_slot[i].kind = kind;
      g_slot[i].handle = handle;
      g_slot[i].rid[0] = rid[0];
      g_slot[i].rid[1] = rid[1];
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

// fork's child: one with a System V segment attached, which it inherited, says so by a call that changes nothing (the
// segments listed, none asked for). The Sync module knows the scope of a process only once it has made a System V
// call, and the X server finds a client's segment (MIT-SHM, ADR 0137) by the client's pid: a child that opened a
// display of its own and attached the segment its parent made was refused. Nothing for a child with no segment.
void ShmForked(void) {
  for (int i = 0; i < kShmSlots; ++i) {
    if (g_slot[i].kind == kSysv) {
      syscall(OSSYS_SYS_SHARED, kShmlist, 0, 0);
      return;
    }
  }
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
