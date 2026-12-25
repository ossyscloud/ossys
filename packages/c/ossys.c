/* The runtime under ossys/abi.h (see ossys.h): the wire format, the memory replies are kept
   in, lookup and bind, and starting a program by its path. */
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include "ossys/abi.h"

__attribute__((import_module("ossys"), import_name("call")))
int __ossys_call(unsigned method, unsigned handle, const void *args, unsigned len);
__attribute__((import_module("ossys"), import_name("reply_size")))
unsigned __ossys_reply_size(void);
__attribute__((import_module("ossys"), import_name("reply_read")))
void __ossys_reply_read(void *out);
__attribute__((import_module("ossys"), import_name("fd_handle")))
int __ossys_fd_handle(int fd);

/* The kernel core is handle 0, and its methods have fixed numbers. */
enum { CORE = 0, CORE_LOOKUP = 1, CORE_BIND = 2, CORE_CLOSE = 3 };
static const char *const STATUS[] = { "ok", "bad-handle", "revoked", "no-such-method", "wrong-type", "bad-message", "too-large", "fault", "signalled" };
enum { SIGNALLED = 8 };

static void *must(void *p) {
  if (!p) { fputs("ossys: out of memory\n", stderr); abort(); }
  return p;
}

/* ---- What replies are kept in: blocks, all let go together ----------------------------- */
/* (All of this file's state is a thread's own: a program with threads may call from any of them.) */
struct block { struct block *next; };
static _Thread_local struct block *blocks;

void *ossys_alloc(size_t size) {
  struct block *b = must(calloc(1, sizeof *b + (size ? size : 1)));
  b->next = blocks;
  blocks = b;
  return b + 1;
}

void ossys_release(void) {
  while (blocks) { struct block *next = blocks->next; free(blocks); blocks = next; }
}

/* ---- The message being written ------------------------------------------------------------ */
static _Thread_local uint8_t *out;
static _Thread_local uint32_t used, room;

static uint8_t *more(uint32_t n) {
  if (used + n > room) {
    room = (used + n) * 2 + 256;
    out = must(realloc(out, room));
  }
  used += n;
  return out + used - n;
}
void ossys_w_reset(void) { used = 0; }
void ossys_w_u8(uint8_t v) { *more(1) = v; }
void ossys_w_u16(uint16_t v) { memcpy(more(2), &v, 2); }
void ossys_w_u32(uint32_t v) { memcpy(more(4), &v, 4); }
void ossys_w_u64(uint64_t v) { memcpy(more(8), &v, 8); }
void ossys_w_f32(float v) { memcpy(more(4), &v, 4); }
void ossys_w_f64(double v) { memcpy(more(8), &v, 8); }
void ossys_w_bytes(const void *data, uint32_t len) { ossys_w_u32(len); if (len) memcpy(more(len), data, len); }
void ossys_w_string(const char *text) { ossys_w_bytes(text ? text : "", text ? (uint32_t)strlen(text) : 0); }

/* ---- The reply being read ---------------------------------------------------------------- */
static _Thread_local uint8_t *reply;
static _Thread_local uint32_t at, size, held;
static _Thread_local bool bad;
static _Thread_local char failure[160];

const char *ossys_error(void) { return failure; }

/* Calls noted to be made together (ossys_together_begin), and their answers. */
struct noted { uint32_t method; ossys_handle handle; uint8_t *args; uint32_t len; };
static _Thread_local enum { APART, NOTING, ANSWERING } together;
static _Thread_local struct noted *noted;
static _Thread_local uint32_t noted_len, noted_room, answering;
static _Thread_local ossys_kernel_answer_list_t answers;
/* What is being read: the reply to the last call, or one of the answers. */
static _Thread_local const uint8_t *reading;

static int failed(int status, const uint8_t *message, uint32_t len) {
  snprintf(failure, sizeof failure, "%s%s%.*s", status > 0 && status < 8 ? STATUS[status] : "fault", len ? ": " : "", (int)len, (const char *)message);
  return status;
}

/*
 * Route b: a call whose wait the kernel cut short because the process is being frozen answers
 * "signalled", with how long it had waited (u32, milliseconds). The freeze is taken at a system call that does
 * nothing, which answers the same way, and once the process carries on (thawed, or the freeze given up) the call is
 * made again from the same arguments, its timeout (if ossys_timed named where it is) less the time already waited.
 * The kernel answers so only to a program that exports this function. Python's and QuickJS's runtimes can do the same.
 */
static _Thread_local uint32_t timed;

void ossys_timed(uint32_t from_end) { timed = from_end; }

__attribute__((noinline, cold, export_name("__ossys_call_signalled"))) void __ossys_call_signalled(void) {
  uint32_t waited = 0;
  if (size >= 4) memcpy(&waited, reply, 4);
  /* (Nothing of the cut-short call is left in memory: a program at rest is then the same at each freeze.) */
  memset(reply, 0, size);
  if (timed >= 4 && timed <= used) {
    int32_t t;
    memcpy(&t, out + used - timed, 4);
    if (t > 0) { t = (uint32_t)t > waited ? t - (int32_t)waited : 0; memcpy(out + used - timed, &t, 4); }
  }
  sched_yield();
}
#define signalled __ossys_call_signalled

int ossys_call(uint32_t method, ossys_handle handle) {
  /* (The kernel core's own three, by which methods are found and handles let go, are always made at once.) */
  bool core = handle == CORE && method <= CORE_CLOSE;
  if (together == NOTING && !core) {
    if (noted_len == noted_room) noted = must(realloc(noted, (noted_room = noted_room * 2 + 16) * sizeof *noted));
    uint8_t *args = must(malloc(used ? used : 1));
    memcpy(args, out, used);
    noted[noted_len++] = (struct noted){ method, handle, args, used };
    snprintf(failure, sizeof failure, "noted: not made yet");
    return -1;
  }
  if (together == ANSWERING && !core) {
    bad = answering >= answers.len;
    if (bad) return failed(7, (const uint8_t *)"no such answer", 14);
    const ossys_kernel_answer_t *a = &answers.items[answering++];
    reading = a->payload.data;
    size = a->payload.len;
    at = 0;
    return a->status == 0 ? 0 : failed(a->status, reading, size);
  }
  int status;
  for (;;) {
    status = __ossys_call(method, handle, out, used);
    size = __ossys_reply_size();
    if (size + 1 > held) { held = size + 1; reply = must(realloc(reply, held)); }
    __ossys_reply_read(reply);
    if (status != SIGNALLED) break;
    signalled();
  }
  if (!core) timed = 0;
  reading = reply;
  at = 0;
  bad = false;
  /* A call that was not made answers with a message. */
  return status == 0 ? 0 : failed(status, reply, size);
}

static const uint8_t *take(uint32_t n) {
  static const uint8_t zeros[8];
  if (bad || n > size - at) {
    if (!bad) snprintf(failure, sizeof failure, "bad-message: the reply is too short");
    bad = true;
    return n <= sizeof zeros ? zeros : NULL;
  }
  at += n;
  return reading + at - n;
}
bool ossys_r_ok(void) { return !bad; }
uint8_t ossys_r_u8(void) { return *take(1); }
uint16_t ossys_r_u16(void) { uint16_t v; memcpy(&v, take(2), 2); return v; }
uint32_t ossys_r_u32(void) { uint32_t v; memcpy(&v, take(4), 4); return v; }
uint64_t ossys_r_u64(void) { uint64_t v; memcpy(&v, take(8), 8); return v; }
float ossys_r_f32(void) { float v; memcpy(&v, take(4), 4); return v; }
double ossys_r_f64(void) { double v; memcpy(&v, take(8), 8); return v; }
uint32_t ossys_r_count(void) {
  uint32_t n = ossys_r_u32();
  if (n > size - at) { take(UINT32_MAX); return 0; }
  return n;
}
ossys_bytes ossys_r_bytes(void) {
  uint32_t n = ossys_r_u32();
  const uint8_t *from = n ? take(n) : NULL;
  if (!from) return (ossys_bytes){ (const uint8_t *)"", 0 };
  /* (One more byte, a zero, so that a string is also a C string.) */
  uint8_t *copy = ossys_alloc(n + 1);
  memcpy(copy, from, n);
  return (ossys_bytes){ copy, n };
}
uint32_t ossys_r_bytes_to(void *to, uint32_t room) {
  uint32_t n = ossys_r_u32();
  const uint8_t *from = n && n <= room ? take(n) : NULL;
  if (n > room) { if (!bad) snprintf(failure, sizeof failure, "bad-message: more bytes than room for them"); bad = true; }
  if (!from) return 0;
  memcpy(to, from, n);
  return n;
}
const char *ossys_r_string(void) { return (const char *)ossys_r_bytes().data; }

/* ---- Lookup, bind, drop --------------------------------------------------------------------- */
static int core_u32(uint32_t method, uint32_t *value) {
  if (ossys_call(method, CORE) != 0) return -1;
  /* result<u32, error> */
  if (ossys_r_u8() != 0) { snprintf(failure, sizeof failure, "%s", ossys_kernel_error_name((ossys_kernel_error_t)ossys_r_u8())); return -1; }
  *value = ossys_r_u32();
  return ossys_r_ok() ? 0 : -1;
}

int ossys_lookup(const char *name, ossys_handle *handle) {
  ossys_w_reset();
  ossys_w_string(name);
  return core_u32(CORE_LOOKUP, handle);
}

uint32_t ossys_bind(const char *interface, const char *method) {
  uint32_t id = 0;
  ossys_w_reset();
  ossys_w_string(interface);
  ossys_w_string(method);
  return core_u32(CORE_BIND, &id) == 0 ? id : 0;
}

void ossys_drop(ossys_handle handle) {
  if (!handle) return;
  ossys_w_reset();
  ossys_w_u32(handle);
  ossys_call(CORE_CLOSE, CORE);
}

int ossys_fd_handle(int fd) { return __ossys_fd_handle(fd); }

/* ---- Calls made together -------------------------------------------------------------------- */
void ossys_together_begin(void) {
  ossys_together_end();
  together = NOTING;
}

/* The noted calls as the kernel wants them (they are let go: what follows reads answers). */
static ossys_kernel_call_list_t noted_calls(void) {
  ossys_kernel_call_t *calls = ossys_alloc(noted_len * sizeof *calls);
  for (uint32_t i = 0; i < noted_len; i++) {
    uint8_t *args = ossys_alloc(noted[i].len);
    memcpy(args, noted[i].args, noted[i].len);
    free(noted[i].args);
    calls[i] = (ossys_kernel_call_t){ noted[i].method, noted[i].handle, { args, noted[i].len } };
  }
  uint32_t n = noted_len;
  noted_len = 0;
  together = APART;
  answers = (ossys_kernel_answer_list_t){ NULL, 0 };
  answering = 0;
  return (ossys_kernel_call_list_t){ calls, n };
}

int ossys_together_send(void) {
  if (together != NOTING) return -1;
  ossys_kernel_call_list_t calls = noted_calls();
  int r = calls.len == 0 ? 0 : ossys_kernel_core_all(CORE, calls, &answers);
  together = ANSWERING;
  return r == 0 && answers.len == calls.len ? 0 : -1;
}

int ossys_first_send(int32_t timeout_ms) {
  if (together != NOTING) return -1;
  ossys_kernel_call_list_t calls = noted_calls();
  ossys_kernel_answer_option_t first = { false, { 0, 0, { NULL, 0 } } };
  int r = ossys_kernel_core_first(CORE, calls, timeout_ms, &first, NULL);
  together = ANSWERING;
  if (r != 0 || !first.some) return -1;
  ossys_kernel_answer_t *one = ossys_alloc(sizeof *one);
  *one = first.value;
  answers = (ossys_kernel_answer_list_t){ one, 1 };
  return (int)one->index;
}

void ossys_together_end(void) {
  for (uint32_t i = 0; i < noted_len; i++) free(noted[i].args);
  noted_len = 0;
  together = APART;
}

/* ---- Starting a program ------------------------------------------------------------------- */
int ossys_start(const char *const argv[], const char *cwd, bool new_session, ossys_handle *child) {
  static ossys_handle fs, procs;
  ossys_handle root, stdio[3] = { 0, 0, 0 }, made = 0;
  ossys_fs_errno_t problem;
  ossys_kernel_error_t why;
  char path[256];
  uint32_t argc = 0;
  while (argv[argc]) argc++;
  if (argc == 0 || (!fs && ossys_lookup(OSSYS_FS_FILESWITCH, &fs) != 0) || (!procs && ossys_lookup(OSSYS_KERNEL_PROCESS, &procs) != 0)) return -1;
  if (ossys_fs_fileswitch_root(fs, &root, &problem) != 0) return -1;
  for (int i = 0; i < 3; i++) {
    if (ossys_fs_descriptor_open_at(root, "dev/null", i == 0 ? OSSYS_FS_OPEN_FLAGS_READ : OSSYS_FS_OPEN_FLAGS_WRITE, 0, &stdio[i], &problem) == 0) continue;
    for (int j = 0; j < i; j++) ossys_drop(stdio[j]);
    ossys_drop(root);
    return -1;
  }
  ossys_drop(root);
  snprintf(path, sizeof path, "%s%s", strchr(argv[0], '/') ? "" : "/bin/", argv[0]);
  /* (The descriptors move to the program, started or not.) */
  int r = ossys_kernel_process_start(procs, path, (ossys_string_list_t){ (const char **)argv, argc }, (ossys_string_string_tuple_list_option_t){ false, { NULL, 0 } },
                                     cwd ? cwd : "/home", (ossys_handle_list_t){ stdio, 3 }, (ossys_kernel_preopen_list_t){ NULL, 0 },
                                     new_session ? OSSYS_KERNEL_START_OPTIONS_NEW_SESSION : 0, &made, &why);
  if (r == 1) snprintf(failure, sizeof failure, "%s", ossys_kernel_error_name(why));
  if (r != 0) return -1;
  if (child) *child = made; else ossys_drop(made);
  return 0;
}
