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
//                                                   not find it. It has no stop points, so no breakpoints or steps:
//                                                   it stops (the first time as it is attached to), shows its call
//                                                   stack and memory, and goes on. It is left running at the end.
//
// Addresses are lldb's for WebAssembly: the top two bits say which space (0: the program's memory; 1: its file, which
// is where code is), the next thirty which module (always 0: there is one), the low 32 an offset. A place in the code
// is the offset in the file of its instruction, which is the code section's own offset plus what DWARF counts. A
// breakpoint goes to the stop point at or after its address (a stop point is a statement's beginning, past its
// function's prologue), and a stop there is reported at the address that was asked for. A step is a statement, not an
// instruction. The one register is pc; a frame's base is the local DWARF names for it (qWasmLocal), and no other
// local can be read; the stack pointer is the one global (qWasmGlobal). A program built without -ossys-debug (or
// -g by clang in OSSys) has no stop points: it runs, stops for its signals, and shows its call stack and memory.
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

extern char **environ;
#define OBJECT (1ULL << 62)
enum { MOST = 2040, FRAMES = 4096, BREAKS = 1024 };

static int in = 0, out = 1, noack, feed = -1, module = -1, status, code_trap;
static pid_t child;
/* The program was attached to, not started here: it is left running. */
static int attached;
static char *path;        // the program's file
static unsigned code;     // where its code section's contents begin in the file
static off_t size;
static struct user_regs_struct regs;
static struct ptrace_ossys_stops stops;
static unsigned *places;  // each stop point's place
static struct ptrace_ossys_frame frames[FRAMES];
static int locals[FRAMES + 1], nframes, nlocals;
static struct { uint64_t addr; int id; } breaks[BREAKS];
static char pkt[8192], rep[8192];
static struct termios cooked;
static int raw, own_interrupt;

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

/* Where the code section's contents begin in the file (0: it is not WebAssembly, or has none). */
static unsigned code_start(void) {
  unsigned char head[8];
  for (off_t at = 8;;) {
    unsigned n = 0, shift = 0, i = 1;
    if (pread(module, head, sizeof head, at) < 2) return 0;
    for (;; shift += 7) { n |= (unsigned)(head[i] & 0x7f) << shift; if (!(head[i++] & 0x80) || i >= sizeof head) break; }
    if (head[0] == 10) return (unsigned)at + i;
    at += i + n;
  }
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

/* What the stopped program says of itself. */
static void look(void) {
  struct iovec set = { &regs, sizeof regs };
  siginfo_t info;
  memset(&regs, 0, sizeof regs); memset(&stops, 0, sizeof stops); stops.stop = -1;
  ptrace(PTRACE_GETREGSET, child, NT_PRSTATUS, &set);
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
  memset(&info, 0, sizeof info);
  ptrace(PTRACE_GETSIGINFO, child, 0, &info);
  code_trap = info.si_code;
}

/* Where it is, as the debugger counts: the address of the breakpoint it is stopped at, if one was set for this stop point. */
static uint64_t pc(void) {
  for (int i = 0; stops.stop >= 0 && i < BREAKS; i++) if (breaks[i].addr && breaks[i].id == stops.stop) return breaks[i].addr;
  return OBJECT | (code + (nframes ? frames[0].pc : (unsigned)regs.pc));
}

/* The stop's packet: its signal, the thread (the process), where, and why; or the program's end. */
static void stopped(void) {
  char where[17];
  if (WIFEXITED(status)) { child = 0; say("W%02x", WEXITSTATUS(status)); return; }
  if (WIFSIGNALED(status)) { child = 0; say("X%02x", WTERMSIG(status)); return; }
  look();
  uint64_t at = pc();
  int sig = WSTOPSIG(status) & 0x7f;
  hex(where, &at, 8);
  say("T%02xthread:%x;name:%s;thread-pcs:%llx;00:%s;reason:%s;", sig, (unsigned)child, strrchr(path, '/') ? strrchr(path, '/') + 1 : path,
    (unsigned long long)at, where, sig != SIGTRAP ? "signal" : code_trap == 1 ? "breakpoint" : "trace");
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

/* The program goes on (`request`: PTRACE_CONT or PTRACE_OSSYS_STEP, with signal `sig`) until it stops or ends; an interrupt from the debugger stops it. */
static void run(int request, int sig) {
  sigset_t none;
  sigemptyset(&none);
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
  stopped();
}

// ---- Breakpoints ------------------------------------------------------------------------------------

/* The stop point at or after `addr`, an address in the code: its number, or -1. */
static int stop_point(uint64_t addr) {
  unsigned place = (unsigned)addr - code, lo = 0, hi = stops.count;
  if (addr >> 62 != 1 || (addr >> 32 & 0x3fffffff) || (unsigned)addr < code || !places) return -1;
  while (lo < hi) { unsigned mid = (lo + hi) / 2; if (places[mid] < place) lo = mid + 1; else hi = mid; }
  return lo < stops.count ? (int)lo : -1;
}

/* Sets or clears the breakpoint asked for at `addr`: a byte of the stop points' table, set while any breakpoint is for it. */
static int mark(uint64_t addr, int on) {
  int id = stop_point(addr), spare = -1, others = 0, found = -1;
  unsigned char byte;
  if (id < 0 || child <= 0) return -1;
  for (int i = 0; i < BREAKS; i++) {
    if (!breaks[i].addr) { if (spare < 0) spare = i; }
    else if (breaks[i].addr == addr) found = i;
    else if (breaks[i].id == id) others++;
  }
  if (on && found < 0) { if (spare < 0) return -1; breaks[spare].addr = addr; breaks[spare].id = id; }
  if (!on && found >= 0) breaks[found].addr = 0;
  byte = on || others ? 1 : 0;
  return poke(stops.table + (unsigned)id, &byte, 1) == 1 ? 0 : -1;
}

// ---- The requests -----------------------------------------------------------------------------------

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
  else if (is("qfThreadInfo")) say("m%x", (unsigned)child);
  else if (is("qsThreadInfo")) say("l");
  else if (is("qC")) say("QC%x", (unsigned)child);
  else if (is("qAttached")) say("0");
  else if (is("H") || (pkt[0] == 'T' && child > 0)) say("OK");
  else if (is("?") || is("qThreadStopInfo")) { if (child > 0) stopped(); else say("W00"); }
  else if (is("qRegisterInfo")) {
    if (!strcmp(pkt, "qRegisterInfo0")) say("name:pc;alt-name:pc;bitsize:64;offset:0;encoding:uint;format:hex;set:General Purpose Registers;gcc:16;dwarf:16;generic:pc;");
    else say("E45");
  }
  else if (pkt[0] == 'g' || is("p0")) { uint64_t at = pc(); *hex(rep, &at, 8) = 0; put(rep, 16); }
  else if (is("vCont?")) say("vCont;c;C;s;S");
  else if (is("vCont;") || pkt[0] == 'c' || pkt[0] == 'C' || pkt[0] == 's' || pkt[0] == 'S') {
    const char *how = pkt[0] == 'v' ? pkt + 6 : pkt;
    int sig = *how == 'C' || *how == 'S' ? (int)strtol(how + 1, NULL, 16) : 0;
    if (*how == 's' || *how == 'S') { if (stops.count) run(PTRACE_OSSYS_STEP, sig); else say("E01"); }
    else run(PTRACE_CONT, sig);
  }
  else if (pkt[0] == 'Z' || pkt[0] == 'z') {
    if (pkt[1] != '0') say("");
    else say(mark(strtoull(pkt + 3, NULL, 16), pkt[0] == 'Z') < 0 ? "E01" : "OK");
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
    // (Before anything of the program has run there is no frame: the one place it is at stands for one.)
    for (int i = 0; i < (nframes ? nframes : 1) && to + 16 < rep + sizeof rep; i++) { uint64_t at = i ? OBJECT | (code + frames[i].pc + 1) : pc(); to = hex(to, &at, 8); }
    put(rep, (size_t)(to - rep));
  }
  else if (is("qWasmLocal:") || is("qWasmGlobal:")) {
    int frame = (int)strtol(strchr(pkt, ':') + 1, &end, 10), index = *end == ';' ? (int)strtol(end + 1, NULL, 10) : -1;
    unsigned value = 0;
    int known = 0;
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
    for (int i = 0; i < BREAKS; i++) if (breaks[i].addr) mark(breaks[i].addr, 0);
    if (child > 0) ptrace(PTRACE_DETACH, child, 0, 0);
    say("OK");
    child = 0;
    leave(0);
  }
  else if (pkt[0] == 'k') leave(0);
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
    if (argc < 5 && (f = open(name, O_RDONLY | O_CLOEXEC)) >= 0) { if (read(f, first, sizeof first - 1) < 0) first[0] = 0; close(f); }
    argv[2] = argc > 4 ? argv[4] : first;
  }
  path = locate(argv[2]);
  if (!path || (module = open(path, O_RDONLY | O_CLOEXEC)) < 0 || fstat(module, &st) < 0) { fprintf(stderr, "debugserver: %s: %s\n", argv[2], strerror(errno ? errno : ENOENT)); return 127; }
  size = st.st_size;
  code = code_start();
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
    look();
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
  look();
  while (get() >= 0) serve();
  leave(0);
}
