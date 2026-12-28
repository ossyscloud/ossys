// ptrace between Linux programs, for Blink on OSSys. Part of OSSys's Blink port; ISC licence, as Blink (ADR 0140).
// Written from ptrace(2)'s description of what a tracer and its tracee see.
//
// OSSys has no ptrace, and one process cannot reach into another: each is a WebAssembly instance with its own memory.
// But a Linux program's registers and memory are Blink's own data, so a traced program can stop itself and answer for
// itself. Tracer and tracee are both Blink processes, and they meet in a table (a region of OSSys's shared buffer): one
// slot a traced process, which holds its tracer, its state, the wait status of its stop, its registers as they were
// at the stop, and a buffer.
//
// Whose the table is. A region found by a name anyone can say is anyone's: a program of OSSys's own that is no part
// of this could open it, command a stopped tracee and read its memory. So the table's key ends in 128 bits that only
// a tracer and what it starts know (g_secret): a Blink process makes them, from the system's random numbers, before
// the first fork it makes without having any, and a fork's child has its parent's memory, so a tracee (its tracer's
// child, or a child of a tracee) names the table its tracer names, and nothing else can. They are Blink's own data,
// which a Linux program's instructions cannot reach, they are in no file, argument or environment, and an exec of a
// program that is not a Linux program leaves them behind with Blink. A key cannot be listed. Neither side believes a
// length the other wrote, and a slot is found by counting, never by a number read from the table.
//
// The tracee: where Linux would stop it (a system call's entry and exit under PTRACE_SYSCALL, a signal about to be
// delivered, exec, fork and exit as its options ask) it writes its registers and the stop's status into its slot,
// wakes its tracer and waits on the slot's command word (Stop). What needs its memory it does itself, between two
// waits: a peek copies bytes into the slot's buffer. A command to go on ends the stop.
//
// The tracer: wait4 looks in the table for a tracee's stop before it asks OSSys for a child's (PtraceWait), and
// ptrace's requests read and write the slot (the registers, the options, the event's message), or put a command in it
// and wait for the answer (memory). A tracee need not be the tracer's child (strace -f follows a child's children,
// which OSSys's wait would never report): its stops, and its end, come through the table.
//
// A process learns that it is a tracer by a signal of Blink's own (kPtraceSignal, the host's SIGRTMAX-1, not the
// guest's), sent by a child that says PTRACE_TRACEME when its parent is a Blink process: until then a Linux program's
// wait4 is OSSys's own, untouched, and a program neither tracing nor traced opens no table. An untraced program's
// system call tests g_ptraced at its entry and at its exit, and nothing else is on its path.
//
// A debugger's requests (stage 2, what gdb asks of a program it starts): the registers written (SETREGS, SETREGSET,
// POKEUSER; the tracee takes them when it goes on), the floating-point and SSE registers read and written as FXSAVE
// lays them out (GETFPREGS, SETFPREGS, the NT_PRFPREG set), PEEKUSER of struct user (the registers and the debug
// registers, which are kept as words and do nothing: there are no hardware breakpoints), POKETEXT and POKEDATA
// (the tracee writes its own memory, code too, and drops the translations of code it wrote: a breakpoint is an int3
// the interpreter then meets), and SINGLESTEP: the tracee keeps m->attention set, so that the instruction loop comes
// to CheckForSignals, which runs one instruction on the interpreter's path (PtraceStep) and stops with SIGTRAP.
// Nothing is added to the instruction loop or to translated code. A tracer also finds /proc/<pid>/auxv of a stopped
// tracee (PtraceOpen), by which a debugger learns where a position-independent program was loaded.
//
// Not here: PTRACE_ATTACH and PTRACE_SEIZE (a running process cannot be made to listen: ENOSYS, and strace -p says
// so), threads (only a process's first thread is traced), and programs that are not Linux programs: a tracee that
// execs one of OSSys's own is no longer Blink, so its trace ends at that exec.
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <ossys/shared.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <unistd.h>
#include "blink/assert.h"
#include "blink/endian.h"
#include "blink/errno.h"
#include "blink/flags.h"
#include "blink/fpu.h"
#include "blink/linux.h"
#include "blink/machine.h"
#include "blink/macros.h"
#include "blink/ptrace.h"
#include "blink/shm.h"
#include "blink/signal.h"
#include "blink/syscall.h"
#include "blink/thread.h"
#include "blink/x87.h"
#include "blink/xlat.h"

// ptrace's requests, options and events (ptrace(2)).
enum {
  kTraceMe = 0, kPeekText = 1, kPeekData = 2, kPeekUser = 3, kPokeText = 4, kPokeData = 5, kPokeUser = 6, kCont = 7,
  kKill = 8, kSingleStep = 9, kGetRegs = 12, kSetRegs = 13, kGetFpRegs = 14, kSetFpRegs = 15, kAttach = 16,
  kDetach = 17, kSyscall = 24, kSetOptions = 0x4200, kGetEventMsg = 0x4201, kGetSigInfo = 0x4202,
  kGetRegSet = 0x4204, kSetRegSet = 0x4205, kSeize = 0x4206, kGetSyscallInfo = 0x420e,
};
// The register sets of GETREGSET and SETREGSET (their note types), and struct user's layout (sys/user.h): the
// registers first, the debug registers last.
enum { kSetGeneral = 1, kSetFloating = 2 };
enum { kFp = 512, kUserDebug = 848, kUserSize = 912, kTrapTrace = 2 };
enum {
  kOptSysGood = 1, kOptFork = 2, kOptVfork = 4, kOptClone = 8, kOptExec = 16, kOptVforkDone = 32, kOptExit = 64,
  kOptSeccomp = 128, kOptExitKill = 0x100000,
};
enum { kEventFork = 1, kEventVfork = 2, kEventClone = 3, kEventExec = 4, kEventExit = 6 };

// OSSys's region call's operation that gives a region of the scope's by its key (shm.c).
enum { kKeyed = 7 };
// Blink's own host signal, by which a tracee tells a Blink process that it is a tracer (xlat.c leaves it out of the
// guest's signals).
#define kPtraceSignal (SIGRTMAX - 1)

// The table: a word that counts the tracees' stops and ends, on which a tracer waits; then the slots.
enum { kEvents = 0, kHead = 64, kSlots = 32, kSlotSize = 5120, kData = 4096, kRegs = 216 };
// A slot's words (the tracee writes its stop, the tracer its commands), and what follows them.
enum {
  kPid = 0,        // the tracee, 0 for a free slot
  kTracer = 4,     // its tracer
  kParent = 8,     // its parent, whose wait4 OSSys answers
  kState = 12,     // kRunning, kStopped, kExited, kLeft
  kStatus = 16,    // the stop's wait status, or the end's
  kReported = 20,  // the tracer's wait has given this stop
  kOptions = 24,   // PTRACE_SETOPTIONS's
  kCommand = 28,   // what the tracer asks of the stopped tracee (the tracee waits on this word)
  kReply = 32,     // set when the tracee has done it (the tracer waits on this word)
  kResult = 36,    // 0, or the errno
  kSig = 40,       // the signal the tracee goes on with
  kChanged = 44,   // the tracer wrote the registers
  kKind = 48,      // kNone, kEntry or kExit: what the stop is of a system call
  kLength = 52,    // a transfer's bytes
  kMessage = 64,   // PTRACE_GETEVENTMSG's, 8 bytes
  kAddress = 72,   // a transfer's address in the tracee, 8 bytes
  kSigInfo = 128,  // PTRACE_GETSIGINFO's, 128 bytes
  kRegisters = 256,  // struct user_regs_struct, 216 bytes
  kDebug = 512,    // the debug registers as the tracer wrote them, 8 of 8 bytes
  kBuffer = 1024,  // a transfer's bytes, kData
};
enum { kRunning, kStopped, kExited, kLeft };
enum { kNone, kEntry, kExit };
// What the tracer asks of a stopped tracee beyond ptrace's own requests.
enum { kPeek = 0x100, kPoke, kGetFp, kSetFp, kAuxv };

bool g_ptraced;
static int g_table = -1;
static pthread_mutex_t g_tablelock = PTHREAD_MUTEX_INITIALIZER;
// What the table's key ends in (above): made before this process's first fork, or its parent's.
static u8 g_secret[16];
static bool g_secreted;
// A tracee's: its slot's offset in the table, its tracer, how it was told to go on (kCont, kSyscall), and, for each
// depth of system calls under way (a handler run inside one makes its own): the call's number, whether its entry was
// reported (so its exit is), and whether a signal's stop reported its exit already, so that it is entered again.
static int g_slot = -1;
static int g_tracer;
static int g_mode;
enum { kDepths = 16 };
static u64 g_number[kDepths];
static bool g_entered[kDepths], g_again[kDepths];
// Every Linux program's: where its auxiliary vector is (PtraceAuxv).
static i64 g_auxv;
// A tracer's: set by kPtraceSignal's handler and by a ptrace request, cleared when the table holds no tracee of its.
static _Atomic(int) g_tracing;

static int Word(int off) {
  return ossys_shared_load32(g_table, off);
}

static void SetWord(int off, int value) {
  ossys_shared_store32(g_table, off, value);
}

static void Wake(int off) {
  syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_WAKE, g_table, off, -1);
}

static int Wait(int off, int expected, int ms) {
  return (int)syscall(OSSYS_SYS_SHARED, OSSYS_SHARED_WAIT, g_table, off, expected, ms);
}

static u64 Long(int off) {
  u8 b[8];
  __ossys_shared_read(g_table, off, b, 8);
  return Read64(b);
}

static void SetLong(int off, u64 value) {
  u8 b[8];
  Write64(b, value);
  __ossys_shared_write(g_table, off, b, 8);
}

static bool Gone(int pid) {
  return kill(pid, 0) == -1 && errno == ESRCH;
}

// Before a fork (pthread_atfork's): the table's secret, made once, which the child then has too.
static void BeforeFork(void) {
  if (g_secreted) return;
  LOCK(&g_tablelock);
  if (!g_secreted && getentropy(g_secret, sizeof(g_secret)) == 0) g_secreted = true;
  UNLOCK(&g_tablelock);
}

// The table of this process's tracer, or of its tracees: none for a process that has no secret (it was not made by a
// Blink process's fork, and has made no child).
static bool Open(void) {
  int h, i;
  char key[14 + 2 * sizeof(g_secret) + 1] = ".blink-ptrace-";
  if (g_table >= 0) return true;
  if (!g_secreted) return false;
  for (i = 0; i < (int)sizeof(g_secret); ++i) snprintf(key + 14 + 2 * i, 3, "%02x", g_secret[i]);
  LOCK(&g_tablelock);
  if (g_table < 0 && (h = (int)syscall(OSSYS_SYS_SHARED, kKeyed, key, kHead + kSlots * kSlotSize, 0)) >= 0) {
    g_table = h;
  }
  UNLOCK(&g_tablelock);
  return g_table >= 0;
}

static void OnPtraceSignal(int sig) {
  atomic_store(&g_tracing, 1);
}

// At Blink's start: the signal by which a tracee makes itself known. No SA_RESTART: a wait4 under way returns, and
// looks in the table.
void PtraceInit(void) {
  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = OnPtraceSignal;
  sigemptyset(&sa.sa_mask);
  sigaction(kPtraceSignal, &sa, 0);
  pthread_atfork(BeforeFork, 0, 0);
}

static void Free(int s) {
  SetWord(s + kTracer, 0);
  SetWord(s + kState, kRunning);
  SetWord(s + kPid, 0);
}

// A slot for this process, traced by `tracer`: its offset, or -1 when the table is full. A slot whose tracer is gone
// is anyone's.
static int Claim(int pid, int tracer, int options) {
  int i, s, was;
  for (i = 0; i < kSlots; ++i) {
    s = kHead + i * kSlotSize;
    if ((was = Word(s + kPid)) && (was = Word(s + kTracer)) && Gone(was)) Free(s);
    if (ossys_shared_cas32(g_table, s + kPid, 0, pid)) continue;
    SetWord(s + kState, kRunning);
    SetWord(s + kReported, 0);
    SetWord(s + kCommand, 0);
    SetWord(s + kOptions, options);
    for (was = 0; was < 64; was += 8) SetLong(s + kDebug + was, 0);
    SetWord(s + kParent, getppid());
    SetWord(s + kTracer, tracer);
    return s;
  }
  return -1;
}

// The slot of `pid`, a tracee of this process: its offset, or -1.
static int Find(int pid) {
  int i, s, me = getpid();
  for (i = 0; i < kSlots; ++i) {
    s = kHead + i * kSlotSize;
    if (Word(s + kTracer) == me && Word(s + kPid) == pid) return s;
  }
  return -1;
}

////////////////////////////////////////////////////////////////////////////////
// THE TRACEE

// Only a process's first thread is traced.
static bool Traced(struct Machine *m) {
  return g_ptraced && m->tid == m->system->pid;
}

static void Released(void) {
  g_ptraced = false;
  g_slot = -1;
  memset(g_entered, 0, sizeof(g_entered));
  memset(g_again, 0, sizeof(g_again));
}

// A signal that would end the process by its default action is the host's to act on, and Blink never sees it: a traced
// process catches each one, so that it comes to PtraceSignal first (then Blink ends the process by it, as it does for
// those it always catches). Not the signals that stop by default, nor those Blink raises itself for a fault.
static void CatchDefault(int sig) {
  int host;
  struct sigaction sa;
  if (IsSignalIgnoredByDefault(sig)) return;
  switch (sig) {
    case SIGKILL_LINUX: case SIGSTOP_LINUX: case SIGTSTP_LINUX: case SIGTTIN_LINUX: case SIGTTOU_LINUX:
    case SIGSEGV_LINUX: case SIGBUS_LINUX: case SIGILL_LINUX: case SIGFPE_LINUX: case SIGTRAP_LINUX:
    case SIGSYS_LINUX:
      return;
  }
  memset(&sa, 0, sizeof(sa));
  sa.sa_sigaction = OnSignal;
  sa.sa_flags = SA_SIGINFO;
  sigfillset(&sa.sa_mask);
  if ((host = XlatSignal(sig)) > 0) sigaction(host, &sa, 0);
}

static void CatchDefaults(struct Machine *m) {
  int sig;
  LOCK(&m->system->sig_lock);
  for (sig = 1; sig <= 64; ++sig) {
    if (Read64(m->system->hands[sig - 1].handler) == SIG_DFL_LINUX) CatchDefault(sig);
  }
  UNLOCK(&m->system->sig_lock);
}

// A traced program gave a signal its default action again (sigaction, which has just given it the host's): it is
// caught as above. A debugger's child does so for every signal before it starts the program.
void PtraceDefault(int sig) {
  if (g_ptraced) CatchDefault(sig);
}

// struct user_regs_struct as Linux gives it at a stop: `ax` is what the stop shows as rax (-ENOSYS at a system call's
// entry, its result at its exit) and `orig` as orig_rax (the call's number, or -1 outside one).
static void SaveRegisters(struct Machine *m, u8 r[kRegs], u64 ax, u64 orig) {
  memcpy(r + 0, m->r15, 8);
  memcpy(r + 8, m->r14, 8);
  memcpy(r + 16, m->r13, 8);
  memcpy(r + 24, m->r12, 8);
  memcpy(r + 32, m->bp, 8);
  memcpy(r + 40, m->bx, 8);
  memcpy(r + 48, m->r11, 8);
  memcpy(r + 56, m->r10, 8);
  memcpy(r + 64, m->r9, 8);
  memcpy(r + 72, m->r8, 8);
  Write64(r + 80, ax);
  memcpy(r + 88, m->cx, 8);
  memcpy(r + 96, m->dx, 8);
  memcpy(r + 104, m->si, 8);
  memcpy(r + 112, m->di, 8);
  Write64(r + 120, orig);
  Write64(r + 128, m->ip);
  Write64(r + 136, 0x33);  // cs
  Write64(r + 144, (ExportFlags(m->flags) & 0xdd5) | 0x202);  // (the arithmetic flags, the direction and the trap flag; interrupts on)
  memcpy(r + 152, m->sp, 8);
  Write64(r + 160, 0x2b);  // ss
  Write64(r + 168, m->fs.base);
  Write64(r + 176, m->gs.base);
  memset(r + 184, 0, 32);  // ds, es, fs, gs
}

// The registers as the tracer left them in the slot, taken by the tracee as it goes on. rax is the tracer's but at a
// system call's entry, where the call's number (orig_rax) is what the call will read.
static void LoadRegisters(struct Machine *m, const u8 r[kRegs], int kind) {
  memcpy(m->r15, r + 0, 8);
  memcpy(m->r14, r + 8, 8);
  memcpy(m->r13, r + 16, 8);
  memcpy(m->r12, r + 24, 8);
  memcpy(m->bp, r + 32, 8);
  memcpy(m->bx, r + 40, 8);
  memcpy(m->r11, r + 48, 8);
  memcpy(m->r10, r + 56, 8);
  memcpy(m->r9, r + 64, 8);
  memcpy(m->r8, r + 72, 8);
  memcpy(m->ax, r + (kind == kEntry ? 120 : 80), 8);
  memcpy(m->cx, r + 88, 8);
  memcpy(m->dx, r + 96, 8);
  memcpy(m->si, r + 104, 8);
  memcpy(m->di, r + 112, 8);
  m->ip = Read64(r + 128);
  // (The arithmetic flags and the direction; the trap and interrupt flags stay Blink's own.)
  ImportFlags(m, (Read64(r + 144) & ~(u64)0x300) | (m->flags & 0x300));
  memcpy(m->sp, r + 152, 8);
  m->fs.base = Read64(r + 168);
  m->gs.base = Read64(r + 176);
}

// As the tracee goes on: the registers, if the tracer wrote them.
static void TakeRegisters(struct Machine *m, int kind) {
  u8 regs[kRegs];
  if (!Word(g_slot + kChanged)) return;
  __ossys_shared_read(g_table, g_slot + kRegisters, regs, kRegs);
  LoadRegisters(m, regs, kind);
}

// The floating-point and SSE registers as FXSAVE lays them out (struct user_fpregs_struct, 512 bytes), as Blink's
// signal frame has them.
static void SaveFp(struct Machine *m, u8 f[kFp]) {
  int i;
  struct fpstate_linux *fp = (struct fpstate_linux *)f;
  _Static_assert(sizeof(*fp) == kFp, "");
  memset(f, 0, kFp);
  Write16(fp->cwd, m->fpu.cw);
  Write16(fp->swd, m->fpu.sw);
  Write16(fp->ftw, FpuGetAbridgedTagWord(m));
  Write16(fp->fop, m->fpu.op);
  Write64(fp->rip, m->fpu.ip);
  Write64(fp->rdp, m->fpu.dp);
  for (i = 0; i < 8; ++i) X87Store(fp->st[i], *FpuSt(m, i));
  memcpy(fp->xmm, m->xmm, sizeof(fp->xmm));
  Write32(fp->mxcsr, GetMxcsr(m));
  Write32(fp->mxcr_mask, 0xffff);
}

static void LoadFp(struct Machine *m, const u8 f[kFp]) {
  int i;
  const struct fpstate_linux *fp = (const struct fpstate_linux *)f;
  m->fpu.cw = Read16(fp->cwd);
  m->fpu.sw = Read16(fp->swd);
  FpuSetAbridgedTagWord(m, Read16(fp->ftw));
  m->fpu.op = Read16(fp->fop);
  m->fpu.ip = Read64(fp->rip);
  m->fpu.dp = Read64(fp->rdp);
  for (i = 0; i < 8; ++i) *FpuSt(m, i) = X87Load(fp->st[i]);
  memcpy(m->xmm, fp->xmm, sizeof(fp->xmm));
  SetMxcsr(m, Read32(fp->mxcsr) & 0xffff);
}

// A poke, done by the tracee for its tracer: the slot's buffer written at the slot's address, whatever the pages'
// protection (a tracer writes a breakpoint into code). Code translated to WebAssembly is dropped when an executable
// page was written; the interpreter reads each instruction's bytes, and needs nothing. The errno, or 0.
static int Poke(struct Machine *m) {
  static u8 buf[kData];
  i64 addr = (i64)Long(g_slot + kAddress);
  u32 n, part, len = MIN((u32)Word(g_slot + kLength), kData);
  u64 entry;
  bool code = false;
  __ossys_shared_read(g_table, g_slot + kBuffer, buf, len);
  for (n = 0; n < len; n += part) {
    part = MIN(len - n, 4096 - (u32)((addr + n) & 4095));
    if (CopyToUser(m, addr + n, buf + n, part) == -1) break;
    if ((entry = FindPageTableEntry(m, (addr + n) & -4096)) && !(entry & PAGE_XD)) code = true;
  }
  if (m->stashaddr == kShmOnly) {
    m->stashaddr = 0;
    ShmCommit(m);
  }
  if (code) InvalidateSystem(m->system, false, true);
  SetWord(g_slot + kLength, (int)n);
  return n < len ? EFAULT : 0;
}

// The auxiliary vector the program was started with, for its tracer (/proc/<pid>/auxv): from the stack as the
// loader left it, where Blink's start put it (argv.c), into the slot's buffer.
static int Auxv(struct Machine *m) {
  u8 buf[kData];
  u32 n = 0;
  i64 at = g_auxv;
  if (!at) return ENOENT;
  while (n + 16 <= kData) {
    if (CopyFromUser(m, buf + n, at + n, 16) == -1) return EFAULT;
    n += 16;
    if (!Read64(buf + n - 16)) break;
  }
  __ossys_shared_write(g_table, g_slot + kBuffer, buf, n);
  SetWord(g_slot + kLength, (int)n);
  return 0;
}

// A peek, done by the tracee for its tracer: the bytes at the slot's address, as many as can be read up to the first
// page that cannot, into the slot's buffer. The errno, or 0.
static int Peek(struct Machine *m) {
  static u8 buf[kData];
  i64 addr = (i64)Long(g_slot + kAddress);
  u32 n, part, len = MIN((u32)Word(g_slot + kLength), kData);
  for (n = 0; n < len; n += part) {
    part = MIN(len - n, 4096 - (u32)((addr + n) & 4095));
    if (CopyFromUser(m, buf + n, addr + n, part) == -1) break;
  }
  // (A page of shared memory read as a system call reads it: given back at once.)
  if (m->stashaddr == kShmOnly) {
    m->stashaddr = 0;
    ShmCommit(m);
  }
  SetWord(g_slot + kLength, (int)n);
  if (!n && len) return EFAULT;
  __ossys_shared_write(g_table, g_slot + kBuffer, buf, n);
  return 0;
}

// Stops: the registers and the status into the slot, the tracer told, and the tracer's commands done until one says
// to go on. Returns the signal the tracer sends the tracee on with (0 for none). `kind` is what the stop is of a
// system call, `code` the stop's si_code and `fault` its si_addr. A tracer that is gone lets go of its tracees, which run on untraced.
static int Stop(struct Machine *m, int kind, int status, int code, i64 fault, u64 ax, u64 orig) {
  u8 regs[kRegs], info[128], fp[kFp];
  int command, sig = 0;
  bool was, going = false;
  ShmEndRun(m);
  SaveRegisters(m, regs, ax, orig);
  __ossys_shared_write(g_table, g_slot + kRegisters, regs, kRegs);
  memset(info, 0, sizeof(info));
  Write32(info + 0, (status >> 8) & 0x7f);
  Write32(info + 8, code);
  Write64(info + 16, fault);  // si_addr, for a fault's signal
  __ossys_shared_write(g_table, g_slot + kSigInfo, info, sizeof(info));
  SetWord(g_slot + kKind, kind);
  SetWord(g_slot + kStatus, status);
  SetWord(g_slot + kChanged, 0);
  SetWord(g_slot + kCommand, 0);
  SetWord(g_slot + kReported, 0);
  SetWord(g_slot + kState, kStopped);
  ossys_shared_add32(g_table, kEvents, 1);
  Wake(kEvents);
  // (As Linux tells a tracer of a tracee's stop: a debugger sleeps until SIGCHLD, then waits without blocking.)
  kill(g_tracer, SIGCHLD);
  // (What the tracer asks is done as a system call does it: shared pages copied, not taken for a run.)
  was = m->insyscall;
  m->insyscall = true;
  if (!m->sysdepth++) atomic_store_explicit(&m->invalidated, true, memory_order_relaxed);
  while (!going) {
    // (Another thread ended the process: this one must not wait for the tracer.)
    if (atomic_load_explicit(&m->killed, memory_order_acquire)) break;
    if (!(command = Word(g_slot + kCommand))) {
      if (Wait(g_slot + kCommand, 0, 50) == -1 && errno != EAGAIN) {
        if (Gone(g_tracer)) {
          Free(g_slot);
          Released();
          break;
        }
        // (A tracer that went into its wait as the signal reached it has not looked at the table.)
        if (!Word(g_slot + kReported)) kill(g_tracer, kPtraceSignal);
      }
      continue;
    }
    switch (command) {
      case kPeek:
        SetWord(g_slot + kResult, Peek(m));
        break;
      case kPoke:
        SetWord(g_slot + kResult, Poke(m));
        break;
      case kGetFp:
        SaveFp(m, fp);
        __ossys_shared_write(g_table, g_slot + kBuffer, fp, kFp);
        SetWord(g_slot + kResult, 0);
        break;
      case kSetFp:
        __ossys_shared_read(g_table, g_slot + kBuffer, fp, kFp);
        LoadFp(m, fp);
        SetWord(g_slot + kResult, 0);
        break;
      case kAuxv:
        SetWord(g_slot + kResult, Auxv(m));
        break;
      case kCont:
      case kSyscall:
      case kSingleStep:
        g_mode = command;
        sig = Word(g_slot + kSig);
        TakeRegisters(m, kind);
        going = true;
        break;
      case kDetach:
        sig = Word(g_slot + kSig);
        TakeRegisters(m, kind);
        Free(g_slot);
        Released();
        going = true;
        break;
      default:
        SetWord(g_slot + kResult, EIO);
        break;
    }
    if (going) break;
    SetWord(g_slot + kCommand, 0);
    SetWord(g_slot + kReply, 1);
    Wake(g_slot + kReply);
  }
  --m->sysdepth;
  CollectPageLocks(m);
  m->insyscall = was;
  // (A step is taken where the instruction loop looks at m->attention.)
  if (g_ptraced && g_mode == kSingleStep) atomic_store_explicit(&m->attention, true, memory_order_release);
  return sig;
}

static int Options(void) {
  return Word(g_slot + kOptions);
}

static int SignalStatus(int sig) {
  return sig << 8 | 0x7f;
}

static int EventStatus(int event) {
  return (SIGTRAP_LINUX | event << 8) << 8 | 0x7f;
}

// Between two instructions, with m->attention set and no signal to deliver (CheckForSignals): a tracee told to step
// runs one instruction as the interpreter does, never translated code, and stops with SIGTRAP. An instruction that
// faults stops with its signal instead (it leaves by HaltMachine). Whether it stepped.
bool PtraceStep(struct Machine *m) {
  int sig;
  if (g_mode != kSingleStep || !Traced(m)) return false;
  JitlessDispatch(m, 0, 0, 0);
  if (!g_ptraced || g_mode != kSingleStep) return true;  // (the instruction was a system call that stopped, or let go)
  if ((sig = Stop(m, kNone, SignalStatus(SIGTRAP_LINUX), kTrapTrace, 0, Get64(m->ax), -1))) EnqueueSignal(m, sig);
  return true;
}

// Where the program's auxiliary vector is on its stack, noted at its start (argv.c) for Auxv.
void PtraceAuxv(i64 at) {
  g_auxv = at;
}

// A system call's stop, if the tracer asked for them (PTRACE_SYSCALL).
static void SyscallStop(struct Machine *m, int kind, u64 ax, u64 number) {
  int sig, trap;
  if (!g_ptraced || g_mode != kSyscall) return;
  trap = SIGTRAP_LINUX | (Options() & kOptSysGood ? 0x80 : 0);
  if ((sig = Stop(m, kind, SignalStatus(trap), trap, 0, ax, number))) EnqueueSignal(m, sig);
}

static int Depth(struct Machine *m) {
  return MAX(0, MIN(m->sysdepth, kDepths) - 1);
}

// At a system call's entry, the call's number still in rax.
void PtraceSyscallEntry(struct Machine *m) {
  int d = Depth(m);
  if (!Traced(m)) return;
  g_entered[d] = g_again[d] = false;
  g_number[d] = Get64(m->ax);
  if (g_mode != kSyscall) return;
  g_entered[d] = true;
  SyscallStop(m, kEntry, -ENOSYS_LINUX, g_number[d]);
}

// At a system call's end, its result in rax. Only a call whose entry was reported has its exit reported; one that a
// signal's stop reported as left (below) is entered again first, as Linux enters a restarted call.
void PtraceSyscallExit(struct Machine *m) {
  int d = MAX(0, MIN(m->sysdepth, kDepths - 1));
  if (!Traced(m) || !g_entered[d]) return;
  g_entered[d] = false;
  if (g_again[d]) {
    g_again[d] = false;
    SyscallStop(m, kEntry, -ENOSYS_LINUX, g_number[d]);
  }
  SyscallStop(m, kExit, Get64(m->ax), g_number[d]);
}

// A signal about to be delivered (or acted on by default): the tracee stops, and goes on with the signal its tracer
// gives it, which is returned (0: none); `code` is its si_code. A signal that comes inside a system call (one that interrupts a wait, or a
// program's own kill of itself) is reported after the call's exit, as Linux orders them: the exit is reported here
// first, with `left` as its result, and if the call goes on afterwards (kPtraceRestart) its entry again at its end.
int PtraceSignal(struct Machine *m, int sig, int code, i64 left) {
  int d;
  bool fault;
  if (!Traced(m) || sig == SIGKILL_LINUX) return sig;
  if (m->sysdepth > 0 && g_entered[(d = Depth(m))] && !g_again[d]) {
    SyscallStop(m, kExit, left, g_number[d]);
    if (left == kPtraceRestart) {
      g_again[d] = true;
    } else {
      g_entered[d] = false;
    }
    if (!g_ptraced) return sig;
  }
  fault = sig == SIGSEGV_LINUX || sig == SIGBUS_LINUX || sig == SIGILL_LINUX || sig == SIGFPE_LINUX || sig == SIGTRAP_LINUX;
  return Stop(m, kNone, SignalStatus(sig), code, fault ? m->faultaddr : 0, Get64(m->ax), -1);
}

// Which event a fork is, as the tracer's options ask: 0 if it does not follow this one.
static int ForkEvent(struct Machine *m, u64 flags) {
  int options = Options();
  bool vfork = (flags & CLONE_VFORK_LINUX) || g_number[Depth(m)] == 0x3A;
  if (vfork) return options & kOptVfork ? kEventVfork : 0;
  if (!(flags & 255) || (flags & 255) == SIGCHLD_LINUX) return options & kOptFork ? kEventFork : 0;
  return options & kOptClone ? kEventClone : 0;
}

// fork, in the parent: when the tracer follows forks, the child is traced too (PtraceForked), and the parent stops with
// the event once the child is in the table, so that the tracer finds it there.
void PtraceFork(struct Machine *m, int child, u64 flags) {
  int i, s, event, seen, sig;
  if (!Traced(m) || !(event = ForkEvent(m, flags))) return;
  for (i = 0; i < 2000 && !Gone(child); ++i) {
    seen = Word(kEvents);
    for (s = kHead; s < kHead + kSlots * kSlotSize; s += kSlotSize) {
      if (Word(s + kPid) == child && Word(s + kState) == kStopped) break;
    }
    if (s < kHead + kSlots * kSlotSize) break;
    Wait(kEvents, seen, 1);
  }
  SetLong(g_slot + kMessage, child);
  if ((sig = Stop(m, kNone, EventStatus(event), SIGTRAP_LINUX | event << 8, 0, Get64(m->ax), -1))) EnqueueSignal(m, sig);
}

// fork, in the child: it traces nobody; if its parent is traced and the tracer follows this fork it takes a slot of
// its own, with its parent's tracer and options, and stops as by SIGSTOP before it runs; else it is not traced.
void PtraceForked(struct Machine *m, u64 flags) {
  int s, event, options;
  atomic_store(&g_tracing, 0);
  if (!g_ptraced) return;
  event = m->tid == m->system->pid ? ForkEvent(m, flags) : 0;
  options = Options();
  Released();
  if (!event || (s = Claim(m->system->pid, g_tracer, options)) < 0) return;
  g_slot = s;
  g_mode = kCont;
  g_ptraced = true;
  CatchDefaults(m);
  // (The stop is the child's first: the fork's exit is not its to report.)
  if ((event = Stop(m, kNone, SignalStatus(SIGSTOP_LINUX), SI_USER_LINUX, 0, Get64(m->ax), -1))) EnqueueSignal(m, event);
}

// exec of a Linux program, the new program loaded and nothing of it run: the event's stop if the tracer asked for
// it, else SIGTRAP's, as ptrace has it; then execve's exit.
void PtraceExec(struct Machine *m) {
  bool entered = g_entered[0];
  if (!g_ptraced) return;
  memset(g_entered, 0, sizeof(g_entered));
  memset(g_again, 0, sizeof(g_again));
  if (Options() & kOptExec) {
    SetLong(g_slot + kMessage, m->system->pid);
    Stop(m, kNone, EventStatus(kEventExec), SIGTRAP_LINUX | kEventExec << 8, 0, 0, -1);
  } else {
    Stop(m, kNone, SignalStatus(SIGTRAP_LINUX), SI_USER_LINUX, 0, 0, -1);
  }
  if (entered) SyscallStop(m, kExit, 0, 0x3B);
}

// The process ends, with `status` as wait would give it: the event's stop if the tracer asked for it, and the status
// left in the table for a tracer that is not the parent (OSSys tells only the parent).
void PtraceExit(struct Machine *m, int status) {
  if (!g_ptraced) return;
  if (Options() & kOptExit) {
    SetLong(g_slot + kMessage, status);
    Stop(m, kNone, EventStatus(kEventExit), SIGTRAP_LINUX | kEventExit << 8, 0, Get64(m->ax), -1);
    if (!g_ptraced) return;
  }
  SetWord(g_slot + kStatus, status);
  SetWord(g_slot + kState, kExited);
  ossys_shared_add32(g_table, kEvents, 1);
  Wake(kEvents);
  // (OSSys tells the parent; a tracer that is not the parent is told here.)
  if (g_tracer != getppid()) kill(g_tracer, SIGCHLD);
}

// Around the exec of a program that is not a Linux program: Blink is replaced, and the trace ends there. (If the
// exec fails, the tracee is as it was.)
void PtraceLeaving(bool leaving) {
  if (g_ptraced) SetWord(g_slot + kState, leaving ? kLeft : kRunning);
}

// Whether `pid` is a Blink process (which alone can be a tracer).
static bool IsBlink(int pid) {
  char path[40], comm[16];
  int fd, n;
  snprintf(path, sizeof(path), "/proc/%d/comm", pid);
  if ((fd = open(path, O_RDONLY)) < 0) return false;
  n = (int)read(fd, comm, sizeof(comm) - 1);
  close(fd);
  return n >= 5 && !memcmp(comm, "blink", 5) && (n == 5 || comm[5] == '\n');
}

// PTRACE_TRACEME: the parent is the tracer, and is told that it is one. A parent that is not a Blink process could
// never ask anything of its tracee: the request is taken and nothing follows from it.
static i64 TraceMe(struct Machine *m) {
  int s, parent = getppid();
  if (g_ptraced) return eperm();
  if (!IsBlink(parent)) return 0;
  if (!Open()) return eperm();
  if ((s = Claim(m->system->pid, parent, 0)) < 0) return eperm();
  g_slot = s;
  g_tracer = parent;
  g_mode = kCont;
  memset(g_entered, 0, sizeof(g_entered));
  memset(g_again, 0, sizeof(g_again));
  g_ptraced = true;
  CatchDefaults(m);
  kill(parent, kPtraceSignal);
  return 0;
}

////////////////////////////////////////////////////////////////////////////////
// THE TRACER

// Asks the stopped tracee of slot `s` to do `command`, and waits for it: 0, or -1 with the tracee's errno (ESRCH if it
// died meanwhile).
static int Ask(int s, int command) {
  int r, pid = Word(s + kPid);
  SetWord(s + kReply, 0);
  SetWord(s + kCommand, command);
  Wake(s + kCommand);
  while (!Word(s + kReply)) {
    if (Wait(s + kReply, 0, 50) == -1 && errno != EAGAIN && Gone(pid)) return (int)esrch();
  }
  if ((r = Word(s + kResult))) {
    errno = r;
    return -1;
  }
  return 0;
}

// A transfer's length as the tracee left it in slot `s`, believed as far as `most` (and the buffer's size).
static int Length(int s, u32 most) {
  u32 n = (u32)Word(s + kLength);
  return (int)MIN(n, MIN(most, kData));
}

// Reads up to `len` bytes (kData at most) at `addr` of the tracee's memory: how many, or -1.
static int ReadTracee(int s, i64 addr, u8 *buf, u32 len) {
  int n;
  SetLong(s + kAddress, addr);
  SetWord(s + kLength, (int)len);
  if (Ask(s, kPeek) == -1) return -1;
  n = Length(s, len);
  __ossys_shared_read(g_table, s + kBuffer, buf, n);
  return n;
}

// Writes `len` bytes (kData at most) at `addr` of the tracee's memory: 0, or -1.
static int WriteTracee(int s, i64 addr, const u8 *buf, u32 len) {
  if (len > kData) return (int)einval();
  SetLong(s + kAddress, addr);
  SetWord(s + kLength, (int)len);
  __ossys_shared_write(g_table, s + kBuffer, buf, len);
  return Ask(s, kPoke);
}

// The registers of slot `s` written by the tracer: the tracee takes them when it goes on.
static void SetRegisters(int s, const u8 *regs, u32 off, u32 len) {
  __ossys_shared_write(g_table, s + kRegisters + off, regs, len);
  SetWord(s + kChanged, 1);
}

// PTRACE_GETFPREGS and PTRACE_SETFPREGS, and the NT_PRFPREG set: up to `len` bytes of the FXSAVE image at `addr` in
// the tracer. A shorter write leaves the rest as it was.
static i64 GetFp(struct Machine *m, int s, i64 addr, u64 len) {
  u8 fp[kFp];
  if (Ask(s, kGetFp) == -1) return -1;
  __ossys_shared_read(g_table, s + kBuffer, fp, kFp);
  return CopyToUserWrite(m, addr, fp, MIN(len, kFp));
}

static i64 SetFp(struct Machine *m, int s, i64 addr, u64 len) {
  u8 fp[kFp];
  if (Ask(s, kGetFp) == -1) return -1;
  __ossys_shared_read(g_table, s + kBuffer, fp, kFp);
  if (CopyFromUserRead(m, fp, addr, MIN(len, kFp)) == -1) return -1;
  __ossys_shared_write(g_table, s + kBuffer, fp, kFp);
  return Ask(s, kSetFp);
}

// What PTRACE_GET_SYSCALL_INFO says of the stop: struct ptrace_syscall_info in `info`, and its length.
static int SyscallInfo(int s, u8 info[88]) {
  u8 r[kRegs];
  int kind = Word(s + kKind);
  i64 ax;
  __ossys_shared_read(g_table, s + kRegisters, r, kRegs);
  memset(info, 0, 88);
  info[0] = kind;                      // op: none, entry, exit
  Write32(info + 4, 0xC000003E);       // AUDIT_ARCH_X86_64
  memcpy(info + 8, r + 128, 8);        // rip
  memcpy(info + 16, r + 152, 8);       // rsp
  if (kind == kEntry) {
    memcpy(info + 24, r + 120, 8);     // the number
    memcpy(info + 32, r + 112, 8);     // rdi
    memcpy(info + 40, r + 104, 8);     // rsi
    memcpy(info + 48, r + 96, 8);      // rdx
    memcpy(info + 56, r + 56, 8);      // r10
    memcpy(info + 64, r + 72, 8);      // r8
    memcpy(info + 72, r + 64, 8);      // r9
    return 80;
  } else if (kind == kExit) {
    ax = (i64)Read64(r + 80);
    Write64(info + 24, ax);
    info[32] = -4095 <= ax && ax < 0;  // is_error
    return 33;
  }
  return 24;
}

i64 SysPtrace(struct Machine *m, i64 request, i64 pid, i64 addr, i64 data) {
  u8 buf[128], regs[kRegs], iov[16];
  int s, n;
  u64 len;
  if (request == kTraceMe) return TraceMe(m);
  // (A process that is running cannot be made to stop and listen: there is no attaching.)
  if (request == kAttach || request == kSeize) return enosys();
  if (!Open() || (s = Find((int)pid)) < 0) return esrch();
  atomic_store(&g_tracing, 1);
  if (request == kKill) {
    kill((int)pid, SIGKILL);
    return 0;
  }
  if (Word(s + kState) != kStopped) return esrch();
  switch (request) {
    case kPeekText:
    case kPeekData:
      if (ReadTracee(s, addr, buf, 8) != 8) {
        errno = EIO;
        return -1;
      }
      return CopyToUserWrite(m, data, buf, 8);
    case kPokeText:
    case kPokeData:
      Write64(buf, data);
      if (WriteTracee(s, addr, buf, 8) == -1) {
        errno = EIO;
        return -1;
      }
      return 0;
    case kPeekUser:
    case kPokeUser:
      // (struct user: the registers, then what describes a core file, of which nothing is kept, then the debug
      // registers, which are words here and stop nothing: one that would enable a breakpoint is refused.)
      if ((addr & 7) || addr < 0 || addr >= kUserSize) {
        errno = EIO;
        return -1;
      }
      if (request == kPeekUser) {
        memset(buf, 0, 8);
        if (addr < kRegs) __ossys_shared_read(g_table, s + kRegisters + (int)addr, buf, 8);
        else if (addr >= kUserDebug) __ossys_shared_read(g_table, s + kDebug + (int)(addr - kUserDebug), buf, 8);
        return CopyToUserWrite(m, data, buf, 8);
      }
      Write64(buf, data);
      if (addr < kRegs) {
        SetRegisters(s, buf, (u32)addr, 8);
      } else if (addr >= kUserDebug) {
        if (addr == kUserDebug + 7 * 8 && (data & 255)) {
          errno = EIO;
          return -1;
        }
        __ossys_shared_write(g_table, s + kDebug + (int)(addr - kUserDebug), buf, 8);
      } else {
        errno = EIO;
        return -1;
      }
      return 0;
    case kCont:
    case kSyscall:
    case kSingleStep:
    case kDetach:
      if (data < 0 || data > 64) {
        errno = EIO;
        return -1;
      }
      SetWord(s + kSig, (int)data);
      SetWord(s + kState, kRunning);
      SetWord(s + kCommand, (int)request);
      Wake(s + kCommand);
      return 0;
    case kGetRegs:
      __ossys_shared_read(g_table, s + kRegisters, regs, kRegs);
      return CopyToUserWrite(m, data, regs, kRegs);
    case kSetRegs:
      if (CopyFromUserRead(m, regs, data, kRegs) == -1) return -1;
      SetRegisters(s, regs, 0, kRegs);
      return 0;
    case kGetFpRegs:
      return GetFp(m, s, data, kFp);
    case kSetFpRegs:
      return SetFp(m, s, data, kFp);
    case kGetRegSet:
    case kSetRegSet:
      // (NT_PRSTATUS and NT_PRFPREG; not the extended state, without which a debugger shows the SSE registers and
      // not the upper halves of AVX's.)
      if (addr != kSetGeneral && addr != kSetFloating) return einval();
      if (CopyFromUserRead(m, iov, data, 16) == -1) return -1;
      len = MIN(Read64(iov + 8), addr == kSetGeneral ? kRegs : kFp);
      if (addr == kSetFloating) {
        if ((request == kGetRegSet ? GetFp : SetFp)(m, s, Read64(iov), len) == -1) return -1;
      } else if (request == kGetRegSet) {
        __ossys_shared_read(g_table, s + kRegisters, regs, kRegs);
        if (CopyToUserWrite(m, Read64(iov), regs, len) == -1) return -1;
      } else {
        if (CopyFromUserRead(m, regs, Read64(iov), len) == -1) return -1;
        SetRegisters(s, regs, 0, (u32)len);
      }
      Write64(iov + 8, len);
      return CopyToUserWrite(m, data, iov, 16);
    case kSetOptions:
      if (data & ~(i64)(kOptSysGood | kOptFork | kOptVfork | kOptClone | kOptExec | kOptVforkDone | kOptExit |
                        kOptSeccomp | kOptExitKill)) {
        return einval();
      }
      SetWord(s + kOptions, (int)data);
      return 0;
    case kGetEventMsg:
      __ossys_shared_read(g_table, s + kMessage, buf, 8);
      return CopyToUserWrite(m, data, buf, 8);
    case kGetSigInfo:
      __ossys_shared_read(g_table, s + kSigInfo, buf, 128);
      return CopyToUserWrite(m, data, buf, 128);
    case kGetSyscallInfo:
      n = SyscallInfo(s, buf);
      if (CopyToUserWrite(m, data, buf, MIN((u64)addr, (u64)n)) == -1) return -1;
      return n;
    default:
      errno = EIO;
      return -1;
  }
}

// process_vm_readv, of a stopped tracee alone (what strace reads a tracee's strings by): the tracee copies the bytes
// through its slot. How many bytes were read before the first that could not be.
i64 SysProcessVmReadv(struct Machine *m, i32 pid, i64 liov, u64 lcnt, i64 riov, u64 rcnt, u64 flags) {
  static _Thread_local u8 buf[kData];
  u8 l[16], r[16];
  int s, n;
  u64 li = 0, ri, ldone = 0, rdone, llen = 0, rlen, part;
  i64 lbase = 0, rbase, total = 0;
  if (!atomic_load(&g_tracing)) return enosys();
  if (flags || lcnt > 1024 || rcnt > 1024) return einval();
  if (!Open() || (s = Find(pid)) < 0 || Word(s + kState) != kStopped) return esrch();
  for (ri = 0; ri < rcnt; ++ri) {
    if (CopyFromUserRead(m, r, riov + ri * 16, 16) == -1) return -1;
    rbase = Read64(r);
    rlen = Read64(r + 8);
    for (rdone = 0; rdone < rlen; rdone += n) {
      // (The local buffer the next bytes go into.)
      while (ldone == llen) {
        if (li == lcnt) return total;
        if (CopyFromUserRead(m, l, liov + li++ * 16, 16) == -1) return -1;
        lbase = Read64(l);
        llen = Read64(l + 8);
        ldone = 0;
      }
      part = MIN(MIN(rlen - rdone, llen - ldone), kData);
      if ((n = ReadTracee(s, rbase + rdone, buf, (u32)part)) <= 0) {
        if (total) return total;
        return n ? -1 : efault();
      }
      if (CopyToUserWrite(m, lbase + ldone, buf, n) == -1) return -1;
      ldone += n;
      total += n;
      if ((u64)n < part) return total;
    }
  }
  return total;
}

// An open of a path under /proc that OSSys has not: /proc/<pid>/auxv of this process's stopped tracee is a file of
// the tracee's auxiliary vector (a temporary file, unlinked: a debugger seeks in it). The descriptor, or -1 (ENOENT).
int PtraceOpen(struct Machine *m, const char *path) {
  static _Atomic(int) count;
  u8 buf[kData];
  char name[64];
  const char *p;
  int s, n, fd, pid = 0;
  for (p = path + 6; '0' <= *p && *p <= '9' && pid < 100000000; ++p) pid = pid * 10 + (*p - '0');
  if (!atomic_load(&g_tracing) || p == path + 6 || strcmp(p, "/auxv")) return enoent();
  if (!Open() || (s = Find(pid)) < 0 || Word(s + kState) != kStopped || Ask(s, kAuxv) == -1) return enoent();
  n = Length(s, kData);
  __ossys_shared_read(g_table, s + kBuffer, buf, n);
  snprintf(name, sizeof(name), "/tmp/.blink-auxv-%d-%d", m->system->pid, atomic_fetch_add(&count, 1));
  if ((fd = open(name, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0600)) == -1) return enoent();
  unlink(name);
  if (write(fd, buf, n) != n || lseek(fd, 0, SEEK_SET)) {
    close(fd);
    return enoent();
  }
  return fd;
}

static bool Wanted(int want, int pid) {
  return want == pid || want <= 0;
}

// wait4. Until this process is a tracer, OSSys's own, as before (it returns to look in the table when a tracee makes
// itself known). A tracer's reports a tracee's stop, from the table, before a child's change of state, from OSSys;
// with neither to report it waits on the table's count of stops, looking at its children meanwhile (every
// millisecond for a while after something happened, then every 20 ms). A tracee that is not the tracer's child (a
// tracee's child, followed) is waited for wholly through the table: its exit status is there, or it is found gone.
// `*guest` says that `*wstatus` is already as Linux has it.
int PtraceWait(struct Machine *m, int pid, int *wstatus, int options, struct rusage *ru, bool *guest) {
  int s, rc, me, tp, state, seen, mine, wanted, idle = 0;
  bool foreign;
  *guest = false;
  for (;;) {
    if (!atomic_load(&g_tracing)) {
      if ((rc = wait4(pid, wstatus, options, ru)) == -1 && errno == EINTR) {
        if (atomic_load(&g_tracing)) continue;
        if (CheckInterrupt(m, true)) return -1;
        continue;
      }
      return rc;
    }
    if (!Open()) {
      atomic_store(&g_tracing, 0);
      continue;
    }
    me = m->system->pid;
    seen = Word(kEvents);
    mine = wanted = 0;
    foreign = false;
    for (s = kHead; s < kHead + kSlots * kSlotSize; s += kSlotSize) {
      if (Word(s + kTracer) != me || !(tp = Word(s + kPid))) continue;
      ++mine;
      if (!Wanted(pid, tp)) continue;
      ++wanted;
      state = Word(s + kState);
      if (state == kStopped && !ossys_shared_cas32(g_table, s + kReported, 0, 1)) {
        *wstatus = Word(s + kStatus);
        *guest = true;
        memset(ru, 0, sizeof(*ru));
        return tp;
      }
      if (Word(s + kParent) != me) {
        if (pid == tp) foreign = true;
        if (Gone(tp)) {
          // (Its own account of its end; one that left for a program of OSSys's own has none: 0. Else killed.)
          *wstatus = state == kExited ? Word(s + kStatus) : state == kLeft ? 0 : SIGKILL_LINUX;
          *guest = true;
          memset(ru, 0, sizeof(*ru));
          Free(s);
          return tp;
        }
      }
    }
    if (!foreign) {
      rc = wait4(pid, wstatus, options | WNOHANG, ru);
      if (rc > 0) {
        if ((WIFEXITED(*wstatus) || WIFSIGNALED(*wstatus)) && (s = Find(rc)) >= 0) Free(s);
        return rc;
      }
      if (rc == -1 && errno != EINTR && (errno != ECHILD || !wanted)) return -1;
      if (!mine) {
        // (No tracee left: this process is a tracer no longer, and its wait is OSSys's own again.)
        atomic_store(&g_tracing, 0);
        continue;
      }
    }
    if (options & WNOHANG) return 0;
    // (After the table was looked at: the SIGCHLD that comes with a tracee's stop finds the stop reported.)
    if ((m->signals & ~m->sigmask) && CheckInterrupt(m, true)) {
      errno = EINTR;
      return -1;
    }
    if (!Wait(kEvents, seen, idle < 50 ? 1 : 20) || errno == EAGAIN) {
      idle = 0;
    } else {
      ++idle;
    }
  }
}
