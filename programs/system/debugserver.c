// build: -Ipackages/c/include
// debugserver: starts a program of OSSys's own as its tracee, with stop points (ADR 0150), and serves a debugger
// GDB's remote serial protocol as lldb's WebAssembly support speaks it. OSSys's own, on its ptrace (ossys/ptrace.h);
// nothing of gdbserver's or lldb-server's.
//
//   debugserver [host:]port program [argument...]   listens on a TCP port (the loopback address unless a host is given),
//                                                   for one connection; the program has this one's terminal
//   debugserver - program [argument...]             speaks on its standard input and output; what the program writes
//                                                   is passed on as the protocol's `O` packets, and it reads nothing
//   debugserver --fd=N program [argument...]       speaks on descriptor N, which whoever started it gave it (a socket
//                                                   pair's end: /bin/debug starts it so); the program has this
//                                                   one's terminal, and the terminal's interrupt stops the program
//                                                   for the debugger, not this one
//   debugserver [host:]port|- --attach pid [file]   attaches to a program that runs (PTRACE_ATTACH: this program must
//                                                   have been granted ossys:kernel/attach, and the program not have
//                                                   said no); `file` is its program, where its first argument does
//                                                   not find it. Unless it was started with OSSYS_DEBUGGABLE=1 it has
//                                                   no stop points, so no breakpoints or steps: it stops (the first
//                                                   time as it is attached to), shows its call stack and memory, and
//                                                   goes on. It is left running at the end.
//
// Addresses are lldb's for WebAssembly: the top two bits say which space (0: the program's memory; 1: its file, which
// is where code is), the next thirty which module (always 0: there is one), the low 32 an offset. A place in the code
// is the offset in the file of its instruction, which is the code section's own offset plus what DWARF counts. The
// program can stop only at a stop point (a statement's beginning, past its function's prologue), and a debugger asks for
// places between them: "Where it is" and "Breakpoints" below say how those are met. A step is a statement, not an
// instruction. The one register is pc; a frame's base is the local DWARF names for it (qWasmLocal), and no other
// local can be read; the stack pointer is the one global (qWasmGlobal). A program built without -ossys-debug (or
// -g by clang in OSSys) has no stop points: it runs, stops for its signals, and shows its call stack and memory.
//
// A program with threads stops and goes on as a whole, whichever of its threads came to the stop ("Threads" below).
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#include <ossys/ptrace.h>
#include "rsp.h"

extern char **environ;
#define OBJECT (1ULL << 62)
enum { MOST = 2040, FRAMES = 4096, BREAKS = 1024, SPANS = 64 };

static int in = 0, out = 1, noack, feed = -1, module = -1, status;
static pid_t child;
/* The program was attached to, not started here: it is left running. */
static int attached;
static char *path;        // the program's file
static unsigned code;     // where its code section's contents begin in the file
static unsigned *bodies;  // each function's body: its place (an offset in the code section), and after the last the end
static int nbodies;
static unsigned entry;    // the place of _start's first instruction
static off_t size;
static struct user_regs_struct regs;
static struct ptrace_ossys_stops stops;
static unsigned *places;  // each stop point's place
static struct ptrace_ossys_frame frames[FRAMES];
static int locals[FRAMES + 1], nframes, nlocals;
struct span { int from, to; }; // some stop points, by number: `from` up to, not with, `to`
static struct brk {
  uint64_t addr;            // as it was asked for (0: none)
  int id;                   // the stop point it is met at
  int back, depth, cut;     // it is a return address on the stack: how deep that frame is (the outermost is 1), whether that was of a stack cut short, its base, and the thread whose stack it is
  int tid;
  unsigned base;
  struct span *of;          // and the stop points that end the wait for it
  int nof;
} breaks[BREAKS];
static unsigned short *marks; // how many breakpoints want each stop point
static uint64_t shown;    // where the program is said to be
static int ahead;         // it is really further on: EARLIER or RETURNED
static int why;           // it was stopped by a breakpoint
static char pkt[8192], rep[8192];
static struct termios cooked;
static int raw, own_interrupt;
static int threaded;      // it imports its memory, as a program with threads does
static int came;          // the thread that came to the stop
static int now;           // the thread `regs`, `stops`, `frames` and `locals` are of
static int chosen;        // the thread the debugger asks of (Hg)
static uint64_t lifted;   // the breakpoint last cleared since the stop
static struct ptrace_ossys_thread threads[256];
static int nthreads;

static void leave(int with) {
  if (child > 0 && !attached) { kill(child, SIGKILL); waitpid(child, NULL, 0); }
  if (raw) tcsetattr(0, TCSANOW, &cooked);
  exit(with);
}

// ---- Packets ----------------------------------------------------------------------------------------

static unsigned char rbuf[4096];
static size_t rhave, rat;
/* The next byte the debugger sent, or -1 when it has gone. */
static int byte(void) {
  if (rat == rhave) {
    ssize_t n;
    while ((n = read(in, rbuf, sizeof rbuf)) < 0 && errno == EINTR) {}
    if (n <= 0) return -1;
    rhave = (size_t)n; rat = 0;
  }
  return rbuf[rat++];
}

static void all(const char *s, size_t n) {
  while (n) { ssize_t w = write(out, s, n); if (w < 0 && errno == EINTR) continue; if (w <= 0) leave(1); s += w; n -= (size_t)w; }
}

static int digit(int c) { return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1; }

/* A packet's contents into `pkt`: their length, or -1 when the debugger has gone. */
static int get(void) {
  for (;;) {
    int c = byte(), a, b;
    size_t n = 0;
    unsigned sum = 0;
    if (c < 0) return -1;
    if (c != '$') continue; // (An acknowledgement; an interrupt with nothing running.)
    while ((c = byte()) >= 0 && c != '#') { if (n < sizeof pkt - 1) pkt[n++] = (char)c; sum += (unsigned)c; }
    a = byte(); b = byte();
    if (b < 0) return -1;
    pkt[n] = 0;
    if (!noack) {
      int good = ((digit(a) << 4) | digit(b)) == (int)(sum & 0xff);
      all(good ? "+" : "-", 1);
      if (!good) continue;
    }
    return (int)n;
  }
}

/* Sends `n` bytes as a packet (those the protocol keeps for itself escaped). */
static void put(const char *s, size_t n) {
  static char o[2 * sizeof rep + 8];
  size_t k = 0;
  unsigned sum = 0;
  o[k++] = '$';
  for (size_t i = 0; i < n; i++) {
    char c = s[i];
    if (c == '#' || c == '$' || c == '}' || c == '*') { o[k++] = '}'; sum += '}'; c ^= 0x20; }
    o[k++] = c; sum += (unsigned char)c;
  }
  k += (size_t)sprintf(o + k, "#%02x", sum & 0xff);
  all(o, k);
}

static void say(const char *format, ...) {
  va_list ap;
  va_start(ap, format);
  int n = vsnprintf(rep, sizeof rep, format, ap);
  va_end(ap);
  put(rep, (size_t)n);
}

static char *hex(char *to, const void *from, size_t n) {
  for (size_t i = 0; i < n; i++) to += sprintf(to, "%02x", ((const unsigned char *)from)[i]);
  return to;
}
static size_t unhex(void *to, const char *from, size_t most) {
  size_t n = 0;
  for (; n < most && digit(from[0]) >= 0 && digit(from[1]) >= 0; n++, from += 2) ((unsigned char *)to)[n] = (unsigned char)((digit(from[0]) << 4) | digit(from[1]));
  return n;
}
static int is(const char *name) { return !strncmp(pkt, name, strlen(name)); }

// ---- The program ------------------------------------------------------------------------------------

/* The file a command names, as the shell would find it. */
static char *locate(const char *name) {
  char full[4096];
  const char *dirs = getenv("PATH");
  if (!*name) { errno = ENOENT; return NULL; }
  if (strchr(name, '/') || !dirs) return realpath(name, NULL);
  while (*dirs) {
    size_t n = strcspn(dirs, ":");
    snprintf(full, sizeof full, "%.*s/%s", (int)n, dirs, name);
    if (access(full, X_OK) == 0) return realpath(full, NULL);
    dirs += n + (dirs[n] == ':');
  }
  return NULL;
}

static unsigned leb(const unsigned char **p, const unsigned char *end) {
  unsigned n = 0;
  for (int shift = 0; *p < end; shift += 7) { unsigned char b = *(*p)++; if (shift < 32) n |= (unsigned)(b & 0x7f) << shift; if (!(b & 0x80)) break; }
  return n;
}

/* Reads the program's file for where its code is, its functions' bodies and its entry (nothing, if it is not WebAssembly). */
static void read_module(void) {
  unsigned char *file = malloc((size_t)size + 1);
  const unsigned char *p = file, *end = file + size;
  unsigned imported = 0, start = 0;
  if (!file || pread(module, file, (size_t)size, 0) != size || size < 8 || memcmp(file, "\0asm", 4)) { free(file); return; }
  for (p += 8; p < end;) {
    int id = *p++;
    unsigned length = leb(&p, end);
    const unsigned char *next = length < (size_t)(end - p) ? p + length : end;
    if (id == 2) for (unsigned n = leb(&p, next); n && p < next; n--) {
      for (int i = 0; i < 2; i++) { unsigned skip = leb(&p, next); p += skip < (size_t)(next - p) ? skip : (size_t)(next - p); }
      int kind = p < next ? *p++ : 0;
      if (kind == 0) { imported++; leb(&p, next); }
      else if (kind == 3) p += 2;
      else { if (kind == 2) threaded = 1; if (kind == 1 || kind == 4) p++; if (kind == 4) leb(&p, next); else { int flags = p < next ? *p++ : 0; leb(&p, next); if (flags & 1) leb(&p, next); } }
    }
    else if (id == 7) for (unsigned n = leb(&p, next); n && p < next; n--) {
      unsigned skip = leb(&p, next);
      int it = skip == 6 && next - p > 6 && !memcmp(p, "_start", 6);
      p += skip < (size_t)(next - p) ? skip : (size_t)(next - p);
      if (p < next) p++;
      unsigned index = leb(&p, next);
      if (it) start = index;
    }
    else if (id == 10) {
      code = (unsigned)(p - file);
      unsigned n = leb(&p, next);
      if (n > length || !(bodies = calloc(n + 1, sizeof *bodies))) break;
      for (; nbodies < (int)n && p < next; nbodies++) {
        unsigned body = leb(&p, next);
        bodies[nbodies] = (unsigned)(p - file) - code;
        if (start >= imported && start - imported == (unsigned)nbodies) {
          const unsigned char *q = p;
          for (unsigned locals = leb(&q, next); locals && q < next; locals--) { leb(&q, next); q++; }
          entry = (unsigned)(q - file) - code;
        }
        p += body < (size_t)(next - p) ? body : (size_t)(next - p);
      }
      bodies[nbodies] = (unsigned)(p - file) - code;
      break;
    }
    p = next;
  }
  free(file);
}

static size_t peek(uint64_t at, void *to, size_t n) {
  struct iovec mine = { to, n }, its = { (void *)(unsigned long)at, n };
  ssize_t r = process_vm_readv(child, &mine, 1, &its, 1, 0);
  return r < 0 ? 0 : (size_t)r;
}
static size_t poke(uint64_t at, const void *from, size_t n) {
  struct iovec mine = { (void *)from, n }, its = { (void *)(unsigned long)at, n };
  ssize_t r = process_vm_writev(child, &mine, 1, &its, 1, 0);
  return r < 0 ? 0 : (size_t)r;
}

/* What the stopped program says of itself, or of its thread `tid`. */
static void look_at(int tid) {
  struct iovec set = { &regs, sizeof regs };
  if (tid == now) return;
  if (tid) ptrace(PTRACE_OSSYS_THREAD, child, tid, 0);
  memset(&regs, 0, sizeof regs); memset(&stops, 0, sizeof stops); stops.stop = -1;
  ptrace(PTRACE_GETREGSET, child, NT_PRSTATUS, &set);
  now = (int)regs.tid;
  set = (struct iovec){ &stops, sizeof stops };
  ptrace(PTRACE_GETREGSET, child, NT_OSSYS_STOPS, &set);
  set = (struct iovec){ frames, sizeof frames };
  nframes = ptrace(PTRACE_GETREGSET, child, NT_OSSYS_FRAMES, &set) < 0 ? 0 : (int)(set.iov_len / sizeof *frames);
  set = (struct iovec){ locals, sizeof locals };
  nlocals = ptrace(PTRACE_GETREGSET, child, NT_OSSYS_LOCALS, &set) < 0 ? 0 : (int)(set.iov_len / sizeof *locals);
  if (!places && stops.count && (places = calloc(stops.count, sizeof *places))) {
    set = (struct iovec){ places, stops.count * sizeof *places };
    ptrace(PTRACE_GETREGSET, child, NT_OSSYS_PLACES, &set);
  }
}
static void look(void) {
  struct iovec set = { threads, sizeof threads };
  now = -1; lifted = 0;
  look_at(0);
  came = chosen = now;
  nthreads = ptrace(PTRACE_GETREGSET, child, NT_OSSYS_THREADS, &set) < 0 ? 0 : (int)(set.iov_len / sizeof *threads);
}

// ---- Where it is ------------------------------------------------------------------------------------
//
// Between two stop points the program runs unseen, but a debugger believes in every instruction. So the stub keeps
// where the program is *said* to be (`shown`) apart from the stop point it is really stopped at:
//   - A breakpoint inside a statement is met as the statement begins, and the program is said to have come as far as it.
//   - A call's return is seen only at the next statement to run in the caller (whichever that is: the next in the file may
//     be one not taken). It is said to be at the return address still, RETURNED; and stopped at a function's first
//     statement for a breakpoint at its very beginning, at that beginning, EARLIER.
// A step from a place said to be earlier only says the true one: the program has run that far already.
enum { EARLIER = 1, RETURNED = 2 };

static uint64_t address(unsigned place) { return OBJECT | (code + place); }
/* How many of the `n` numbers at `list`, ascending, are at or below `place`. */
static int upto(const unsigned *list, int n, unsigned place) {
  int lo = 0;
  while (lo < n) { int mid = (lo + n) / 2; if (list[mid] <= place) lo = mid + 1; else n = mid; }
  return lo;
}
/* The stop points of the function `place` is in (none: from == to). */
static struct span function_of(unsigned place) {
  int f = upto(bodies, nbodies, place) - 1, n = places ? (int)stops.count : 0;
  if (f < 0 || place >= bodies[f + 1]) return (struct span){ 0, 0 };
  return (struct span){ upto(places, n, bodies[f]), upto(places, n, bodies[f + 1]) };
}

static uint64_t here(void) { return address(nframes ? frames[0].pc : regs.pc || attached ? (unsigned)regs.pc : entry); }

// ---- Threads ----------------------------------------------------------------------------------------
//
// One thread came to the stop, and what is said above is of it. Any other is where it was stopped (or in a call of the
// system's), and has no reason of its own. One that was stopped just as it came to a breakpoint has still to report it,
// as it goes on: were it shown at the breakpoint, a debugger would step it past, so it is shown an address further.
static uint64_t place_of(int tid) {
  look_at(tid);
  if (tid == came) return shown;
  if (!nframes) return regs.pc ? address((unsigned)regs.pc) : address(entry);
  return address(frames[0].pc) + (stops.stop >= 0 && marks && marks[stops.stop] ? 1 : 0);
}
static int is_thread(int tid) { for (int i = 0; i < nthreads; i++) if (threads[i].tid == tid) return 1; return 0; }

/* Whether the innermost frame is no deeper than the one breakpoint `b` waits to return to: by their bases, or by depth where those do not tell (a function with no frame of its own has its caller's base). */
static int returned(const struct brk *b) {
  if (frames[0].base && b->base && (frames[0].base != b->base || b->cut || stops.cut)) return frames[0].base >= b->base;
  return nframes <= b->depth;
}
/* The nearest breakpoint after `after` met at the stop point the program is at, no further on than `last`. */
static const struct brk *met(uint64_t after, uint64_t last) {
  const struct brk *best = NULL;
  for (const struct brk *b = breaks; b < breaks + BREAKS; b++)
    if (b->addr && !b->back && b->id == stops.stop && b->addr > after && b->addr <= last && (!best || b->addr < best->addr)) best = b;
  return best;
}
/* It is at breakpoint `b`, or (none) where it is. */
static void at(const struct brk *b) {
  why = b != NULL;
  shown = b ? b->addr : here();
  ahead = b && shown < here() ? EARLIER : 0;
}

/* The program has stopped: where to say it is. 0: at a statement marked for a return that is still to come (a deeper call of the same function), or another thread's, and it should go on. `stepper`: the thread that steps. */
static int settle(int request, int stepper) {
  int out = 0;
  at(NULL);
  if ((WSTOPSIG(status) & 0x7f) != SIGTRAP || stops.stop < 0 || !nframes) return 1;
  for (const struct brk *b = breaks; b < breaks + BREAKS; b++) if (b->addr && b->back && b->tid == came && returned(b)) {
    struct span f = function_of((unsigned)b->addr - code);
    // (Out of that frame too, which had no statement left to run: it is where it is.)
    if (stops.stop < f.from || stops.stop >= f.to || (b->cut || stops.cut ? frames[0].base != b->base : nframes != b->depth)) { out = 1; continue; }
    shown = b->addr; ahead = RETURNED; why = 1;
    return 1;
  }
  int steps = request != PTRACE_CONT && came == stepper;
  const struct brk *b = met(0, steps ? here() : ~0ULL);
  at(b);
  return b || out || steps;
}

/* Goes on without running the program, where what it is asked for lies between where it is said to be and where it is, or in the same statement: 1 if so. */
static int advance(int request, int stepper) {
  int was = ahead;
  look_at(came);
  if (stops.stop < 0 || !nframes || (request != PTRACE_CONT && stepper != came)) return 0;
  // (Straight on in the statement it is said to be in: a step comes to a breakpoint there too, since it would otherwise pass it unseen.)
  unsigned place = (unsigned)shown - code;
  int id = was == EARLIER ? -1 : upto(places, (int)stops.count, place) - 1;
  const struct brk *next = NULL;
  for (const struct brk *b = breaks; id >= 0 && b < breaks + BREAKS; b++)
    if (b->addr > shown && b->id == id && !b->back && (!next || b->addr < next->addr)) next = b;
  if (next) { shown = next->addr; why = 1; return 1; }
  if (!was) {
    // (A debugger steps off a breakpoint, cleared for that, with every other thread held; here all go on together, and
    // the statement may be one that waits for another. Nothing need run: only what is said moves off the address.)
    if (request == PTRACE_CONT || nthreads < 2 || lifted != shown) return 0;
    shown++; why = 0; lifted = 0;
    return 1;
  }
  const struct brk *b = met(was == EARLIER ? shown : 0, request == PTRACE_CONT ? ~0ULL : here());
  if (request == PTRACE_CONT && !b) return 0;
  at(b);
  return 1;
}

static const char *its_name(int tid) {
  static char name[64];
  char file[64];
  int f;
  ssize_t n = 0;
  snprintf(file, sizeof file, "/proc/%d/task/%d/comm", (int)child, tid);
  if (tid != child && (f = open(file, O_RDONLY | O_CLOEXEC)) >= 0) { n = read(f, name, sizeof name - 1); close(f); }
  for (ssize_t i = 0; i < n; i++) if (strchr(";:\n#$}*", name[i])) { name[i] = 0; break; }
  if (n > 0) name[n] = 0;
  return n > 0 && *name ? name : strrchr(path, '/') ? strrchr(path, '/') + 1 : path;
}

/* A thread's name: the one it gave itself (or its creator gave it), or the program's; and, where nothing is known of where it is, why. */
static const char *name_of(int tid) {
  static char name[96];
  for (int i = 0; i < nthreads; i++) if (threads[i].tid == tid && tid != came) {
    look_at(tid);
    if (threads[i].running) snprintf(name, sizeof name, "%s (still running)", its_name(tid));
    else if (!nframes) snprintf(name, sizeof name, "%s (not begun)", its_name(tid));
    else break;
    return name;
  }
  return its_name(tid);
}

/* Thread `tid`'s stop, as a packet: its signal, which thread, where, and why (nothing, for one that only stopped with the rest); or the program's end. */
static void stopped(int tid) {
  char where[17];
  if (WIFEXITED(status)) { child = 0; say("W%02x", WEXITSTATUS(status)); return; }
  if (WIFSIGNALED(status)) { child = 0; say("X%02x", rsp_from_signal(WTERMSIG(status))); return; }
  int sig = WSTOPSIG(status) & 0x7f, n = 0;
  uint64_t place = place_of(tid);
  char list[2600] = "";
  hex(where, &place, 8);
  if (tid != came) { say("T00thread:%x;name:%s;00:%s;", (unsigned)tid, name_of(tid), where); return; }
  // (Every thread, where there are several: a debugger then need not ask.)
  if (nthreads > 1) { n = sprintf(list, "threads:"); for (int i = 0; i < nthreads; i++) n += sprintf(list + n, "%s%x", i ? "," : "", (unsigned)threads[i].tid); strcpy(list + n, ";"); }
  say("T%02xthread:%x;name:%s;%sthread-pcs:%llx;00:%s;reason:%s;", rsp_from_signal(sig), (unsigned)tid, name_of(tid), list,
    (unsigned long long)shown, where, sig != SIGTRAP ? "signal" : why ? "breakpoint" : "trace");
}

/* What the program wrote meanwhile, as `O` packets. */
static void output(void) {
  char text[1024];
  struct pollfd p = { feed, POLLIN, 0 };
  while (feed >= 0 && poll(&p, 1, 0) > 0) {
    ssize_t n = read(feed, text, sizeof text);
    if (n <= 0) { close(feed); feed = -1; break; }
    rep[0] = 'O';
    put(rep, (size_t)(hex(rep + 1, text, (size_t)n) - rep));
  }
}

static void child_changed(int sig) { (void)sig; }

/* The program goes on (`request`: PTRACE_CONT, or PTRACE_OSSYS_STEP of thread `stepper`, the others going on; with signal `sig`) until it stops or ends; an interrupt from the debugger stops it. */
static void run(int request, int stepper, int sig) {
  sigset_t none;
  sigemptyset(&none);
  if (child > 0 && !sig && advance(request, stepper)) { stopped(came); return; }
again:
  if (child > 0 && nthreads > 1 && request != PTRACE_CONT) ptrace(PTRACE_OSSYS_THREAD, child, stepper, 0);
  if (child <= 0 || ptrace(request, child, 0, sig) < 0) { say("E01"); return; }
  for (;;) {
    struct pollfd p[2] = { { in, POLLIN, 0 }, { feed, POLLIN, 0 } };
    struct timespec soon = { 0, 100000000 };
    if (waitpid(child, &status, WNOHANG | __WALL) == child) break;
    // (SIGCHLD, kept back everywhere else, ends the wait: the program's stop sends it.)
    if (rat == rhave && ppoll(p, feed >= 0 ? 2 : 1, &soon, &none) <= 0) continue;
    output();
    if (rat < rhave || p[0].revents) {
      int c = byte();
      if (c < 0) leave(0);
      if (c == 3) kill(child, SIGSTOP);
    }
  }
  output();
  if (WIFSTOPPED(status)) { look(); if (!settle(request, stepper)) { sig = 0; goto again; } }
  stopped(came);
}

// ---- Breakpoints ------------------------------------------------------------------------------------

//
// A breakpoint at a statement's beginning is its stop point; inside a statement, that statement's; before a function's
// first, its first. One at a return address of a frame on the stack is what a debugger sets to run out of a call: it is
// met at the next statement to run in that frame, or outside it if it has none left. In a function with no statements
// there is none to set.

/* `by` more (or fewer) breakpoints want the stop points of `s`: their bytes in the program's table. */
static int mark(struct span s, int by) {
  size_t n = (size_t)(s.to - s.from);
  unsigned char *bytes = malloc(n);
  if (!bytes || (!marks && !(marks = calloc(stops.count, sizeof *marks)))) { free(bytes); return -1; }
  for (size_t i = 0; i < n; i++) { marks[(size_t)s.from + i] = (unsigned short)(marks[(size_t)s.from + i] + by); bytes[i] = marks[(size_t)s.from + i] != 0; }
  int ok = poke(stops.table + (unsigned)s.from, bytes, n) == n;
  free(bytes);
  return ok ? 0 : -1;
}

static int clear(struct brk *b) {
  int r = 0;
  if (b->back) for (int i = 0; i < b->nof; i++) r |= mark(b->of[i], -1);
  else r = mark((struct span){ b->id, b->id + 1 }, -1);
  free(b->of);
  *b = (struct brk){ 0 };
  return r;
}

/* Sets or clears the breakpoint asked for at `addr`: 0, or -1 if there can be none. */
static int breakpoint(uint64_t addr, int on) {
  struct brk *b = NULL, *spare = NULL;
  unsigned place = (unsigned)addr - code;
  int r = 0;
  if (child <= 0 || addr >> 62 != 1 || (addr >> 32 & 0x3fffffff) || (unsigned)addr < code) return -1;
  for (struct brk *k = breaks; k < breaks + BREAKS; k++) { if (k->addr == addr) b = k; else if (!k->addr && !spare) spare = k; }
  if (!on) { if (addr == shown) lifted = addr; return b ? clear(b) : 0; }
  if (b) return 0;
  if (!(b = spare)) return -1;
  // (A return address is on the stack of the thread that came to the stop, or of another.)
  int found = 0;
  for (int t = -1; t < nthreads && !found; t++) {
    if (t >= 0 && threads[t].tid == came) continue;
    look_at(t < 0 ? came : threads[t].tid);
    for (int i = 1; i < nframes && !found; i++) found = frames[i].pc + 1 == place;
  }
  if (!found) look_at(came);
  for (int i = 1; i < nframes; i++) if (frames[i].pc + 1 == place) {
    // (The statements of that frame's function, and of those that called it.)
    if (!(b->of = calloc(SPANS, sizeof *b->of))) return -1;
    for (int k = i; k < nframes && b->nof < SPANS; k++) {
      struct span f = function_of(frames[k].pc);
      int seen = f.from == f.to;
      for (int j = 0; j < b->nof && !seen; j++) seen = b->of[j].from == f.from;
      // (Its own function has none: nowhere to say it has returned to.)
      if (k == i && seen) { free(b->of); *b = (struct brk){ 0 }; return -1; }
      if (!seen) b->of[b->nof++] = f;
    }
    b->back = 1; b->depth = nframes - i; b->cut = (int)stops.cut; b->base = frames[i].base; b->tid = now;
    break;
  }
  if (b->back) for (int i = 0; i < b->nof; i++) r |= mark(b->of[i], 1);
  else {
    struct span f = function_of(place);
    if (f.from == f.to) return -1;
    b->id = place < places[f.from] ? f.from : upto(places, (int)stops.count, place) - 1;
    r = mark((struct span){ b->id, b->id + 1 }, 1);
  }
  b->addr = addr;
  return r;
}

// ---- The requests -----------------------------------------------------------------------------------

/* The thread a request names after a colon, as lldb does (qWasmCallStack:<tid>, and ours, qWasmLocal:<frame>;<n>:<tid>); else the one chosen. */
static int thread_named(const char *request) {
  const char *colon = strchr(request, ':');
  int tid = colon ? (int)strtol(colon + 1, NULL, 16) : 0;
  return is_thread(tid) ? tid : chosen;
}

/* "no stop points, so no steps", as the protocol has text. */
static const char NO_STEPS[] = "6e6f2073746f7020706f696e74732c20736f206e6f207374657073";
static const char TRIPLE[] = "wasm32-unknown-wasi";

static void serve(void) {
  char *end;
  if (is("qSupported")) say("PacketSize=%x;QStartNoAckMode+;qXfer:libraries:read+;vContSupported+", (unsigned)sizeof pkt / 2);
  else if (is("QStartNoAckMode")) { say("OK"); noack = 1; }
  else if (is("qHostInfo") || is("qProcessInfo")) {
    char triple[2 * sizeof TRIPLE];
    hex(triple, TRIPLE, sizeof TRIPLE - 1);
    if (pkt[1] == 'H') say("vendor:unknown;ostype:wasi;arch:wasm32;triple:%s;endian:little;ptrsize:4;", triple);
    else say("pid:%x;parent-pid:%x;vendor:unknown;ostype:wasi;arch:wasm32;triple:%s;endian:little;ptrsize:4;", (unsigned)child, (unsigned)getpid(), triple);
  }
  else if (is("qfThreadInfo")) {
    int n = sprintf(rep, "m%x", (unsigned)(nthreads ? threads[0].tid : child));
    for (int i = 1; i < nthreads; i++) n += sprintf(rep + n, ",%x", (unsigned)threads[i].tid);
    put(rep, (size_t)n);
  }
  else if (is("qsThreadInfo")) say("l");
  else if (is("qC")) say("QC%x", (unsigned)came);
  else if (is("qAttached")) say("0");
  else if (is("H")) { int tid = (int)strtol(pkt + 2, NULL, 16); if (pkt[1] == 'g') chosen = is_thread(tid) ? tid : came; say("OK"); }
  else if (pkt[0] == 'T' && child > 0) say(is_thread((int)strtol(pkt + 1, NULL, 16)) ? "OK" : "E01");
  else if (is("?")) { if (child > 0) stopped(came); else say("W00"); }
  else if (is("qThreadStopInfo")) { int tid = (int)strtol(pkt + 15, NULL, 16); if (child <= 0) say("W00"); else if (is_thread(tid)) stopped(tid); else say("E01"); }
  else if (is("qThreadExtraInfo,")) {
    const char *text = name_of((int)strtol(pkt + 17, NULL, 16));
    *hex(rep, text, strlen(text)) = 0; put(rep, 2 * strlen(text));
  }
  else if (is("qRegisterInfo")) {
    if (!strcmp(pkt, "qRegisterInfo0")) say("name:pc;alt-name:pc;bitsize:64;offset:0;encoding:uint;format:hex;set:General Purpose Registers;gcc:16;dwarf:16;generic:pc;");
    else say("E45");
  }
  else if (pkt[0] == 'g' || is("p0")) { uint64_t at = place_of(chosen); *hex(rep, &at, 8) = 0; put(rep, 16); }
  else if (is("vCont?")) say("vCont;c;C;s;S");
  else if (is("vCont;") || pkt[0] == 'c' || pkt[0] == 'C' || pkt[0] == 's' || pkt[0] == 'S') {
    // (Every thread goes on, whatever is said of each: which steps, and what signal the one that stopped goes on with, is all that is taken.)
    const char *how = pkt[0] == 'v' ? strchr(pkt, ';') : pkt;
    int sig = 0, stepper = 0;
    if (how && pkt[0] == 'v') how++;
    while (how && *how) {
      char what = *how;
      int given = what == 'C' || what == 'S' ? rsp_to_signal((int)strtol(how + 1, &end, 16)) : (end = (char *)how + 1, 0);
      int tid = *end == ':' ? (int)strtol(end + 1, NULL, 16) : 0;
      if (given && (tid <= 0 || tid == came)) sig = given;
      if ((what == 's' || what == 'S') && !stepper) stepper = tid > 0 ? tid : chosen;
      how = pkt[0] == 'v' && (how = strchr(how, ';')) ? how + 1 : NULL;
    }
    if (!stepper) run(PTRACE_CONT, 0, sig);
    else if (stops.count) run(PTRACE_OSSYS_STEP, stepper, sig);
    else say("T05thread:%x;name:%s;reason:exception;description:%s;", (unsigned)came, name_of(came), NO_STEPS); // (An error here is the end of the session, to lldb.)
  }
  else if (pkt[0] == 'Z' || pkt[0] == 'z') {
    if (pkt[1] != '0') say("");
    // (E4e: the program has no stop points, so there can be no breakpoint in it at all; our lldb puts it into words.)
    else say(breakpoint(strtoull(pkt + 3, NULL, 16), pkt[0] == 'Z') < 0 ? (stops.count ? "E01" : "E4e") : "OK");
  }
  else if (pkt[0] == 'm' || pkt[0] == 'M') {
    static unsigned char bytes[MOST];
    uint64_t addr = strtoull(pkt + 1, &end, 16);
    size_t n = *end == ',' ? strtoul(end + 1, &end, 16) : 0, got = 0;
    if (n > MOST) n = MOST;
    if (pkt[0] == 'M') {
      n = *end == ':' ? unhex(bytes, end + 1, n) : 0;
      say(addr >> 62 == 0 && child > 0 && poke(addr & 0xffffffff, bytes, n) == n ? "OK" : "E0e");
      return;
    }
    // (The program's file is there to be read in the address space code is in: a debugger with no copy of it reads its DWARF so.)
    if (addr >> 62 == 1 && !(addr >> 32 & 0x3fffffff)) { ssize_t r = pread(module, bytes, n, (off_t)(addr & 0xffffffff)); got = r < 0 ? 0 : (size_t)r; }
    else if (addr >> 62 == 0 && child > 0) got = peek(addr & 0xffffffff, bytes, n);
    if (!got && n) say("E0e"); else put(rep, (size_t)(hex(rep, bytes, got) - rep));
  }
  else if (is("qMemoryRegionInfo:")) {
    uint64_t addr = strtoull(pkt + 18, NULL, 16);
    if (addr >> 62 == 0) say("start:%llx;size:100000000;permissions:rw;", (unsigned long long)(addr & ~0xffffffffULL));
    else if (addr >> 62 == 1 && (addr & 0xffffffff) < (uint64_t)size) say("start:%llx;size:%llx;permissions:rx;", (unsigned long long)(addr & ~0xffffffffULL), (unsigned long long)size);
    else say("E0e");
  }
  else if (is("qWasmCallStack:")) {
    // (An outer frame's place is its call's: one more, since a debugger looks up the address before a return address.)
    char *to = rep;
    uint64_t first = place_of(thread_named(pkt));
    // (Before anything of the program has run there is no frame: the one place it is at stands for one.)
    for (int i = 0; i < (nframes ? nframes : 1) && to + 16 < rep + sizeof rep; i++) { uint64_t at = i ? address(frames[i].pc + 1) : first; to = hex(to, &at, 8); }
    put(rep, (size_t)(to - rep));
  }
  else if (is("qWasmLocal:") || is("qWasmGlobal:")) {
    int frame = (int)strtol(strchr(pkt, ':') + 1, &end, 10), index = *end == ';' ? (int)strtol(end + 1, NULL, 10) : -1;
    unsigned value = 0;
    int known = 0;
    look_at(*end == ';' ? thread_named(end + 1) : chosen);
    if (frame >= 0 && frame < nframes && pkt[5] == 'L') { known = frame + 1 < nlocals && locals[frame + 1] == index && frames[frame].base; value = frames[frame].base; }
    else if (frame >= 0 && frame < nframes) { known = index == (nlocals ? locals[0] : 0); value = frame && frames[frame].base ? frames[frame].base : (unsigned)regs.sp; }
    if (known) { *hex(rep, &value, 4) = 0; put(rep, 8); } else say("E03");
  }
  else if (is("qWasmStackValue:")) say("E03");
  else if (is("qXfer:libraries:read::")) {
    static char list[4400];
    unsigned long from = strtoul(pkt + 22, &end, 16), n = *end == ',' ? strtoul(end + 1, NULL, 16) : 0;
    size_t all = (size_t)snprintf(list, sizeof list, "<library-list><library name=\"%s\"><section address=\"0x%llx\"/></library></library-list>", path, (unsigned long long)OBJECT);
    if (from > all) from = all;
    if (n > all - from) n = all - from;
    if (n > MOST) n = MOST;
    rep[0] = from + n < all ? 'm' : 'l';
    memcpy(rep + 1, list + from, n);
    put(rep, n + 1);
  }
  else if (is("vFile:")) {
    // (The program's file and no other, to read.)
    char name[4096];
    const char *what = pkt + 6;
    if (!strncmp(what, "open:", 5) || !strncmp(what, "size:", 5)) {
      name[unhex(name, what + 5, sizeof name - 1)] = 0;
      if (strcmp(name, path)) say("F-1,2");
      else if (what[0] == 's') say("F%llx", (unsigned long long)size);
      else say("F%x", (unsigned)module);
    } else if (!strncmp(what, "pread:", 6)) {
      unsigned long fd = strtoul(what + 6, &end, 16), n = *end == ',' ? strtoul(end + 1, &end, 16) : 0, at = *end == ',' ? strtoul(end + 1, NULL, 16) : 0;
      ssize_t r = fd == (unsigned long)module ? pread(module, rep + 16, n > MOST ? MOST : n, (off_t)at) : -1;
      if (r < 0) say("F-1,9");
      else { int head = sprintf(rep, "F%zx;", (size_t)r); memmove(rep + head, rep + 16, (size_t)r); put(rep, (size_t)head + (size_t)r); }
    } else if (!strncmp(what, "close:", 6)) say("F0");
    else say("");
  }
  else if (pkt[0] == 'D') {
    for (int i = 0; i < BREAKS; i++) if (breaks[i].addr) clear(&breaks[i]);
    if (child > 0) ptrace(PTRACE_DETACH, child, 0, 0);
    say("OK");
    child = 0;
    leave(0);
  }
  else if (pkt[0] == 'k') {
    // (The program first: a debugger may have gone without waiting for the answer.)
    if (child > 0 && !attached) { kill(child, SIGKILL); waitpid(child, NULL, 0); child = 0; }
    say("X%02x", rsp_from_signal(SIGKILL));
    leave(0);
  }
  // (Ours: for each frame qWasmCallStack gives, a number that is that frame's as long as it is there, less for a deeper one:
  // where it is in memory's stack, and among those at one place (functions with no frame of their own) how many are outside
  // it. A debugger that numbers frames from the outermost would mistake them where the engine shows only the innermost.)
  else if (is("qOSSysFrames")) {
    look_at(thread_named(pkt));
    int n = nframes ? nframes : 1;
    if (n > (int)(sizeof rep - 1) / 16) n = (int)(sizeof rep - 1) / 16;
    char *to = rep;
    for (int i = 0; i < n; i++) {
      // (The outermost, whose bases are not known, are above all that are.)
      int out = 0;
      while (out < 255 && i + out + 1 < nframes && frames[i + out + 1].base == frames[i].base) out++;
      uint64_t at = ((nframes && frames[i].base ? (uint64_t)frames[i].base : 1ULL << 32) << 8) - (unsigned)out;
      to = hex(to, &at, 8);
    }
    put(rep, (size_t)(to - rep));
  }
  // (Ours: how many stop points the program has, in hex. None: no breakpoint and no step.)
  else if (is("qOSSysStopPoints")) say("%x", stops.count);
  else say(""); // (Not known here.)
}

int main(int argc, char **argv) {
  posix_spawn_file_actions_t to;
  posix_spawnattr_t as;
  sigset_t chld, none, pipe_;
  struct sigaction sa;
  struct stat st;
  int pipes[2] = { -1, -1 }, error;
  char first[4096] = "";
  if (argc < 3 || (!strcmp(argv[2], "--attach") && argc < 4)) { fputs("usage: debugserver [host:]port|-|--fd=N program [argument...]\n       debugserver [host:]port|-|--fd=N --attach pid [file]\n", stderr); return 2; }
  if (!strcmp(argv[2], "--attach")) {
    // (Its program: the file named, or what its first argument finds.)
    char name[64];
    int f;
    attached = 1; child = atoi(argv[3]);
    snprintf(name, sizeof name, "/proc/%d/cmdline", (int)child);
    if (child <= 0 || (kill(child, 0) < 0 && errno == ESRCH)) { fprintf(stderr, "debugserver: there is no process %s\n", argv[3]); return 1; }
    if (argc < 5 && (f = open(name, O_RDONLY | O_CLOEXEC)) >= 0) { if (read(f, first, sizeof first - 1) < 0) first[0] = 0; close(f); }
    argv[2] = argc > 4 ? argv[4] : first;
    if (!*argv[2]) { fprintf(stderr, "debugserver: which program process %s runs is not known: name its file\n", argv[3]); return 1; }
  }
  path = locate(argv[2]);
  if (!path || (module = open(path, O_RDONLY | O_CLOEXEC)) < 0 || fstat(module, &st) < 0) { fprintf(stderr, "debugserver: %s: %s\n", argv[2], strerror(errno ? errno : ENOENT)); return 127; }
  size = st.st_size;
  read_module();
  signal(SIGPIPE, SIG_IGN);
  posix_spawn_file_actions_init(&to);
  if (!strncmp(argv[1], "--fd=", 5)) {
    // (The terminal's interrupt is the program's to stop for, which the debugger is then told: it must not end this one.)
    in = out = atoi(argv[1] + 5);
    signal(SIGINT, SIG_IGN);
    own_interrupt = 1;
  } else if (!strcmp(argv[1], "-")) {
    if (!attached && pipe2(pipes, O_CLOEXEC) < 0) { perror("debugserver: pipe"); return 1; }
    posix_spawn_file_actions_addopen(&to, 0, "/dev/null", O_RDONLY, 0);
    posix_spawn_file_actions_adddup2(&to, pipes[1], 1);
    posix_spawn_file_actions_adddup2(&to, pipes[1], 2);
    if (tcgetattr(0, &cooked) == 0) { struct termios t = cooked; cfmakeraw(&t); raw = tcsetattr(0, TCSANOW, &t) == 0; }
  } else {
    struct sockaddr_in at = { .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
    char *colon = strrchr(argv[1], ':');
    int one = 1, s = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (colon) { *colon = 0; if (strcmp(argv[1], "localhost") && inet_pton(AF_INET, argv[1], &at.sin_addr) != 1) { fprintf(stderr, "debugserver: %s: not an address\n", argv[1]); return 2; } }
    at.sin_port = htons((uint16_t)atoi(colon ? colon + 1 : argv[1]));
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    if (s < 0 || bind(s, (struct sockaddr *)&at, sizeof at) < 0 || listen(s, 1) < 0) { perror("debugserver: listen"); return 1; }
    fprintf(stderr, "debugserver: listening on port %d\n", ntohs(at.sin_port));
    if ((in = out = accept4(s, NULL, NULL, SOCK_CLOEXEC)) < 0) { perror("debugserver: accept"); return 1; }
    close(s);
  }
  // (SIGCHLD is caught and kept back: only the wait for the program or the debugger, in `run`, lets it in.)
  memset(&sa, 0, sizeof sa);
  sa.sa_handler = child_changed;
  sigaction(SIGCHLD, &sa, NULL);
  sigemptyset(&chld); sigaddset(&chld, SIGCHLD);
  sigprocmask(SIG_BLOCK, &chld, NULL);
  if (attached) {
    // (Its first stop: SIGSTOP's, wherever it was.)
    pid_t it = child;
    child = 0;
    if (ptrace(PTRACE_ATTACH, it, 0, 0) < 0) { fprintf(stderr, "debugserver: %d: %s%s\n", (int)it, strerror(errno), errno == EPERM ? " (attaching takes the grant ossys:kernel/attach, a program started after it was granted, and one that has not said no)"
      : errno == EAGAIN ? " (it did not answer in five seconds: a program hears at its next system call, or in a loop; one built for debugging has no checks in its loops unless a debugger started it)" : ""); leave(1); }
    child = it;
    if (waitpid(child, &status, __WALL) != child || !WIFSTOPPED(status)) { fputs("debugserver: the program could not be traced\n", stderr); leave(1); }
    // (Its threads' stacks are wanted at the stops after this one too.)
    if (threaded) ptrace(PTRACE_SETOPTIONS, child, 0, PTRACE_O_OSSYS_STACKS);
    look(); at(NULL);
    while (get() >= 0) serve();
    leave(0);
  }
  if (ptrace(PTRACE_OSSYS_SPAWN, 0, 0, PTRACE_O_OSSYS_STOPS) < 0) { perror("debugserver: ptrace"); leave(1); }
  // (The program has neither: no signal kept back, and SIGPIPE as it comes.)
  sigemptyset(&none); sigemptyset(&pipe_); sigaddset(&pipe_, SIGPIPE);
  if (own_interrupt) sigaddset(&pipe_, SIGINT);
  posix_spawnattr_init(&as);
  posix_spawnattr_setsigmask(&as, &none); posix_spawnattr_setsigdefault(&as, &pipe_);
  posix_spawnattr_setflags(&as, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
  if ((error = posix_spawn(&child, path, &to, &as, argv + 2, environ))) { child = 0; fprintf(stderr, "debugserver: %s: %s\n", path, strerror(error)); leave(127); }
  if (pipes[0] >= 0) { close(pipes[1]); feed = pipes[0]; }
  // (Its first stop: exec's, before anything of it has run.)
  if (waitpid(child, &status, __WALL) != child || !WIFSTOPPED(status)) { fputs("debugserver: the program could not be traced\n", stderr); leave(1); }
  look(); at(NULL);
  while (get() >= 0) serve();
  leave(0);
}
