// A translator from x86-64 to WebAssembly for Blink on OSSys. Part of OSSys's Blink port; ISC licence, as Blink.
//
// Blink's interpreter decodes and dispatches every instruction. Here a run of instructions that is entered often (a
// "path": from the instruction after a branch to the next branch, within one page) is turned into a WebAssembly
// function that does what the interpreter would, with decoding and dispatch gone. The commonest instructions are
// done in WebAssembly itself (moves, arithmetic and logic with Blink's flags, lea, push and pop, cmov, setcc, the
// jumps, call and ret), with the guest's registers and flags kept in locals for the length of the path; for the
// others it writes them back, sets the instruction pointer and length and calls the instruction's handler with its
// decoded fields as constants. Paths are compiled in batches, one module of many functions (a module costs about
// 150 us to make, a function in a batch a few), handed to OSSys with ossys_code_load, and put in the function table.
// One path goes on to the next by a tail call through the table: to a fixed address by a link filled the first time
// (a jump, a call, either side of a conditional jump), else (a ret, an indirect jump) through a small cache of the
// paths found lately, so a loop runs without coming back to the interpreter, or to C at all.
//
// When a path is left: at its end when the next path is not translated, when the machine wants attention (a signal,
// another thread) or its TLB is to be flushed, now and then (a count of the paths run, so that the interpreter sees
// a system call, where OSSys delivers signals), when an instruction leaves the instruction pointer elsewhere than the
// next instruction (a string instruction repeating, a fault), and at once while a longjmp passes (Blink leaves a
// faulting instruction by longjmp, which on OSSys unwinds the stack with Asyncify: generated code is not
// instrumented, so after every call it returns if __asyncify_state says an unwind is under way). System calls and
// other precious instructions are never in a path, so fork never finds generated code on the stack.
//
// What is translated: only 64-bit code, from pages that are executable and not writable and not shared (a writable
// alias of a shared page would change it unseen). Code in writable pages
// (programs that make code themselves) is interpreted, as Blink compares an instruction's bytes before each use.
// When a page that was executable is unmapped, made non-executable or made writable, or a program is replaced by
// execve, every thread throws away its translations (an epoch, compared at each entry from the interpreter and each
// chain). Translations are the thread's own: OSSys gives every thread its own instance and function table.
//
// BLINK_WASMJIT=0 turns translation off; BLINK_WASMJIT_HOT=<n> (default 50) is how often a path is entered before it
// is translated; BLINK_WASMJIT_STATS=<file> appends counts to the file as it goes, and at exit the commonest
// instructions left to handlers.
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sched.h>
#include <ossys/code.h>
#include "blink/endian.h"
#include "blink/flags.h"
#include "blink/machine.h"
#include "blink/modrm.h"
#include "blink/rde.h"
#include "blink/shm.h"
#include "blink/x86.h"
#include "blink/wasmjit.h"

#define kCacheBits 15
#define kCacheSize (1u << kCacheBits)
#define kMaxPath   64
#define kBatch     48
#define kMaxMods   2048
#define kLinks     (1 << 18)
#define kBudget    0x4000
#define kJumpBits  12
#define kPages     4096

// An entry of the thread's own table of pages, for memory accesses done in WebAssembly: filled when Blink's TLB is,
// emptied when it is. A tag is the page when the access is allowed there, else 1 (no page).
struct Page {
  u64 rtag, wtag;
  u32 delta;  // the host address less the guest address, modulo 2^32
  u32 pad[3];
};

struct Jump {
  u64 ip;
  u32 fn, pad;
};

enum { kFnNone = 0, kFnNever = -1, kFnQueued = -2 };

struct Entry {
  u64 ip;
  int fn;  // table index of the translated path, or one of the kFn values
  int count;
};

struct Ins {
  u64 rde;
  i64 disp;
  u64 uimm0;
  u64 next;
  u32 op;  // table index of the handler
  u8 len;
};

struct Buf {
  u8 *p;
  size_t n, cap;
};

static _Atomic(unsigned) g_epoch;
static int g_off = -1;  // -1: not yet read from the environment
static int g_hot = 50;
static FILE *g_stats;
static _Atomic(long) g_paths, g_modules, g_bytes, g_flushes, g_failed, g_entries, g_chained, g_never;

// With statistics on, each path counts its entries, and the commonest instructions left to handlers are listed.
#define kProfMax 65536
static u32 *g_prof;
static struct Ins (*g_profins)[kMaxPath];
static u8 *g_proflen;
static _Atomic(int) g_profn;
static u32 g_slow[0x400];  // with statistics on: how often each opcode's memory access went to its handler

static _Thread_local struct {
  bool ready, head;
  unsigned epoch;
  struct System *sys;
  struct Entry *e;
  unsigned used;
  int mods[kMaxMods];
  int nmods;
  struct Entry *pending[kBatch];
  int npending;
  unsigned chains;
  // A path's ends that go to a known address each have a link, where the table index of the path there is kept
  // once known; budget counts down the paths run, so that now and then the interpreter sees a system call.
  u32 *links;
  int nlinks;
  int budget;
  // For the ends that go where only the running knows (a ret, an indirect jump), paths found lately, by address.
  struct Jump *jumps;
  struct Page *pages;
  struct Machine *m;
} t;

void WasmJitResetTlb(struct Machine *m) {
  int i;
  if (m != t.m || !t.pages) return;
  for (i = 0; i < kPages; ++i) t.pages[i].rtag = t.pages[i].wtag = 1;
}

void WasmJitFill(struct Machine *m, u64 page, u64 entry) {
  struct Page *p;
  u8 *host;
  if (m != t.m || !t.pages) return;
  p = t.pages + (page >> 12 & (kPages - 1));
  p->rtag = p->wtag = 1;
  if (!(entry & PAGE_U) || !(host = GetPageAddress(m->system, entry, false))) return;
  p->delta = (u32)(uintptr_t)host - (u32)page;
  p->rtag = page;
  if (entry & PAGE_RW) p->wtag = page;
}

// A page's entry dropped from the table (a shared page's copy at the end of a run, shm.c).
void WasmJitForget(struct Machine *m, u64 page) {
  struct Page *p;
  if (m != t.m || !t.pages) return;
  p = t.pages + (page >> 12 & (kPages - 1));
  if (p->rtag == page || p->wtag == page) p->rtag = p->wtag = 1;
}

void WasmJitInvalidate(void) {
  atomic_fetch_add_explicit(&g_epoch, 1, memory_order_release);
}

static void PrintStats(void) {
  fprintf(g_stats, "wasmjit: %ld paths in %ld modules (%ld bytes), %ld flushes, %ld failed loads, %ld entries, %ld chained, %ld never\n", (long)g_paths,
          (long)g_modules, (long)g_bytes, (long)g_flushes, (long)g_failed, (long)g_entries, (long)g_chained, (long)g_never);
  fflush(g_stats);
}

static void Profile(void);

static void Configure(void) {
  const char *s;
  g_off = (s = getenv("BLINK_WASMJIT")) && !strcmp(s, "0");
  if ((s = getenv("BLINK_WASMJIT_HOT")) && atoi(s) > 0) g_hot = atoi(s);
  if ((s = getenv("BLINK_WASMJIT_STATS")) && *s && (g_stats = fopen(s, "a"))) {
    g_prof = (u32 *)calloc(kProfMax, sizeof(*g_prof));
    g_profins = calloc(kProfMax, sizeof(*g_profins));
    g_proflen = (u8 *)calloc(kProfMax, 1);
    atexit(Profile);
  }
}

// ---- The cache of paths, this thread's ----------------------------------------------------------------------------

static void FlushCache(void) {
  int i;
  for (i = 0; i < t.nmods; ++i) ossys_code_unload(t.mods[i]);
  t.nmods = 0;
  t.npending = 0;
  t.used = 0;
  t.nlinks = 0;
  if (t.links) memset(t.links, 0, kLinks * sizeof(*t.links));
  if (t.jumps) memset(t.jumps, 0, sizeof(struct Jump) << kJumpBits);
  if (t.e) memset(t.e, 0, kCacheSize * sizeof(*t.e));
  ++g_flushes;
}

static bool Ready(struct Machine *m) {
  unsigned epoch = atomic_load_explicit(&g_epoch, memory_order_acquire);
  if (!t.ready) {
    if (g_off < 0) Configure();
    if (g_off || !(t.e = (struct Entry *)calloc(kCacheSize, sizeof(*t.e))) ||
        !(t.links = (u32 *)calloc(kLinks, sizeof(*t.links))) ||
        !(t.jumps = (struct Jump *)calloc(1 << kJumpBits, sizeof(struct Jump))) ||
        !(t.pages = (struct Page *)malloc(kPages * sizeof(struct Page)))) {
      free(t.e), free(t.links), free(t.jumps);
      return false;
    }
    t.budget = kBudget;
    t.m = m;
    t.ready = true;
    WasmJitResetTlb(m);
    t.epoch = epoch;
    t.sys = m->system;
  }
  if (t.epoch != epoch || t.sys != m->system || t.m != m) {
    // (another machine: execve's, whose pages are not those the table holds)
    FlushCache();
    t.epoch = epoch;
    t.sys = m->system;
    t.m = m;
    WasmJitResetTlb(m);
  }
  return true;
}

// (An empty slot has ip 0, which no path starts at.)
static struct Entry *Find(u64 ip, bool add) {
  unsigned i = (unsigned)((ip * 0x9e3779b97f4a7c15ull) >> (64 - kCacheBits));
  if (!ip) return 0;
  for (;; i = (i + 1) & (kCacheSize - 1)) {
    if (t.e[i].ip == ip) return t.e + i;
    if (!t.e[i].ip) {
      if (!add || t.used >= kCacheSize / 4 * 3) return 0;
      ++t.used;
      t.e[i].ip = ip;
      return t.e + i;
    }
  }
}

// ---- Decoding a path ----------------------------------------------------------------------------------------------

static int DecodePath(struct Machine *m, u64 ip, struct Ins *out) {
  u64 entry, pc = ip;
  u8 *host;
  int n = 0, cls;
  struct XedDecodedInst x;
  nexgen32e_f op;
  if (m->mode.omode != XED_MODE_LONG) return 0;
  entry = FindPageTableEntry(m, ip & -4096);
  // (Not from a page mapped from the host on its own, as every shared mapping is: another mapping of the same object,
  // writable, could change it with nothing here told, so code there is interpreted, never kept translated.)
  if (!entry || !(entry & PAGE_V) || (entry & PAGE_XD) || (entry & PAGE_RW) || (entry & PAGE_RSRV) || (entry & PAGE_MUG)) {
    if (g_stats) fprintf(g_stats, "wasmjit: not translated at %#llx: entry %#llx\n", (unsigned long long)ip, (unsigned long long)entry);
    return 0;
  }
  if (!(host = GetPageAddress(m->system, entry, false))) return 0;
  while (n < kMaxPath) {
    unsigned off = pc & 4095, avail = 4096 - off;
    if (DecodeInstruction(&x, host + off, avail < 15 ? avail : 15, XED_MODE_LONG)) break;
    cls = ClassifyOp(x.op.rde);
    op = GetOpForRde(x.op.rde);
    if (cls == kOpPrecious || op == OpUd) break;
    out[n].rde = x.op.rde;
    out[n].disp = x.op.disp;
    out[n].uimm0 = x.op.uimm0;
    out[n].len = Oplength(x.op.rde);
    out[n].next = pc += Oplength(x.op.rde);
    out[n].op = (u32)(uintptr_t)op;
    ++n;
    if (cls == kOpBranching || !(pc & 4095)) break;
  }
  return n;
}

// ---- WebAssembly --------------------------------------------------------------------------------------------------

static bool Grow(struct Buf *b, size_t k) {
  u8 *p;
  size_t cap;
  if (b->n + k <= b->cap) return true;
  cap = (b->n + k) * 2 + 256;
  if (!(p = (u8 *)realloc(b->p, cap))) return false;
  b->p = p;
  b->cap = cap;
  return true;
}
static void Put(struct Buf *b, const void *d, size_t k) {
  if (Grow(b, k)) memcpy(b->p + b->n, d, k), b->n += k;
}
static void Byte(struct Buf *b, u8 x) { Put(b, &x, 1); }
static void Uleb(struct Buf *b, u64 x) {
  do {
    u8 c = x & 127;
    x >>= 7;
    Byte(b, c | (x ? 128 : 0));
  } while (x);
}
static void Sleb(struct Buf *b, i64 x) {
  for (;;) {
    u8 c = x & 127;
    x >>= 7;
    if ((x == 0 && !(c & 64)) || (x == -1 && (c & 64))) {
      Byte(b, c);
      return;
    }
    Byte(b, c | 128);
  }
}
static void Name(struct Buf *b, const char *s) {
  Uleb(b, strlen(s));
  Put(b, s, strlen(s));
}
static void Section(struct Buf *b, u8 id, struct Buf *body) {
  Byte(b, id);
  Uleb(b, body->n);
  Put(b, body->p, body->n);
  body->n = 0;
}

enum {
  kLocalGet = 0x20, kLocalTee = 0x22, kGlobalGet = 0x23, kI32Load8u = 0x2d, kI64Load = 0x29, kI64Store = 0x37,
  kI32Store8 = 0x3a, kI32Const = 0x41, kI64Const = 0x42, kI64Ne = 0x52, kI64Eqz = 0x50, kI32Eqz = 0x45,
  kIf = 0x04, kVoid = 0x40, kEnd = 0x0b, kReturn = 0x0f, kCall = 0x10, kReturnCallIndirect = 0x13,
};
// Types: 0 the handlers (machine, rde, disp, uimm0), 1 a path and CommitStash (machine), 2 the chain (machine) -> index.
enum { kTypeOp, kTypePath, kTypeChain };
// Imported functions: fn.0 CommitStash, fn.1 WasmJitChain, then the handlers.
enum { kFnStash, kFnChain, kFnOps };

static void Mem(struct Buf *b, u8 op, u8 align, u32 offset) {
  Byte(b, op);
  Byte(b, align);
  Uleb(b, offset);
}

// The machine's instruction length to 0 and return: how every path leaves.
static void Leave(struct Buf *c) {
  Byte(c, kLocalGet), Byte(c, 0);
  Byte(c, kI32Const), Byte(c, 0);
  Mem(c, kI32Store8, 0, offsetof(struct Machine, oplen));
  Byte(c, kReturn);
}

// Returns at once if a longjmp is unwinding the stack.
static void Unwinding(struct Buf *c) {
  Byte(c, kGlobalGet), Byte(c, 0);
  Byte(c, kIf), Byte(c, kVoid), Byte(c, kReturn), Byte(c, kEnd);
}

// ---- Instructions done in WebAssembly itself -------------------------------------------------------------------------
//
// The commonest instructions are written out in WebAssembly rather than calling their handlers: moves (with zero and
// sign extension), arithmetic and logic (with the flags computed by the same formulas as Blink's), lea, push and pop,
// cmov and setcc, the jumps, call and ret. One with a memory operand finds the page in Blink's TLB of the thread,
// where each entry carries its page's host address: when the page is not there, or the access would cross into the
// next page or is not allowed, the handler does the instruction instead, as the interpreter would (and faults, if it
// must). Flags an instruction sets are not computed when a later one in the path sets them all again before any
// reads them (so a signal handler for a fault in between would see them out of date; when it returns, the
// instruction that faulted runs again and the flags are right from there); shifts and inc and dec are done here only
// when their flags are not wanted.

enum {
  kNotInline, kInAlu, kInMov, kInLea, kInExt, kInJcc, kInJmp, kInJmpEv, kInCall, kInCallEv, kInRet, kInPush, kInPop,
  kInCmov, kInSetcc, kInShift, kInShd, kInIncDec, kInSse,
};
// SSE2's integer instructions done here, on the XMM registers in the machine, with WebAssembly's SIMD.
enum {
  kSseMov, kSseStore, kSseXor, kSseAnd, kSseOr, kSseAndn, kSseAddD, kSseAddQ, kSseSubD, kSseShift, kSseShufD,
  kSseShufB, kSseAlignR,
};
enum { kAluAdd = 0, kAluOr = 1, kAluAnd = 4, kAluSub = 5, kAluXor = 6, kAluCmp = 7, kAluTest = 8 };
enum { kOpNone, kOpReg, kOpHigh, kOpMem, kOpImm, kOpXmm };  // a register, ah..bh, memory, the immediate, an XMM

struct Opnd {
  u8 kind, reg;
};

struct Plan {
  u8 kind, alu, w, sw, cc;  // w: the operand's width in bytes; sw: an extension's source width
  bool sx, store, full, reads, flagless, stack;  // full: sets every flag; flagless: only when its flags are not wanted
  struct Opnd a, b;                               // a: the destination and first source; b: the second source
};

static struct Opnd Reg(u8 r) {
  struct Opnd o = {kOpReg, r};
  return o;
}
static struct Opnd ByteReg(u64 rde, u8 r) {
  struct Opnd o = {kOpReg, r};
  if (!Rex(rde) && r >= 4) o.kind = kOpHigh, o.reg = r - 4;
  return o;
}
static struct Opnd Ev(u64 rde, int w) {
  struct Opnd o = {kOpMem, 0};
  if (IsModrmRegister(rde)) o = w == 1 ? ByteReg(rde, RexbRm(rde)) : Reg(RexbRm(rde));
  return o;
}
static struct Opnd Gv(u64 rde, int w) {
  return w == 1 ? ByteReg(rde, RexrReg(rde)) : Reg(RexrReg(rde));
}
static struct Opnd Imm(void) {
  struct Opnd o = {kOpImm, 0};
  return o;
}
static bool IsMem(const struct Plan *p) {
  return p->a.kind == kOpMem || p->b.kind == kOpMem;
}

static struct Plan Analyse(const struct Ins *in) {
  struct Plan p = {0};
  u64 rde = in->rde;
  int op = Mopcode(rde), t, w = Rexw(rde) ? 8 : Osz(rde) ? 2 : 4;
  bool word;  // moves and arithmetic may be of 16 bits; the rest are done here only without the prefix
  if (IsVex(rde)) return p;
  word = (op >= 0x88 && op <= 0x8B) || ((op == 0xC6 || op == 0xC7) && !ModrmReg(rde)) || (op >= 0xB0 && op <= 0xBF) ||
         (op < 0x40 && (op & 7) < 6) || (op >= 0x80 && op <= 0x85 && op != 0x82) || op == 0xA8 || op == 0xA9 ||
         ((op == 0xF6 || op == 0xF7) && !ModrmReg(rde));
  if (op == 0x16F || op == 0x17F || op == 0x1EF || op == 0x1DB || op == 0x1EB || op == 0x1DF || op == 0x1FE ||
      op == 0x1D4 || op == 0x1FA || (op >= 0x170 && op <= 0x173) || op == 0x200 || op == 0x30F) {
    // with 66 (or, for movdqu, F3) and nothing else: else MMX's, or another instruction
    struct Opnd x = {kOpXmm, RexrReg(rde)}, y = {kOpXmm, RexbRm(rde)};
    bool movdqu = (op == 0x16F || op == 0x17F) && !Osz(rde) && Rep(rde) == 3;
    if (!movdqu && (!Osz(rde) || Rep(rde))) return p;
    if (!IsModrmRegister(rde)) y.kind = kOpMem;
    p.kind = kInSse, p.w = 16, p.a = x, p.b = y, p.store = true, p.sx = !movdqu;  // sx: aligned memory only
    switch (op) {
      case 0x16F: p.alu = kSseMov; break;
      case 0x17F: p.alu = kSseStore, p.a = y, p.b = x; break;
      case 0x1EF: p.alu = kSseXor; break;
      case 0x1DB: p.alu = kSseAnd; break;
      case 0x1EB: p.alu = kSseOr; break;
      case 0x1DF: p.alu = kSseAndn; break;
      case 0x1FE: p.alu = kSseAddD; break;
      case 0x1D4: p.alu = kSseAddQ; break;
      case 0x1FA: p.alu = kSseSubD; break;
      case 0x170: p.alu = kSseShufD; break;
      case 0x200: p.alu = kSseShufB; break;
      case 0x30F: p.alu = kSseAlignR; break;
      default:  // 0x171-0x173: shifts by an immediate, of the register in r/m
        t = ModrmReg(rde);
        if (!IsModrmRegister(rde) || (op == 0x173 ? !(t == 2 || t == 3 || t == 6 || t == 7)
                                                                   : !(t == 2 || t == 4 || t == 6)))
          p.kind = kNotInline;
        p.alu = kSseShift, p.a = y;
        break;
    }
    return p;
  }
  if (Osz(rde) && !word) return p;
  if (!IsModrmRegister(rde) && (Eamode(rde) != XED_MODE_LONG || Sego(rde) || Lock(rde))) {
    // a memory operand that is not a plain one: only what has no ModR/M byte
    if (op != 0xE8 && op != 0xC3 && op != 0xE9 && op != 0xEB && !(op >= 0x50 && op <= 0x5f) &&
        !(op >= 0x70 && op <= 0x7f) && !(op >= 0x180 && op <= 0x18f) && !(op >= 0xB0 && op <= 0xBF) &&
        !(op >= 0x04 && op < 0x40 && (op & 6) == 4) && op != 0xA8 && op != 0xA9)
      return p;
  }
  p.w = w;
  if ((op >= 0x70 && op <= 0x7f) || (op >= 0x180 && op <= 0x18f)) {
    if ((op & 15) != 0xA && (op & 15) != 0xB) p.kind = kInJcc, p.cc = op & 15, p.reads = true;
  } else if (op == 0xE9 || op == 0xEB) {
    p.kind = kInJmp;
  } else if (op == 0xE8) {
    p.kind = kInCall, p.stack = true;
  } else if (op == 0xC3) {
    p.kind = kInRet, p.stack = true;
  } else if (op >= 0x50 && op <= 0x57) {
    p.kind = kInPush, p.stack = true, p.a = Reg(RexbSrm(rde));
  } else if (op >= 0x58 && op <= 0x5f) {
    if (RexbSrm(rde) != 4) p.kind = kInPop, p.stack = true, p.a = Reg(RexbSrm(rde));
  } else if (op == 0x8D) {
    if (!IsModrmRegister(rde) && Eamode(rde) == XED_MODE_LONG) p.kind = kInLea, p.a = Reg(RexrReg(rde));
  } else if (op >= 0xB0 && op <= 0xBF) {
    p.w = op < 0xB8 ? 1 : w;
    p.kind = kInMov, p.store = true, p.a = p.w == 1 ? ByteReg(rde, RexbSrm(rde)) : Reg(RexbSrm(rde)), p.b = Imm();
  } else if (op == 0x88 || op == 0x89 || op == 0x8A || op == 0x8B) {
    p.w = op & 1 ? w : 1;
    p.kind = kInMov, p.store = true;
    p.a = op & 2 ? Gv(rde, p.w) : Ev(rde, p.w);
    p.b = op & 2 ? Ev(rde, p.w) : Gv(rde, p.w);
  } else if ((op == 0xC6 || op == 0xC7) && !ModrmReg(rde)) {
    p.w = op & 1 ? w : 1;
    p.kind = kInMov, p.store = true, p.a = Ev(rde, p.w), p.b = Imm();
  } else if (op == 0x1B6 || op == 0x1B7 || op == 0x1BE || op == 0x1BF || (op == 0x63 && Rexw(rde))) {
    p.kind = kInExt, p.store = true, p.sw = op == 0x63 ? 4 : op & 1 ? 2 : 1, p.sx = op != 0x1B6 && op != 0x1B7;
    p.a = Reg(RexrReg(rde)), p.b = Ev(rde, p.sw);
  } else if (op < 0x40 && (op & 7) < 6) {
    t = op >> 3;
    if (t == 2 || t == 3) return p;
    p.w = op & 1 ? w : 1;
    p.kind = kInAlu, p.alu = t, p.store = t != kAluCmp, p.full = true;
    switch (op & 7) {
      case 0: case 1: p.a = Ev(rde, p.w), p.b = Gv(rde, p.w); break;
      case 2: case 3: p.a = Gv(rde, p.w), p.b = Ev(rde, p.w); break;
      default: p.a = Reg(0), p.b = Imm(); break;
    }
  } else if (op == 0x80 || op == 0x81 || op == 0x83) {
    t = ModrmReg(rde);
    if (t == 2 || t == 3) return p;
    p.w = op == 0x80 ? 1 : w;
    p.kind = kInAlu, p.alu = t, p.store = t != kAluCmp, p.full = true, p.a = Ev(rde, p.w), p.b = Imm();
  } else if (op == 0x84 || op == 0x85 || op == 0xA8 || op == 0xA9 || ((op == 0xF6 || op == 0xF7) && !ModrmReg(rde))) {
    p.w = op & 1 ? w : 1;
    p.kind = kInAlu, p.alu = kAluTest, p.full = true;
    p.a = op >= 0xA8 && op <= 0xA9 ? Reg(0) : Ev(rde, p.w);
    p.b = op == 0x84 || op == 0x85 ? Gv(rde, p.w) : Imm();
  } else if (op >= 0x140 && op <= 0x14f) {
    if ((op & 15) != 0xA && (op & 15) != 0xB)
      p.kind = kInCmov, p.cc = op & 15, p.reads = true, p.store = true, p.a = Gv(rde, w), p.b = Ev(rde, w);
  } else if (op >= 0x190 && op <= 0x19f) {
    if ((op & 15) != 0xA && (op & 15) != 0xB)
      p.kind = kInSetcc, p.cc = op & 15, p.reads = true, p.store = true, p.w = 1, p.a = Ev(rde, 1);
  } else if ((op == 0xC1 || op == 0xD1 || op == 0xD3) && IsModrmRegister(rde)) {
    t = ModrmReg(rde);
    if (t == 4 || t == 5 || t == 7) p.kind = kInShift, p.alu = t, p.flagless = true, p.store = true, p.a = Ev(rde, w);
  } else if ((op == 0x1A4 || op == 0x1AC) && IsModrmRegister(rde) && (in->uimm0 & (w * 8 - 1))) {
    p.kind = kInShd, p.alu = op == 0x1AC, p.flagless = true, p.store = true, p.a = Ev(rde, w), p.b = Gv(rde, w);
  } else if (op == 0xFF) {
    t = ModrmReg(rde);
    if ((t == 0 || t == 1) && IsModrmRegister(rde)) {
      p.kind = kInIncDec, p.alu = t, p.flagless = true, p.store = true, p.a = Ev(rde, w);
    } else if (t == 2 && IsModrmRegister(rde)) {
      p.kind = kInCallEv, p.stack = true, p.w = 8, p.b = Ev(rde, 8);
    } else if (t == 4) {
      p.kind = kInJmpEv, p.w = 8, p.b = Ev(rde, 8);
    }
  }
  return p;
}

enum {
  kLocalSet = 0x21, kI64Load32u = 0x35, kI32Load = 0x28, kI32Store = 0x36, kI32And = 0x71, kI32Or = 0x72,
  kI32Xor = 0x73, kI32Shl = 0x74, kI32ShrU = 0x76, kI32Add = 0x6a, kI32Sub = 0x6b, kI32Mul = 0x6c, kI32LeU = 0x4d,
  kI32Ne = 0x47, kI32Eq = 0x46, kI64Add = 0x7c, kI64Sub = 0x7d, kI64And = 0x83, kI64Or = 0x84, kI64Xor = 0x85,
  kI64Shl = 0x86, kI64ShrS = 0x87, kI64ShrU = 0x88, kI64LtU = 0x54, kI64Eq = 0x51, kI32WrapI64 = 0xa7,
  kI64ExtendI32U = 0xad, kI64Extend8S = 0xc2, kI64Extend16S = 0xc3, kI64Extend32S = 0xc4, kSelect = 0x1b,
  kElse = 0x05, kBrIf = 0x0d,
};
// Locals: the machine, the chain's index, i64 x y z, i32 scratch, i64 an address, i32 a TLB entry and a host
// address, i64 the sixteen registers, i32 the flags.
enum { kLocM, kLocIdx, kLocX, kLocY, kLocZ, kLocS, kLocV, kLocT, kLocH, kLocReg, kLocFlags = kLocReg + 16, kLocVec };
#define REG(r) (offsetof(struct Machine, weg) + 8 * (r))

// Within a path the registers and flags are kept in locals: each is read from the machine when first wanted and
// written back, if changed, before a handler is called and when the path ends.
static _Thread_local struct {
  u32 loaded, dirty;  // bit 16 is the flags
} k;
#define kFlagsBit (1u << 16)

static void Get(struct Buf *c, int l) { Byte(c, kLocalGet), Uleb(c, l); }
static void Set(struct Buf *c, int l) { Byte(c, kLocalSet), Uleb(c, l); }
static void C64(struct Buf *c, i64 v) { Byte(c, kI64Const), Sleb(c, v); }
static void C32(struct Buf *c, i32 v) { Byte(c, kI32Const), Sleb(c, v); }
static void Mask(struct Buf *c, int w) {
  if (w < 8) C64(c, w == 4 ? 0xffffffff : w == 2 ? 0xffff : 0xff), Byte(c, kI64And);
}
// Loads w bytes at [base + offset], zero- or sign-extended to i64, where base is on the stack.
static void LoadW(struct Buf *c, int w, bool sx, u32 offset) {
  static const u8 zx[9] = {0, 0x31, 0x33, 0, 0x35, 0, 0, 0, 0x29}, sxo[9] = {0, 0x30, 0x32, 0, 0x34, 0, 0, 0, 0x29};
  static const u8 align[9] = {0, 0, 1, 0, 2, 0, 0, 0, 3};
  Mem(c, sx ? sxo[w] : zx[w], align[w], offset);
}
// Stores the i64 on the stack, w bytes of it, at [base + offset].
static void StoreW(struct Buf *c, int w, u32 offset) {
  static const u8 st[9] = {0, 0x3c, 0x3d, 0, 0x3e, 0, 0, 0, 0x37}, align[9] = {0, 0, 1, 0, 2, 0, 0, 0, 3};
  Mem(c, st[w], align[w], offset);
}

// Makes sure register r (16: the flags) is in its local.
static void Touch(struct Buf *c, int r) {
  if (k.loaded & 1u << r) return;
  k.loaded |= 1u << r;
  Get(c, kLocM);
  if (r == 16) Mem(c, kI32Load, 2, offsetof(struct Machine, flags)), Set(c, kLocFlags);
  else LoadW(c, 8, false, REG(r)), Set(c, kLocReg + r);
}
static void RegGet(struct Buf *c, int r) {
  Touch(c, r);
  Get(c, kLocReg + r);
}
static void FlagsGet(struct Buf *c) {
  Touch(c, 16);
  Get(c, kLocFlags);
}
// Writes back the registers in the set that were changed.
static void Flush(struct Buf *c, u32 set) {
  int r;
  for (r = 0; r < 17; ++r) {
    if (!(set & k.dirty & 1u << r)) continue;
    Get(c, kLocM);
    if (r == 16) Get(c, kLocFlags), Mem(c, kI32Store, 2, offsetof(struct Machine, flags));
    else Get(c, kLocReg + r), StoreW(c, 8, REG(r));
  }
}
// Reads again the registers in the set that are kept, after a handler that may have changed them.
static void Reload(struct Buf *c, u32 set) {
  u32 keep = k.loaded & set;
  k.loaded &= ~set;
  for (int r = 0; r < 17; ++r)
    if (keep & 1u << r) Touch(c, r);
}

// Pushes an operand's value, w bytes zero- (or sign-) extended to i64; memory is at the host address in H.
static void Read(struct Buf *c, const struct Ins *in, struct Opnd o, int w, bool sx) {
  switch (o.kind) {
    case kOpReg:
      RegGet(c, o.reg);
      if (sx && w < 8) Byte(c, w == 4 ? kI64Extend32S : w == 2 ? kI64Extend16S : kI64Extend8S);
      else Mask(c, w);
      break;
    case kOpHigh:
      RegGet(c, o.reg), C64(c, 8), Byte(c, kI64ShrU);
      if (sx) Byte(c, kI64Extend8S);
      else Mask(c, 1);
      break;
    case kOpMem: Get(c, kLocH), LoadW(c, w, sx, 0); break;
    case kOpImm:
      C64(c, w == 8 || sx ? (i64)in->uimm0 : (i64)(in->uimm0 & (w == 4 ? 0xffffffffu : w == 2 ? 0xffff : 0xff)));
      break;
  }
}
// Writes local l, w bytes (all 8 for a 32-bit register: the value is zero-extended already, as x86-64 clears the top).
static void Write(struct Buf *c, struct Opnd o, int w, int l) {
  int r = o.reg;
  switch (o.kind) {
    case kOpReg:
      if (w >= 4) {
        Get(c, l), Set(c, kLocReg + r);
        k.loaded |= 1u << r;
      } else {
        RegGet(c, r), C64(c, w == 2 ? ~0xffffll : ~0xffll), Byte(c, kI64And);
        Get(c, l), Mask(c, w), Byte(c, kI64Or), Set(c, kLocReg + r);
      }
      k.dirty |= 1u << r;
      break;
    case kOpHigh:
      RegGet(c, r), C64(c, ~0xff00ll), Byte(c, kI64And);
      Get(c, l), Mask(c, 1), C64(c, 8), Byte(c, kI64Shl), Byte(c, kI64Or), Set(c, kLocReg + r);
      k.dirty |= 1u << r;
      break;
    case kOpMem: Get(c, kLocH), Get(c, l), StoreW(c, w, 0); break;
  }
}
static void SetReg(struct Buf *c, int r, int l) {
  Get(c, l), Set(c, kLocReg + r);
  k.loaded |= 1u << r, k.dirty |= 1u << r;
}

// The address of the memory operand, into V.
static void Address(struct Buf *c, const struct Ins *in) {
  u64 rde = in->rde;
  C64(c, in->disp);
  if (!SibExists(rde)) {
    if (IsRipRelative(rde)) C64(c, (i64)in->next), Byte(c, kI64Add);
    else RegGet(c, RexbRm(rde)), Byte(c, kI64Add);
  } else {
    if (SibHasBase(rde)) RegGet(c, RexbBase(rde)), Byte(c, kI64Add);
    if (SibHasIndex(rde)) {
      RegGet(c, Rexx(rde) << 3 | SibIndex(rde));
      if (SibScale(rde)) C64(c, SibScale(rde)), Byte(c, kI64Shl);
      Byte(c, kI64Add);
    }
  }
  Set(c, kLocV);
}

// Looks the address in V up in the thread's page table (below): leaves 1 on the stack, with the host address in H,
// when w bytes may be accessed there directly, else 0. One comparison covers it all: the entry's tag is its page,
// for an access allowed there, and the page of the access's last byte must be it.
static void Probe(struct Buf *c, int w, bool write, bool aligned) {
  // S = V; T = &t.pages[S >> 12 & (kPages - 1)]
  Get(c, kLocV), Byte(c, kI32WrapI64), Byte(c, kLocalTee), Uleb(c, kLocS);
  C32(c, 12), Byte(c, kI32ShrU), C32(c, kPages - 1), Byte(c, kI32And), C32(c, 5), Byte(c, kI32Shl);
  C32(c, (i32)(uintptr_t)t.pages), Byte(c, kI32Add), Set(c, kLocT);
  // H = S + T->delta
  Get(c, kLocS), Get(c, kLocT), Mem(c, kI32Load, 2, offsetof(struct Page, delta)), Byte(c, kI32Add), Set(c, kLocH);
  // (write ? T->wtag : T->rtag) == (V + w - 1 & -4096)
  Get(c, kLocT), Mem(c, kI64Load, 3, write ? offsetof(struct Page, wtag) : offsetof(struct Page, rtag));
  Get(c, kLocV);
  if (w > 1) C64(c, w - 1), Byte(c, kI64Add);
  C64(c, -4096), Byte(c, kI64And), Byte(c, kI64Eq);
  if (aligned) Get(c, kLocS), C32(c, w - 1), Byte(c, kI32And), Byte(c, kI32Eqz), Byte(c, kI32And);
}

// Blink's flags for an ALU operation of width w: x op y = z, in the locals.
static void Flags(struct Buf *c, const struct Plan *p) {
  int top = p->w * 8 - 1;
  bool add = p->alu == kAluAdd, sub = p->alu == kAluSub || p->alu == kAluCmp;
  // flags & ~(CF | ZF | SF | OF | AF | low byte)
  FlagsGet(c);
  C32(c, ~(1 | 1 << 4 | 1 << 6 | 1 << 7 | 1 << 11 | 0xff000000u)), Byte(c, kI32And);
  if (add || sub) {
    // cf: add z < y, sub x < z
    Get(c, add ? kLocZ : kLocX), Get(c, add ? kLocY : kLocZ), Byte(c, kI64LtU), Byte(c, kI32Or);
    // af: add (z & 15) < (y & 15), sub (x & 15) < (z & 15)
    Get(c, add ? kLocZ : kLocX), C64(c, 15), Byte(c, kI64And);
    Get(c, add ? kLocY : kLocZ), C64(c, 15), Byte(c, kI64And);
    Byte(c, kI64LtU), C32(c, 4), Byte(c, kI32Shl), Byte(c, kI32Or);
    // of: add ((z ^ x) & (z ^ y)) >> top, sub ((x ^ y) & (z ^ x)) >> top
    if (add) {
      Get(c, kLocZ), Get(c, kLocX), Byte(c, kI64Xor), Get(c, kLocZ), Get(c, kLocY), Byte(c, kI64Xor);
    } else {
      Get(c, kLocX), Get(c, kLocY), Byte(c, kI64Xor), Get(c, kLocZ), Get(c, kLocX), Byte(c, kI64Xor);
    }
    Byte(c, kI64And), C64(c, top), Byte(c, kI64ShrU), Byte(c, kI32WrapI64), C32(c, 1), Byte(c, kI32And);
    C32(c, 11), Byte(c, kI32Shl), Byte(c, kI32Or);
  }
  // zf, sf, the low byte for parity
  Get(c, kLocZ), Byte(c, kI64Eqz), C32(c, 6), Byte(c, kI32Shl), Byte(c, kI32Or);
  Get(c, kLocZ), C64(c, top), Byte(c, kI64ShrU), Byte(c, kI32WrapI64), C32(c, 1), Byte(c, kI32And);
  C32(c, 7), Byte(c, kI32Shl), Byte(c, kI32Or);
  Get(c, kLocZ), Byte(c, kI32WrapI64), C32(c, 24), Byte(c, kI32Shl), Byte(c, kI32Or);
  Set(c, kLocFlags);
  k.dirty |= kFlagsBit;
}

// Leaves a condition code's truth on the stack, as i32 0 or 1.
static void Condition(struct Buf *c, int cc) {
  FlagsGet(c), Set(c, kLocS);
  switch (cc >> 1) {
    case 0: Get(c, kLocS), C32(c, 11), Byte(c, kI32ShrU); break;  // o
    case 1: Get(c, kLocS); break;                                   // b
    case 2: Get(c, kLocS), C32(c, 6), Byte(c, kI32ShrU); break;   // z
    case 3: Get(c, kLocS), C32(c, 6), Byte(c, kI32ShrU), Get(c, kLocS), Byte(c, kI32Or); break;  // be
    case 4: Get(c, kLocS), C32(c, 7), Byte(c, kI32ShrU); break;   // s
    case 6:                                                          // l
    case 7:                                                          // le
      Get(c, kLocS), C32(c, 7), Byte(c, kI32ShrU), Get(c, kLocS), C32(c, 11), Byte(c, kI32ShrU), Byte(c, kI32Xor);
      if (cc >> 1 == 7) Get(c, kLocS), C32(c, 6), Byte(c, kI32ShrU), Byte(c, kI32Or);
      break;
  }
  C32(c, 1), Byte(c, kI32And);
  if (cc & 1) C32(c, 1), Byte(c, kI32Xor);
}

static void EmitSetIp(struct Buf *c, int l) {
  Get(c, kLocM), Get(c, l), Mem(c, kI64Store, 3, offsetof(struct Machine, ip));
}

// The registers an instruction done here reads or writes (bit 16: the flags), all loaded before a memory access is
// tried, so that both ways round it the locals hold the same.
static u32 Uses(const struct Ins *in, const struct Plan *p) {
  u32 u = 0;
  if (p->a.kind == kOpReg || p->a.kind == kOpHigh) u |= 1u << p->a.reg;
  if (p->b.kind == kOpReg || p->b.kind == kOpHigh) u |= 1u << p->b.reg;
  if (p->stack) u |= 1u << 4;
  if (p->kind == kInShift && Mopcode(in->rde) == 0xD3) u |= 1u << 1;
  if (p->reads || p->full) u |= kFlagsBit;
  return u;
}

static void Simd(struct Buf *c, u32 op) { Byte(c, 0xfd), Uleb(c, op); }
#define XMM(r) (offsetof(struct Machine, xmm) + 16 * (r))
static void VecGet(struct Buf *c, struct Opnd o) {
  if (o.kind == kOpMem) Get(c, kLocH), Simd(c, 0x00), Byte(c, 0), Uleb(c, 0);
  else Get(c, kLocM), Simd(c, 0x00), Byte(c, 4), Uleb(c, XMM(o.reg));
}
static void VecConst(struct Buf *c, const u8 b[16]) {
  Simd(c, 0x0c), Put(c, b, 16);
}
static void Shuffle(struct Buf *c, const u8 lanes[16]) {
  Simd(c, 0x0d), Put(c, lanes, 16);
}

static void Sse(struct Buf *c, const struct Ins *in, const struct Plan *p) {
  static const u8 zero[16];
  u8 lanes[16], k8 = in->uimm0;
  int i, op = Mopcode(in->rde), t = ModrmReg(in->rde);
  switch (p->alu) {
    case kSseMov:
    case kSseStore: VecGet(c, p->b); break;
    case kSseXor: VecGet(c, p->a), VecGet(c, p->b), Simd(c, 0x51); break;
    case kSseAnd: VecGet(c, p->a), VecGet(c, p->b), Simd(c, 0x4e); break;
    case kSseOr: VecGet(c, p->a), VecGet(c, p->b), Simd(c, 0x50); break;
    case kSseAndn: VecGet(c, p->b), VecGet(c, p->a), Simd(c, 0x4f); break;  // ~a & b
    case kSseAddD: VecGet(c, p->a), VecGet(c, p->b), Simd(c, 0xae); break;
    case kSseAddQ: VecGet(c, p->a), VecGet(c, p->b), Simd(c, 0xce); break;
    case kSseSubD: VecGet(c, p->a), VecGet(c, p->b), Simd(c, 0xb1); break;
    case kSseShufD:
      for (i = 0; i < 16; ++i) lanes[i] = (k8 >> (i / 4 * 2) & 3) * 4 + i % 4;
      VecGet(c, p->b), VecGet(c, p->b), Shuffle(c, lanes);
      break;
    case kSseShufB:  // an index with its top bit set gives 0, as swizzle gives for one past 15
      VecGet(c, p->a), VecGet(c, p->b);
      memset(lanes, 0x8f, 16), VecConst(c, lanes), Simd(c, 0x4e), Simd(c, 0x0e);
      break;
    case kSseAlignR:  // bytes k8.. of b:a (b the low half), zeros past the end
      if (k8 >= 32) {
        VecConst(c, zero);
      } else if (k8 >= 16) {
        for (i = 0; i < 16; ++i) lanes[i] = k8 - 16 + i;
        VecGet(c, p->a), VecConst(c, zero), Shuffle(c, lanes);
      } else {
        for (i = 0; i < 16; ++i) lanes[i] = k8 + i;
        VecGet(c, p->b), VecGet(c, p->a), Shuffle(c, lanes);
      }
      break;
    case kSseShift: {
      int lane = op == 0x171 ? 16 : op == 0x172 ? 32 : 64;
      bool bytes = op == 0x173 && (t == 3 || t == 7), right = t == 2 || t == 3 || t == 4, sar = t == 4;
      if (bytes) {  // psrldq, pslldq: by whole bytes
        for (i = 0; i < 16; ++i) {
          int from = right ? i + k8 : i - k8;
          lanes[i] = from >= 0 && from < 16 && k8 < 16 ? from : 16;
        }
        VecGet(c, p->a), VecConst(c, zero), Shuffle(c, lanes);
      } else if (k8 >= lane && !sar) {
        VecConst(c, zero);
      } else {
        static const u32 shifts[3][3] = {{0x8b, 0x8c, 0x8d}, {0xab, 0xac, 0xad}, {0xcb, 0xcc, 0xcd}};
        VecGet(c, p->a), C32(c, k8 >= lane ? lane - 1 : k8);
        Simd(c, shifts[lane == 16 ? 0 : lane == 32 ? 1 : 2][!right ? 0 : sar ? 1 : 2]);
      }
      break;
    }
  }
  Set(c, kLocVec);
  if (p->a.kind == kOpMem) Get(c, kLocH), Get(c, kLocVec), Simd(c, 0x0b), Byte(c, 0), Uleb(c, 0);
  else Get(c, kLocM), Get(c, kLocVec), Simd(c, 0x0b), Byte(c, 4), Uleb(c, XMM(p->a.reg));
}

// The instruction, its memory (if any) at H.
static void Inline(struct Buf *c, const struct Ins *in, const struct Plan *p, bool flags) {
  int w = p->w;
  switch (p->kind) {
    case kInMov:
      Read(c, in, p->b, w, true), Mask(c, w), Set(c, kLocZ), Write(c, p->a, w, kLocZ);
      break;
    case kInExt:
      Read(c, in, p->b, p->sw, p->sx), Mask(c, w), Set(c, kLocZ), Write(c, p->a, w, kLocZ);
      break;
    case kInLea:
      Get(c, kLocV), Mask(c, w), Set(c, kLocZ), Write(c, p->a, w, kLocZ);
      break;
    case kInAlu:
      Read(c, in, p->a, w, false), Set(c, kLocX);
      Read(c, in, p->b, w, true), Mask(c, w), Set(c, kLocY);
      Get(c, kLocX), Get(c, kLocY);
      switch (p->alu) {
        case kAluAdd: Byte(c, kI64Add); break;
        case kAluSub: case kAluCmp: Byte(c, kI64Sub); break;
        case kAluAnd: case kAluTest: Byte(c, kI64And); break;
        case kAluOr: Byte(c, kI64Or); break;
        case kAluXor: Byte(c, kI64Xor); break;
      }
      Mask(c, w), Set(c, kLocZ);
      if (p->store) Write(c, p->a, w, kLocZ);
      if (flags) Flags(c, p);
      break;
    case kInCmov:
      Read(c, in, p->b, w, false), Read(c, in, p->a, w, false), Condition(c, p->cc), Byte(c, kSelect);
      Set(c, kLocZ), Write(c, p->a, w, kLocZ);
      break;
    case kInSetcc:
      Condition(c, p->cc), Byte(c, kI64ExtendI32U), Set(c, kLocZ), Write(c, p->a, 1, kLocZ);
      break;
    case kInShift:
      Read(c, in, p->a, w, p->alu == 7);
      if (Mopcode(in->rde) == 0xC1) C64(c, in->uimm0 & (w * 8 - 1));
      else if (Mopcode(in->rde) == 0xD1) C64(c, 1);
      else RegGet(c, 1), C64(c, w * 8 - 1), Byte(c, kI64And);
      Byte(c, p->alu == 4 ? kI64Shl : p->alu == 5 ? kI64ShrU : kI64ShrS);
      Mask(c, w), Set(c, kLocZ), Write(c, p->a, w, kLocZ);
      break;
    case kInShd: {
      int n = in->uimm0 & (w * 8 - 1);  // not 0: Analyse sees to that
      Read(c, in, p->a, w, false), C64(c, n), Byte(c, p->alu ? kI64ShrU : kI64Shl);
      Read(c, in, p->b, w, false), C64(c, w * 8 - n), Byte(c, p->alu ? kI64Shl : kI64ShrU);
      Byte(c, kI64Or), Mask(c, w), Set(c, kLocZ), Write(c, p->a, w, kLocZ);
      break;
    }
    case kInIncDec:
      Read(c, in, p->a, w, false), C64(c, 1), Byte(c, p->alu ? kI64Sub : kI64Add);
      Mask(c, w), Set(c, kLocZ), Write(c, p->a, w, kLocZ);
      break;
    case kInJcc:
      // m->ip = cc ? target : next
      Get(c, kLocM);
      C64(c, (i64)(in->next + in->disp)), C64(c, (i64)in->next);
      Condition(c, p->cc);
      Byte(c, kSelect);
      Mem(c, kI64Store, 3, offsetof(struct Machine, ip));
      break;
    case kInJmp:
      C64(c, (i64)(in->next + in->disp)), Set(c, kLocZ), EmitSetIp(c, kLocZ);
      break;
    case kInJmpEv:
      Read(c, in, p->b, 8, false), Set(c, kLocZ), EmitSetIp(c, kLocZ);
      break;
    case kInPush:  // at H, which is rsp - 8, in V
      Read(c, in, p->a, 8, false), Set(c, kLocZ), Get(c, kLocH), Get(c, kLocZ), StoreW(c, 8, 0), SetReg(c, 4, kLocV);
      break;
    case kInPop:  // from H, which is rsp, in V
      Get(c, kLocH), LoadW(c, 8, false, 0), Set(c, kLocZ);
      Get(c, kLocV), C64(c, 8), Byte(c, kI64Add), Set(c, kLocV), SetReg(c, 4, kLocV);
      Write(c, p->a, 8, kLocZ);
      break;
    case kInCall:
    case kInCallEv:
      if (p->kind == kInCall) C64(c, (i64)(in->next + in->disp));
      else Read(c, in, p->b, 8, false);
      Set(c, kLocZ);
      Get(c, kLocH), C64(c, (i64)in->next), StoreW(c, 8, 0), SetReg(c, 4, kLocV), EmitSetIp(c, kLocZ);
      break;
    case kInSse:
      Sse(c, in, p);
      break;
    case kInRet:
      Get(c, kLocH), LoadW(c, 8, false, 0), Set(c, kLocZ);
      Get(c, kLocV), C64(c, 8), Byte(c, kI64Add), Set(c, kLocV), SetReg(c, 4, kLocV), EmitSetIp(c, kLocZ);
      break;
  }
}

static bool IsBranch(const struct Plan *p) {
  return p->kind == kInJcc || p->kind == kInJmp || p->kind == kInJmpEv || p->kind == kInCall ||
         p->kind == kInCallEv || p->kind == kInRet;
}

// Calls the instruction's handler, as the interpreter would, with the registers written back first. Afterwards the
// registers kept are read again when reload, else forgotten.
static void CallHandler(struct Buf *c, const struct Ins *in, int h, bool last, bool reload) {
  Flush(c, ~0u);
  // m->ip = next; m->oplen = len
  Get(c, kLocM), C64(c, (i64)in->next), Mem(c, kI64Store, 3, offsetof(struct Machine, ip));
  Get(c, kLocM), C32(c, in->len), Mem(c, kI32Store8, 0, offsetof(struct Machine, oplen));
  // op(m, rde, disp, uimm0)
  Get(c, kLocM), C64(c, (i64)in->rde), C64(c, in->disp), C64(c, (i64)in->uimm0);
  Byte(c, kCall), Uleb(c, kFnOps + h);
  Unwinding(c);
  // if (m->stashaddr) CommitStash(m)
  Get(c, kLocM), Mem(c, kI64Load, 3, offsetof(struct Machine, stashaddr));
  Byte(c, kI64Eqz), Byte(c, kI32Eqz);
  Byte(c, kIf), Byte(c, kVoid);
  Get(c, kLocM), Byte(c, kCall), Byte(c, kFnStash);
  Unwinding(c);
  Byte(c, kEnd);
  // the instruction went elsewhere (a branch, a repeat, a fault handled): leave, unless it was the last
  if (!last) {
    Get(c, kLocM), Mem(c, kI64Load, 3, offsetof(struct Machine, ip));
    C64(c, (i64)in->next), Byte(c, kI64Ne);
    Byte(c, kIf), Byte(c, kVoid);
    Leave(c);
    Byte(c, kEnd);
  }
  if (reload) {
    Reload(c, ~0u);
  } else {
    k.loaded = 0;
    k.dirty = 0;
  }
}

static void Profile(void) {
  static u64 by[0x400][2];
  int i, j, k, n = g_profn < kProfMax ? g_profn : kProfMax, best;
  u64 all = 0, in = 0;
  memset(by, 0, sizeof(by));
  for (i = 0; i < n; ++i) {
    for (j = 0; j < g_proflen[i]; ++j) {
      all += g_prof[i];
      if (Analyse(&g_profins[i][j]).kind) in += g_prof[i];
      else by[Mopcode(g_profins[i][j].rde)][IsModrmRegister(g_profins[i][j].rde)] += g_prof[i];
    }
  }
  fprintf(g_stats, "wasmjit: %llu instructions run translated, %llu inline; by handler:\n", (unsigned long long)all,
          (unsigned long long)in);
  for (k = 0; k < 25; ++k) {
    for (best = 0, i = 1; i < 0x800; ++i)
      if (by[i >> 1][i & 1] > by[best >> 1][best & 1]) best = i;
    if (!by[best >> 1][best & 1]) break;
    fprintf(g_stats, "  %#5x%s %5.2f%%\n", best >> 1, best & 1 ? " reg" : "", 100. * by[best >> 1][best & 1] / all);
    for (i = 0; i < n; ++i)
      for (j = 0; j < g_proflen[i]; ++j) {
        u64 r = g_profins[i][j].rde;
        if (!Analyse(&g_profins[i][j]).kind && Mopcode(r) == best >> 1 && IsModrmRegister(r) == (best & 1)) {
          fprintf(g_stats, "     e.g. osz %d sego %d eamode %d rexw %d log2 %d modrm reg %d\n", (int)Osz(r), (int)Sego(r),
                  (int)Eamode(r), (int)Rexw(r), (int)RegLog2(r), (int)ModrmReg(r));
          i = n;
          break;
        }
      }
    by[best >> 1][best & 1] = 0;
  }
  for (i = 0; i < 0x400; ++i)
    if (g_slow[i] > all / 1000) fprintf(g_stats, "  %#5x: memory by its handler %5.2f%%\n", i, 100. * g_slow[i] / all);
  fflush(g_stats);
}

static void EmitPath(struct Buf *c, const struct Ins *in, int n, const u32 *ops, int nops) {
  int i, h, id;
  struct Plan plan[kMaxPath];
  bool need[kMaxPath], live = true, handlers = false;
  for (i = n; i--;) {
    plan[i] = Analyse(in + i);
    need[i] = live;
    if (plan[i].kind ? plan[i].reads : GetFlagDeps(in[i].rde) != 0) live = true;
    else if (plan[i].full) live = false;
    if (plan[i].flagless && need[i]) plan[i].kind = kNotInline;
  }
  k.loaded = k.dirty = 0;
  // locals: i32 the chain's index; i64 x y z; i32 scratch; i64 an address; i32 a TLB entry, a host address;
  // i64 the registers; i32 the flags
  Byte(c, 8);
  Byte(c, 1), Byte(c, 0x7f), Byte(c, 3), Byte(c, 0x7e), Byte(c, 1), Byte(c, 0x7f), Byte(c, 1), Byte(c, 0x7e);
  Byte(c, 2), Byte(c, 0x7f), Byte(c, 16), Byte(c, 0x7e), Byte(c, 1), Byte(c, 0x7f), Byte(c, 1), Byte(c, 0x7b);
  // attention wanted: back to the interpreter
  // attention wanted, or the pages to be looked up again: back to the interpreter
  Get(c, kLocM), Mem(c, kI32Load8u, 0, offsetof(struct Machine, attention));
  Get(c, kLocM), Mem(c, kI32Load8u, 0, offsetof(struct Machine, invalidated)), Byte(c, kI32Or);
  Byte(c, kIf), Byte(c, kVoid), Byte(c, kReturn), Byte(c, kEnd);
  if (g_prof && (id = g_profn++) < kProfMax) {
    memcpy(g_profins[id], in, n * sizeof(*in));
    g_proflen[id] = n;
    C32(c, (i32)(uintptr_t)(g_prof + id));
    C32(c, (i32)(uintptr_t)(g_prof + id)), Mem(c, kI32Load, 2, 0);
    C32(c, 1), Byte(c, kI32Add), Mem(c, kI32Store, 2, 0);
  }
  for (i = 0; i < n; ++i) {
    struct Plan *p = plan + i;
    bool last = i + 1 == n;
    for (h = 0; h < nops && ops[h] != in[i].op; ++h) {
    }
    if (!p->kind || p->stack || IsMem(p)) handlers = true;
    if (!p->kind) {
      CallHandler(c, in + i, h, last, false);
      continue;
    }
    if (p->stack || IsMem(p)) {
      // memory: directly when the TLB has the page, else by the handler
      bool write = p->stack ? p->kind == kInPush || p->kind == kInCall || p->kind == kInCallEv
                            : p->store && p->a.kind == kOpMem;
      u32 uses = Uses(in + i, p), pre, after;
      if (p->stack) {
        RegGet(c, 4);
        if (write) C64(c, 8), Byte(c, kI64Sub);
        Set(c, kLocV);
      } else {
        Address(c, in + i);
      }
      for (int r = 0; r < 17; ++r)
        if (uses & 1u << r) Touch(c, r);
      pre = k.dirty;
      Probe(c, p->stack ? 8 : p->kind == kInSetcc ? 1 : p->kind == kInExt ? p->sw : p->w, write,
            p->kind == kInSse && p->sx);
      Byte(c, kIf), Byte(c, kVoid);
      Inline(c, in + i, p, need[i]);
      Byte(c, kElse);
      if (g_prof) {
        u32 *slow = g_slow + Mopcode(in[i].rde);
        C32(c, (i32)(uintptr_t)slow), C32(c, (i32)(uintptr_t)slow), Mem(c, kI32Load, 2, 0);
        C32(c, 1), Byte(c, kI32Add), Mem(c, kI32Store, 2, 0);
      }
      after = k.dirty;
      k.dirty = pre;
      CallHandler(c, in + i, h, last, true);
      k.dirty = after | pre;
      Byte(c, kEnd);
    } else {
      if (p->kind == kInLea) Address(c, in + i);
      Inline(c, in + i, p, need[i]);
    }
    if (last && !IsBranch(p)) Get(c, kLocM), C64(c, (i64)in[i].next), Mem(c, kI64Store, 3, offsetof(struct Machine, ip));
  }
  Flush(c, ~0u);
  // on to the next path: where the end goes to a known address, by its link when filled
  struct Plan *e = plan + n - 1;
  u64 to[2];
  int nto = 0, j;
  u32 *link[2];
  if (e->kind == kInJcc) to[nto++] = in[n - 1].next + in[n - 1].disp, to[nto++] = in[n - 1].next;
  else if (e->kind == kInJmp || e->kind == kInCall) to[nto++] = in[n - 1].next + in[n - 1].disp;
  else if (!IsBranch(e) && ClassifyOp(in[n - 1].rde) == kOpNormal) to[nto++] = in[n - 1].next;
  if (t.nlinks + nto > kLinks) nto = 0;
  for (j = 0; j < nto; ++j) link[j] = t.links + t.nlinks++;
  if (handlers) Get(c, kLocM), C32(c, 0), Mem(c, kI32Store8, 0, offsetof(struct Machine, oplen));
  // --t.budget > 0 && t.epoch == g_epoch: the links may be used
  C32(c, (i32)(uintptr_t)&t.budget);
  C32(c, (i32)(uintptr_t)&t.budget), Mem(c, kI32Load, 2, 0), C32(c, 1), Byte(c, kI32Sub);
  Byte(c, kLocalTee), Uleb(c, kLocS), Mem(c, kI32Store, 2, 0);
  {
    Get(c, kLocS), C32(c, 0), Byte(c, 0x4a);  // i32.gt_s
    C32(c, (i32)(uintptr_t)&g_epoch), Mem(c, kI32Load, 2, 0), C32(c, (i32)(uintptr_t)&t.epoch), Mem(c, kI32Load, 2, 0);
    Byte(c, kI32Eq), Byte(c, kI32And);
    Byte(c, kIf), Byte(c, kVoid);
    for (j = 0; j < nto; ++j) {
      if (nto > 1) {
        Get(c, kLocM), Mem(c, kI64Load, 3, offsetof(struct Machine, ip)), C64(c, (i64)to[j]), Byte(c, kI64Eq);
        Byte(c, kIf), Byte(c, kVoid);
      }
      C32(c, (i32)(uintptr_t)link[j]), Mem(c, kI32Load, 2, 0), Byte(c, kLocalTee), Uleb(c, kLocIdx);
      Byte(c, kIf), Byte(c, kVoid);
      Get(c, kLocM), Get(c, kLocIdx), Byte(c, kReturnCallIndirect), Byte(c, kTypePath), Byte(c, 0);
      Byte(c, kEnd);
      if (nto > 1) Byte(c, kEnd);
    }
    if (!nto) {
      // T = &t.jumps[JumpHash(ip)]; if (T->ip == ip && T->fn) go there
      Get(c, kLocM), Mem(c, kI64Load, 3, offsetof(struct Machine, ip)), Set(c, kLocV);
      Get(c, kLocV), Byte(c, kI32WrapI64), Get(c, kLocV), C64(c, 32), Byte(c, kI64ShrU), Byte(c, kI32WrapI64);
      Byte(c, kI32Xor), C32(c, 0x9e3779b1), Byte(c, kI32Mul), C32(c, 32 - kJumpBits), Byte(c, kI32ShrU);
      C32(c, sizeof(struct Jump)), Byte(c, kI32Mul), C32(c, (i32)(uintptr_t)t.jumps), Byte(c, kI32Add), Set(c, kLocT);
      Get(c, kLocT), Mem(c, kI64Load, 3, 0), Get(c, kLocV), Byte(c, kI64Eq);
      Byte(c, kIf), Byte(c, kVoid);
      Get(c, kLocT), Mem(c, kI32Load, 2, offsetof(struct Jump, fn)), Byte(c, kLocalTee), Uleb(c, kLocIdx);
      Byte(c, kIf), Byte(c, kVoid);
      Get(c, kLocM), Get(c, kLocIdx), Byte(c, kReturnCallIndirect), Byte(c, kTypePath), Byte(c, 0);
      Byte(c, kEnd);
      Byte(c, kEnd);
    }
    Byte(c, kEnd);
  }
  // else by the interpreter's table, filling the link
  Get(c, kLocM), Byte(c, kCall), Byte(c, kFnChain);
  Byte(c, kLocalTee), Byte(c, kLocIdx);
  Byte(c, kIf), Byte(c, kVoid);
  for (j = 0; j < nto; ++j) {
    Get(c, kLocM), Mem(c, kI64Load, 3, offsetof(struct Machine, ip)), C64(c, (i64)to[j]), Byte(c, kI64Eq);
    Byte(c, kIf), Byte(c, kVoid);
    C32(c, (i32)(uintptr_t)link[j]), Get(c, kLocIdx), Mem(c, kI32Store, 2, 0);
    Byte(c, kEnd);
  }
  Get(c, kLocM), Get(c, kLocIdx);
  Byte(c, kReturnCallIndirect), Byte(c, kTypePath), Byte(c, 0);
  Byte(c, kEnd);
  Byte(c, kEnd);
}

// Translates the paths waiting, as one module.
static void Compile(struct Machine *m) {
  static _Thread_local struct Ins ins[kBatch][kMaxPath];
  static _Thread_local int lens[kBatch];
  static _Thread_local u32 funcs[kFnOps + kBatch * kMaxPath];
  struct Entry *which[kBatch];
  struct Buf mod = {0}, sec = {0}, code = {0}, fn = {0};
  int i, j, k, n = 0, nops = 0, first;
  char why[200];
  if (t.nmods == kMaxMods || t.nlinks + kBatch * 2 > kLinks) {
    FlushCache();
    return;
  }
  for (i = 0; i < t.npending; ++i) {
    struct Entry *e = t.pending[i];
    if (e->fn != kFnQueued) continue;
    if (!(lens[n] = DecodePath(m, e->ip, ins[n]))) {
      e->fn = kFnNever;
      ++g_never;
      continue;
    }
    for (j = 0; j < lens[n]; ++j) {
      struct Plan p = Analyse(&ins[n][j]);
      if (p.kind && !p.stack && !IsMem(&p) && !p.flagless) continue;  // never needs its handler
      for (k = 0; k < nops && funcs[kFnOps + k] != ins[n][j].op; ++k) {
      }
      if (k == nops) funcs[kFnOps + nops++] = ins[n][j].op;
    }
    which[n++] = e;
  }
  t.npending = 0;
  if (!n) return;
  funcs[kFnStash] = (u32)(uintptr_t)CommitStash;
  funcs[kFnChain] = (u32)(uintptr_t)WasmJitChain;
  Put(&mod, "\0asm\1\0\0\0", 8);
  // types
  Byte(&sec, 3);
  Byte(&sec, 0x60), Byte(&sec, 4), Byte(&sec, 0x7f), Byte(&sec, 0x7e), Byte(&sec, 0x7e), Byte(&sec, 0x7e), Byte(&sec, 0);
  Byte(&sec, 0x60), Byte(&sec, 1), Byte(&sec, 0x7f), Byte(&sec, 0);
  Byte(&sec, 0x60), Byte(&sec, 1), Byte(&sec, 0x7f), Byte(&sec, 1), Byte(&sec, 0x7f);
  Section(&mod, 1, &sec);
  // imports: memory, table, the Asyncify state, the functions
  Uleb(&sec, 3 + kFnOps + nops);
  Name(&sec, "env"), Name(&sec, "memory"), Byte(&sec, 2);
#ifdef _REENTRANT
  Byte(&sec, 3), Byte(&sec, 0), Uleb(&sec, 65536);
#else
  Byte(&sec, 0), Byte(&sec, 0);
#endif
  Name(&sec, "env"), Name(&sec, "table"), Byte(&sec, 1), Byte(&sec, 0x70), Byte(&sec, 0), Byte(&sec, 0);
  Name(&sec, "env"), Name(&sec, "__asyncify_state"), Byte(&sec, 3), Byte(&sec, 0x7f), Byte(&sec, 1);
  for (k = 0; k < kFnOps + nops; ++k) {
    char num[12];
    snprintf(num, sizeof(num), "%d", k);
    Name(&sec, "fn"), Name(&sec, num), Byte(&sec, 0);
    Uleb(&sec, k == kFnStash ? kTypePath : k == kFnChain ? kTypeChain : kTypeOp);
  }
  Section(&mod, 2, &sec);
  // functions
  Uleb(&sec, n);
  for (i = 0; i < n; ++i) Byte(&sec, kTypePath);
  Section(&mod, 3, &sec);
  // exports, in order
  Uleb(&sec, n);
  for (i = 0; i < n; ++i) {
    char num[12];
    snprintf(num, sizeof(num), "%d", i);
    Name(&sec, num), Byte(&sec, 0), Uleb(&sec, kFnOps + nops + i);
  }
  Section(&mod, 7, &sec);
  // code
  Uleb(&code, n);
  for (i = 0; i < n; ++i) {
    EmitPath(&fn, ins[i], lens[i], funcs + kFnOps, nops);
    Uleb(&code, fn.n);
    Put(&code, fn.p, fn.n);
    fn.n = 0;
  }
  Section(&mod, 10, &code);
  first = mod.p ? ossys_code_load(mod.p, mod.n, funcs, kFnOps + nops) : -1;
  if (first < 0) {
    ossys_code_error(why, sizeof(why));
    if (!g_failed++) fprintf(stderr, "blink: translation turned off: %s\n", why);
    g_off = 1;
    for (i = 0; i < n; ++i) which[i]->fn = kFnNever;
  } else {
    t.mods[t.nmods++] = first;
    for (i = 0; i < n; ++i) which[i]->fn = first + i;
    g_paths += n;
    ++g_modules;
    g_bytes += mod.n;
  }
  if (g_stats) PrintStats();
  free(mod.p), free(sec.p), free(code.p), free(fn.p);
}

// ---- Entering -----------------------------------------------------------------------------------------------------

int WasmJitChain(struct Machine *m) {
  struct Entry *e;
  m->oplen = 0;
  // now and then a system call, at which OSSys runs the program's signal handlers (Blink's sets attention)
  if (t.budget <= 0) {
    t.budget = kBudget;
    ShmPause(m);  // (a run of shared instructions ends here if another waits for the lock)
    if (g_prof && !(++t.chains & 0x3ff)) Profile();
    sched_yield();
    return 0;
  }
  if (t.epoch != atomic_load_explicit(&g_epoch, memory_order_acquire) || t.sys != m->system || t.m != m) return 0;
  if ((e = Find(m->ip, false)) && e->fn > 0) {
    struct Jump *j = t.jumps + ((((u32)m->ip ^ (u32)(m->ip >> 32)) * 0x9e3779b1u) >> (32 - kJumpBits));
    j->ip = m->ip;
    j->fn = e->fn;
    ++g_chained;
    return e->fn;
  }
  return 0;
}

void WasmJitExecute(struct Machine *m) {
  struct Entry *e = 0;
  u64 rde;
  i64 disp;
  u64 uimm0;
  if (t.head && g_off != 1) {
    t.head = false;
    if (Ready(m) && !(e = Find(m->ip, true)) && t.used >= kCacheSize / 4 * 3) FlushCache();
    if (t.ready && e) {
      if (e->fn > 0) {
        ++g_entries;
        if (atomic_load_explicit(&m->invalidated, memory_order_acquire)) {
          ResetTlb(m);
          atomic_store_explicit(&m->invalidated, false, memory_order_relaxed);
        }
        ((void (*)(struct Machine *))(uintptr_t)e->fn)(m);
        t.head = true;
        return;
      }
      if (e->fn == kFnNone && ++e->count >= g_hot) {
        e->fn = kFnQueued;
        t.pending[t.npending++] = e;
      } else if (e->fn == kFnQueued) {
        ++e->count;
      }
      if (t.npending == kBatch || (e->fn == kFnQueued && e->count >= g_hot * 4)) {
        Compile(m);
        if (e->fn > 0) {
          ((void (*)(struct Machine *))(uintptr_t)e->fn)(m);
          t.head = true;
          return;
        }
      }
    }
  }
  // one instruction, as the interpreter runs it
  LoadInstruction(m, GetPc(m));
  rde = m->xedd->op.rde;
  disp = m->xedd->op.disp;
  uimm0 = m->xedd->op.uimm0;
  m->oplen = Oplength(rde);
  m->ip += Oplength(rde);
  GetOpForRde(rde)(m, rde, disp, uimm0);
  if (m->stashaddr) CommitStash(m);
  m->oplen = 0;
  t.head = ClassifyOp(rde) != kOpNormal;
}
