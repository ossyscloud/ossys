// webgpu.h for OSSys: compute, by the browser's own WebGPU (ADR 0167). Written for OSSys (BSD-3-Clause).
//
// The device belongs to a helper worker of the process (packages/personalities/src/webgpu.ts and webgpu-serve.ts say
// why, and what the ring between them is). Here a call becomes words in that ring, which lies in this program's own
// memory: objects are numbers there and structs with a count of references here, a command encoder is a growing list
// of words that goes into the ring when it is submitted, and what WebGPU answers by a promise is a future whose
// answer the helper writes into it and wakes us for. Any thread may call anything.
//
// What there is: compute (instance, adapter, device, buffers read back by mapping, WGSL shaders, compute pipelines
// with the layout the shader implies, bind groups of buffers, compute passes, copies). gen.py writes the rest of
// webgpu.h's functions: the references, the labels (which do nothing once an object is made), and for what there is
// not, functions that say so by name and end the program.
#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <time.h>
#include <unistd.h>
#include <webgpu/ossys.h>
#include <webgpu/webgpu.h>

#include "ossys_webgpu.h"

__attribute__((import_module("ossys"), import_name("webgpu"))) int __ossys_webgpu(int op, void *ring, unsigned words);

/** (musl has no header for the futex call's numbers.) */
#define FUTEX_WAIT 0

// ---- The ring (the numbers are webgpu.ts's) ----

enum { HEAD = 0, TAIL = 1, BELL = 2, SEEN = 3, EVENTS = 4, LANGUAGE = 5, ERROR = 16, LOST = 280, RING = 544, RING_WORDS = 1 << 16 };
enum { EVENT_STATE = 0, EVENT_DEVICE = 1, EVENT_KIND = 2, EVENT_LENGTH = 3, EVENT_TEXT = 4, EVENT_MOST = 1024 };
enum { OP_PAD, OP_ADAPTER, OP_DEVICE, OP_BUFFER, OP_WRITE, OP_WRITE_FROM, OP_SHADER, OP_PIPELINE, OP_LAYOUT_OF, OP_BIND_GROUP, OP_SUBMIT, OP_READ, OP_WORK_DONE, OP_DESTROY, OP_RELEASE, OP_INDIRECT, OP_TIMES, OP_TIMES_READ };
enum { DO_PASS = 1, DO_PIPELINE, DO_BIND, DO_DISPATCH, DO_END, DO_COPY, DO_CLEAR, DO_FINISH };
/** Data up to this many bytes goes in the ring; more is read from where it lies, and waited for. */
#define INLINE_BYTES 4096
/** The helper has not looked at its bell for so long: it is taken for dead. */
#define DEAD_MS 30000
/** The largest buffer and binding said to be allowed: sums of sizes in a 32-bit program must not go past its 4 GB. */
#define MOST_BUFFER (UINT64_C(1) << 31)

static _Atomic uint32_t *ring;
static int refused = 1;  // -errno: why there is no helper; 1: not asked yet
static pthread_mutex_t ring_lock = PTHREAD_MUTEX_INITIALIZER, list_lock = PTHREAD_MUTEX_INITIALIZER, ask_lock = PTHREAD_MUTEX_INITIALIZER;
static atomic_bool gone;  // the helper has been found to be there no longer

// ---- Where the time goes (webgpu/ossys.h): nothing but a look at `times` where it was not asked for ----

static struct ossysWebGPUTimes *times;
static enum ossysWebGPUStage stage;
static double since;
static double now_exactly(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return (double)t.tv_sec * 1e3 + (double)t.tv_nsec / 1e6; }
static void turn_to(enum ossysWebGPUStage next) {
  double now = now_exactly();
  times->stage[stage] += now - since;
  since = now;
  stage = next;
}
#define TURN_TO(next) do { if (__builtin_expect(times != NULL, 0)) turn_to(next); } while (0)
/** A command is being made: what came before was the program's own. */
#define ENCODING() do { if (__builtin_expect(times != NULL, 0) && stage != OSSYS_WEBGPU_ENCODING && stage != OSSYS_WEBGPU_HANDING) turn_to(OSSYS_WEBGPU_ENCODING); } while (0)
static bool put(int op, const uint32_t *head, unsigned n, const void *data, unsigned bytes, int when);
static void time_it(void) {
  const char *want = getenv("OSSYS_WEBGPU_TIMES");
  struct ossysWebGPUTimes *t;
  if (!want || *want != '1' || !(t = aligned_alloc(16, (sizeof *t + 15) & ~(size_t)15))) return;
  memset(t, 0, sizeof *t);
  if (!put(OP_TIMES, (uint32_t[]){(uint32_t)(uintptr_t)t}, 1, NULL, 0, 2)) return;
  since = now_exactly();
  times = t;
}
void ossysWebGPUTimesStage(enum ossysWebGPUStage next) { TURN_TO(next); }

/** Asks for the helper, once. */
static bool connected(void) {
  pthread_mutex_lock(&ask_lock);
  if (refused == 1) {
    refused = __ossys_webgpu(0, NULL, 0);
    if (refused == 0) {
      _Atomic uint32_t *r = aligned_alloc(16, (RING + RING_WORDS) * 4);
      if (!r) refused = -ENOMEM;
      else {
        memset((void *)r, 0, RING * 4);
        refused = __ossys_webgpu(1, (void *)r, RING_WORDS);
        if (refused == 0) { ring = r; time_it(); }
      }
    }
  }
  int r = refused;
  pthread_mutex_unlock(&ask_lock);
  return r == 0;
}

const char *ossysWebGPUWhy(void) {
  if (connected()) {
    // (A child this program forked, or the program brought back from a suspended session, has the memory and no helper.)
    if (__ossys_webgpu(0, (void *)ring, 0) != 0) return "the helper that had the graphics card for this program is not there any more (the program was forked, or suspended)";
    return NULL;
  }
  switch (-refused) {
    case EPERM: return "programs may not use the graphics card for computing: the tick for it in Configure > System is off";
    case EACCES: return "this program is confined, and confined programs may not use the graphics card for computing";
    case ENOTSUP: return "this browser has no WebGPU here (or not in this place: it wants an https: address)";
    case ECANCELED: return "OSSYS_WEBGPU=0 in the program's environment says not to use it";
    case ENOMEM: return "there is not enough memory";
    case EIO: return "the helper that would have the graphics card for this program did not start";
    default: return "a child that a program made by fork has no WebGPU: only the program itself";
  }
}

static void bell(void) {
  atomic_fetch_add(&ring[BELL], 1);
  __builtin_wasm_memory_atomic_notify((int *)&ring[BELL], 1);
}

static uint64_t now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (uint64_t)t.tv_sec * 1000 + (uint64_t)t.tv_nsec / 1000000;
}

/** Waits until `word` is no longer `was`, or `ms` have passed. (By the futex call, so that signals are taken as in any other wait.) */
static void wait_word(_Atomic uint32_t *word, uint32_t was, uint64_t ms) {
  struct timespec t = {.tv_sec = (time_t)(ms / 1000), .tv_nsec = (long)(ms % 1000) * 1000000};
  syscall(SYS_futex, word, FUTEX_WAIT, was, &t, NULL, 0);
}

/** Whether the helper is there and alive: `since` is the caller's, 0 at first. It is rung each time it is asked. */
static bool alive(uint64_t *since, uint32_t *seen) {
  if (atomic_load(&gone)) return false;
  if (__ossys_webgpu(0, (void *)ring, 0) != 0) { atomic_store(&gone, true); return false; }
  uint32_t s = atomic_load(&ring[SEEN]);
  if (*since == 0 || s != *seen) { *since = now_ms(); *seen = s; }
  else if (now_ms() - *since > DEAD_MS) { atomic_store(&gone, true); return false; }
  bell();
  return true;
}

/** Waits until the helper has taken the ring up to `mark`. */
static bool taken(uint32_t mark) {
  uint64_t since = 0;
  uint32_t seen = 0;
  for (;;) {
    uint32_t head = atomic_load(&ring[HEAD]);
    if ((int32_t)(head - mark) >= 0) return true;
    wait_word(&ring[HEAD], head, 1000);
    if (atomic_load(&ring[HEAD]) == head && !alive(&since, &seen)) return false;
  }
}

enum { LATER, NOW, TAKEN };  // the helper wakes for it with the next that wants it; at once; at once, and it is waited for

/** A command into the ring, whole: `n` words of `head` and then `bytes` of `data`. */
static bool put(int op, const uint32_t *head, unsigned n, const void *data, unsigned bytes, int when) {
  if (!ring || atomic_load(&gone)) return false;
  ENCODING();
  unsigned words = 1 + n + (bytes + 3) / 4;
  static uint32_t rung;  // where the tail was at the last bell
  if (words > RING_WORDS / 4) {
    // Too long for the ring: it is read from a copy.
    uint32_t *copy = malloc(words * 4);
    if (!copy) return false;
    copy[0] = (uint32_t)op | words << 8;
    copy[words - 1] = 0;
    memcpy(copy + 1, head, n * 4);
    if (bytes) memcpy(copy + 1 + n, data, bytes);
    bool ok = put(OP_INDIRECT, (uint32_t[]){(uint32_t)(uintptr_t)copy, words}, 2, NULL, 0, TAKEN);
    free(copy);
    return ok;
  }
  pthread_mutex_lock(&ring_lock);
  uint32_t tail = atomic_load(&ring[TAIL]), at = tail & (RING_WORDS - 1), pad = at + words > RING_WORDS ? RING_WORDS - at : 0;
  if (tail + pad + words - atomic_load(&ring[HEAD]) > RING_WORDS) {
    bell();
    TURN_TO(OSSYS_WEBGPU_HANDING);
    bool room = taken(tail + pad + words - RING_WORDS);
    TURN_TO(OSSYS_WEBGPU_ENCODING);
    if (!room) { pthread_mutex_unlock(&ring_lock); return false; }
  }
  uint32_t *w = (uint32_t *)&ring[RING];
  if (pad) { w[at] = OP_PAD | pad << 8; tail += pad; at = 0; }
  w[at] = (uint32_t)op | words << 8;
  if (n) memcpy(w + at + 1, head, n * 4);
  if (bytes) { w[at + words - 1] = 0; memcpy(w + at + 1 + n, data, bytes); }
  tail += words;
  atomic_store(&ring[TAIL], tail);
  if (when != LATER || tail - rung > RING_WORDS / 4) { rung = tail; bell(); }
  pthread_mutex_unlock(&ring_lock);
  if (when != TAKEN) return true;
  TURN_TO(OSSYS_WEBGPU_HANDING);
  bool ok = taken(tail);
  TURN_TO(OSSYS_WEBGPU_ENCODING);
  return ok;
}

// ---- Lists of words, for commands of no set length ----

struct words { uint32_t *w; unsigned n, room; };
static void add(struct words *l, const uint32_t *from, unsigned n) {
  if (l->n + n > l->room) {
    l->room = l->room ? l->room * 2 : 64;
    while (l->room < l->n + n) l->room *= 2;
    l->w = realloc(l->w, l->room * 4);
    if (!l->w) { fputs("webgpu: there is not enough memory\n", stderr); abort(); }
  }
  if (n) memcpy(l->w + l->n, from, n * 4);
  l->n += n;
}
#define ADD(l, ...) add(l, (uint32_t[]){__VA_ARGS__}, sizeof((uint32_t[]){__VA_ARGS__}) / 4)
#define WIDE(v) (uint32_t)(v), (uint32_t)((uint64_t)(v) >> 32)
#define ADDRESS(p) (uint32_t)(uintptr_t)(p)
static void add_text(struct words *l, WGPUStringView s) {
  size_t n = !s.data ? 0 : s.length == WGPU_STRLEN ? strlen(s.data) : s.length;
  if (n > 1 << 16) n = 1 << 16;
  ADD(l, (uint32_t)n);
  unsigned words = (unsigned)(n + 3) / 4, at = l->n;
  for (unsigned i = 0; i < words; i++) ADD(l, 0);
  if (n) memcpy(l->w + at, s.data, n);
}
bool ossysWebGPUTimesRead(struct ossysWebGPUTimes *out, char *shaders, size_t room, bool apart) {
  if (!times) return false;
  enum ossysWebGPUStage was = stage;
  turn_to(was);
  char none[4];
  if (!shaders) { shaders = none; room = sizeof none; }
  struct ossysWebGPUTimes *t = times;
  times = NULL;     // (the reading itself is not timed)
  bool ok = put(OP_TIMES_READ, (uint32_t[]){(uint32_t)(uintptr_t)shaders, (uint32_t)room, apart}, 3, NULL, 0, TAKEN);
  *out = *t;
  memset(t, 0, sizeof *t);
  times = t;
  stage = was;
  since = now_exactly();
  return ok;
}
static bool send(int op, struct words *l, int when) {
  bool ok = put(op, l->w, l->n, NULL, 0, when);
  free(l->w);
  return ok;
}

// ---- Objects ----

enum kind { INSTANCE, ADAPTER, DEVICE, QUEUE, BUFFER, SHADER, PIPELINE, LAYOUT, GROUP, ENCODER, PASS, COMMANDS };
/** What every object begins with. `parent` is kept until this one goes: a device's children keep the device. */
struct object { atomic_uint refs; enum kind kind; uint32_t id; struct object *parent; };

/** What the helper says of an adapter or a device (webgpu.ts, ABOUT). */
struct about { uint32_t limits[32][2]; uint32_t features, flags, subgroup_min, subgroup_max; struct { uint32_t length; char text[124]; } texts[5]; };

struct WGPUInstanceImpl { struct object o; };
struct WGPUAdapterImpl { struct object o; struct about about; };
struct WGPUDeviceImpl { struct object o; struct about about; WGPUDeviceLostCallbackInfo lost; WGPUUncapturedErrorCallbackInfo error; bool told; atomic_uint sent, done; struct WGPUDeviceImpl *next; };
struct WGPUQueueImpl { struct object o; };
struct WGPUBufferImpl { struct object o; uint64_t size; WGPUBufferUsage usage; char *map; size_t map_room, map_offset, map_size; atomic_int map_state; atomic_uint used; };
struct WGPUShaderModuleImpl { struct object o; };
#define GROUPS 8
struct WGPUComputePipelineImpl { struct object o; WGPUBindGroupLayout layouts[GROUPS]; };
struct WGPUBindGroupLayoutImpl { struct object o; };
struct WGPUBindGroupImpl { struct object o; unsigned n; struct object *buffers[]; };
/** An encoder's commands so far, and the objects they name, which are kept until they have been sent. */
struct WGPUCommandEncoderImpl { struct object o; struct words words; struct object **kept; unsigned n, room; };
struct WGPUComputePassEncoderImpl { struct object o; };
struct WGPUCommandBufferImpl { struct object o; struct words words; struct object **kept; unsigned n; };

static WGPUDevice devices;
static atomic_uint numbers;

static void *make(size_t size, enum kind kind, void *parent) {
  struct object *o = calloc(1, size);
  if (!o) { fputs("webgpu: there is not enough memory\n", stderr); abort(); }
  atomic_init(&o->refs, 1);
  o->kind = kind;
  while ((o->id = atomic_fetch_add(&numbers, 1) + 1) == 0) {}
  if ((o->parent = parent)) ossys_wgpu_add_ref(parent);
  return o;
}
void ossys_wgpu_add_ref(void *object) { if (object) atomic_fetch_add(&((struct object *)object)->refs, 1); }
static void let_go(struct object **kept, unsigned n) {
  for (unsigned i = 0; i < n; i++) ossys_wgpu_release(kept[i]);
  free(kept);
}
void ossys_wgpu_release(void *object) {
  struct object *o = object;
  if (!o || atomic_fetch_sub(&o->refs, 1) != 1) return;
  struct object *parent = o->parent;
  switch (o->kind) {
    case INSTANCE: case QUEUE: case PASS: break;
    case ENCODER: { WGPUCommandEncoder e = object; free(e->words.w); let_go(e->kept, e->n); break; }
    case COMMANDS: { WGPUCommandBuffer c = object; free(c->words.w); let_go(c->kept, c->n); break; }
    case DEVICE:
      pthread_mutex_lock(&list_lock);
      for (WGPUDevice *d = &devices; *d; d = &(*d)->next) if (*d == object) { *d = (*d)->next; break; }
      pthread_mutex_unlock(&list_lock);
      put(OP_RELEASE, &o->id, 1, NULL, 0, NOW);
      break;
    default: put(OP_RELEASE, &o->id, 1, NULL, 0, LATER);
  }
  if (o->kind == BUFFER) free(((WGPUBuffer)object)->map);
  if (o->kind == PIPELINE) for (int i = 0; i < GROUPS; i++) ossys_wgpu_release(((WGPUComputePipeline)object)->layouts[i]);
  if (o->kind == GROUP) for (unsigned i = 0; i < ((WGPUBindGroup)object)->n; i++) ossys_wgpu_release(((WGPUBindGroup)object)->buffers[i]);
  free(o);
  ossys_wgpu_release(parent);
}

void ossys_wgpu_missing(const char *name) {
  fprintf(stderr, "webgpu: %s is not provided: OSSys has WebGPU's computing, not its drawing (docs/ref/graphics.md)\n", name);
  abort();
}
static void missing(const char *what) { ossys_wgpu_missing(what); }

static WGPUStringView view(const char *s, size_t n) { return (WGPUStringView){s, n}; }

// ---- What the helper says of a device: errors nobody caught, and its loss ----

/** Calls the program's callbacks for what has come. Never with a lock held: a callback may call anything, or not come back. */
static void events(void) {
  if (!ring) return;
  static const int kinds[] = {LOST, ERROR};
  if (atomic_load(&gone)) {
    // The helper is not there: every device is lost, said once.
    for (;;) {
      pthread_mutex_lock(&list_lock);
      WGPUDevice d = devices;
      while (d && d->told) d = d->next;
      if (d) { d->told = true; ossys_wgpu_add_ref(d); }
      pthread_mutex_unlock(&list_lock);
      if (!d) return;
      static const char why[] = "the helper that had the graphics card for this program is not there any more, or has stopped answering";
      if (d->lost.callback) d->lost.callback(&d, WGPUDeviceLostReason_Unknown, view(why, sizeof why - 1), d->lost.userdata1, d->lost.userdata2);
      ossys_wgpu_release(d);
    }
  }
  for (int i = 0; i < 2; i++) {
    _Atomic uint32_t *e = &ring[kinds[i]];
    if (atomic_load(&e[EVENT_STATE]) != 1) continue;
    char text[EVENT_MOST];
    pthread_mutex_lock(&list_lock);
    if (atomic_load(&e[EVENT_STATE]) != 1) { pthread_mutex_unlock(&list_lock); continue; }
    uint32_t id = e[EVENT_DEVICE], kind = e[EVENT_KIND], n = e[EVENT_LENGTH];
    if (n > sizeof text) n = sizeof text;
    memcpy(text, (void *)&e[EVENT_TEXT], n);
    WGPUDevice d = devices;
    while (d && d->o.id != id) d = d->next;
    if (d) ossys_wgpu_add_ref(d);
    bool first = d && !d->told;
    if (d && kinds[i] == LOST) d->told = true;
    atomic_store(&e[EVENT_STATE], 0);
    pthread_mutex_unlock(&list_lock);
    if (d && kinds[i] == LOST) { if (first && d->lost.callback) d->lost.callback(&d, (WGPUDeviceLostReason)kind, view(text, n), d->lost.userdata1, d->lost.userdata2); }
    else if (d && d->error.callback) d->error.callback(&d, (WGPUErrorType)kind, view(text, n), d->error.userdata1, d->error.userdata2);
    else if (kinds[i] == ERROR) fprintf(stderr, "webgpu: %.*s\n", (int)n, text);
    ossys_wgpu_release(d);
  }
}

// ---- Futures ----

/** The helper's answer (webgpu.ts, ANSWER). */
struct answer { _Atomic uint32_t done; uint32_t status, value, length; char text[240]; };
enum what { GET_ADAPTER, GET_DEVICE, MAP, WORK };
struct future {
  struct answer answer;
  uint64_t id;
  enum what what;
  WGPUCallbackMode mode;
  union { WGPURequestAdapterCallback adapter; WGPURequestDeviceCallback device; WGPUBufferMapCallback map; WGPUQueueWorkDoneCallback work; } call;
  void *one, *two;
  struct object *object;  // the adapter or device asked for, the buffer mapped
  WGPUDevice device;      // (MAP and WORK) once it is answered, the submissions of this device up to
  uint32_t upto;          // this one have been worked through (`worked`)
  struct future *next;
};
static struct future *futures;
static uint64_t future_numbers;

static struct future *future(enum what what, WGPUCallbackMode mode, void *one, void *two, struct object *object) {
  struct future *f = calloc(1, sizeof *f);
  if (!f) { fputs("webgpu: there is not enough memory\n", stderr); abort(); }
  f->what = what; f->mode = mode; f->one = one; f->two = two; f->object = object;
  pthread_mutex_lock(&list_lock);
  f->id = ++future_numbers;
  f->next = futures;
  futures = f;
  pthread_mutex_unlock(&list_lock);
  return f;
}
static void answer_here(struct future *f, uint32_t status, const char *text) {
  f->answer.status = status;
  f->answer.length = (uint32_t)strlen(text);
  if (f->answer.length > sizeof f->answer.text) f->answer.length = sizeof f->answer.text;
  memcpy(f->answer.text, text, f->answer.length);
  atomic_store(&f->answer.done, 1);
}
static const char no_helper[] = "the helper that had the graphics card for this program is not there any more, or has stopped answering";
/** Sent, or answered at once if there is nobody to send it to. (Every kind of request ends badly with the status 3.) */
static WGPUFuture asked(struct future *f, bool sent) {
  WGPUFuture r = {f->id};
  if (!sent) answer_here(f, 3, no_helper);
  return r;
}

/** Takes the future `id` off the list if its answer has come (0: any whose callback may be called now). */
static struct future *finished(uint64_t id, bool processing) {
  struct future *found = NULL;
  pthread_mutex_lock(&list_lock);
  for (struct future **f = &futures; *f; f = &(*f)->next) {
    if (!atomic_load(&(*f)->answer.done)) continue;
    if (id ? (*f)->id != id : (*f)->mode == WGPUCallbackMode_WaitAnyOnly || (!processing && (*f)->mode != WGPUCallbackMode_AllowSpontaneous)) continue;
    found = *f;
    *f = found->next;
    break;
  }
  pthread_mutex_unlock(&list_lock);
  return found;
}
static bool pending(uint64_t id) {
  bool r = false;
  pthread_mutex_lock(&list_lock);
  for (struct future *f = futures; f; f = f->next) if (f->id == id) r = true;
  pthread_mutex_unlock(&list_lock);
  return r;
}
// Learning that the card has finished costs a browser some milliseconds (Chrome's GPU process looks every one or two), and a round
// trip to the helper besides; llama.cpp asks before each of a graph's inputs is written. So the submissions of a device are
// counted, and it is not asked again about those known to be done: `done` is the last known, by an answer to OnSubmittedWorkDone
// or by the mapping of a buffer that a submission used (a queue works in order, so all before it are done too). What was only
// written since is not waited for: a write is in its place before whatever comes after it.
static pthread_mutex_t submit_lock = PTHREAD_MUTEX_INITIALIZER;
static void worked(WGPUDevice d, uint32_t upto) {
  uint32_t was = atomic_load(&d->done);
  while ((int32_t)(upto - was) > 0 && !atomic_compare_exchange_weak(&d->done, &was, upto)) {}
}
static void complete(struct future *f) {
  WGPUStringView text = view(f->answer.text, f->answer.length);
  bool ok = f->answer.status == 1;
  if (f->device) {
    if (ok) worked(f->device, f->upto);
    ossys_wgpu_release(f->device);
  }
  switch (f->what) {
    case GET_ADAPTER:
      if (ok) {
        // (Kept so that the sums a 32-bit program makes of sizes stay inside its 4 GB.)
        uint32_t (*l)[2] = ((WGPUAdapter)f->object)->about.limits;
        uint64_t binding = l[15][0] | (uint64_t)l[15][1] << 32, buffer = l[19][0] | (uint64_t)l[19][1] << 32;
        if (binding >= MOST_BUFFER) { l[15][0] = (uint32_t)MOST_BUFFER - 4; l[15][1] = 0; }
        if (buffer > MOST_BUFFER) { l[19][0] = (uint32_t)MOST_BUFFER; l[19][1] = 0; }
      }
      if (f->call.adapter) f->call.adapter((WGPURequestAdapterStatus)f->answer.status, ok ? (WGPUAdapter)f->object : NULL, text, f->one, f->two);
      if (!ok || !f->call.adapter) ossys_wgpu_release(f->object);
      break;
    case GET_DEVICE:
      if (!ok) ((WGPUDevice)f->object)->told = true;
      if (f->call.device) f->call.device((WGPURequestDeviceStatus)f->answer.status, ok ? (WGPUDevice)f->object : NULL, text, f->one, f->two);
      if (!ok || !f->call.device) ossys_wgpu_release(f->object);
      break;
    case MAP:
      atomic_store(&((WGPUBuffer)f->object)->map_state, ok ? WGPUBufferMapState_Mapped : WGPUBufferMapState_Unmapped);
      if (f->call.map) f->call.map((WGPUMapAsyncStatus)f->answer.status, text, f->one, f->two);
      ossys_wgpu_release(f->object);
      break;
    case WORK:
      if (f->call.work) f->call.work((WGPUQueueWorkDoneStatus)f->answer.status, text, f->one, f->two);
      break;
  }
  free(f);
}
/** With no helper nothing more is coming: what has not been answered has failed. */
static void fail_all(void) {
  pthread_mutex_lock(&list_lock);
  for (struct future *f = futures; f; f = f->next) if (!atomic_load(&f->answer.done)) answer_here(f, 3, no_helper);
  pthread_mutex_unlock(&list_lock);
}

WGPUWaitStatus wgpuInstanceWaitAny(WGPUInstance instance, size_t count, WGPUFutureWaitInfo *infos, uint64_t timeout) {
  (void)instance;
  uint64_t start = now_ms(), since = 0;
  uint32_t seen = 0;
  if (count == 0) return WGPUWaitStatus_Success;
  TURN_TO(OSSYS_WEBGPU_WAITING);
  for (;;) {
    uint32_t was = atomic_load(&ring[EVENTS]);
    events();
    bool any = false;
    for (size_t i = 0; i < count; i++) {
      struct future *f = finished(infos[i].future.id, false);
      if (f) complete(f);
      // (One that is not on the list was completed before.)
      if (f || !pending(infos[i].future.id)) { infos[i].completed = true; any = true; }
    }
    for (struct future *f; (f = finished(0, false));) complete(f);
    if (any) { TURN_TO(OSSYS_WEBGPU_BETWEEN); return WGPUWaitStatus_Success; }
    uint64_t gone_by = now_ms() - start, left = timeout == UINT64_MAX ? UINT64_MAX : timeout / 1000000 > gone_by ? timeout / 1000000 - gone_by : 0;
    if (left == 0) { TURN_TO(OSSYS_WEBGPU_BETWEEN); return WGPUWaitStatus_TimedOut; }
    wait_word(&ring[EVENTS], was, left < 1000 ? left : 1000);
    if (atomic_load(&ring[EVENTS]) == was && !alive(&since, &seen)) fail_all();
  }
}
void wgpuInstanceProcessEvents(WGPUInstance instance) {
  (void)instance;
  events();
  for (struct future *f; (f = finished(0, true));) complete(f);
}

// ---- Instance and adapter ----

WGPUInstance wgpuCreateInstance(WGPUInstanceDescriptor const *descriptor) {
  if (descriptor) for (size_t i = 0; i < descriptor->requiredFeatureCount; i++) if (!wgpuHasInstanceFeature(descriptor->requiredFeatures[i])) return NULL;
  return ossysWebGPUWhy() ? NULL : make(sizeof(struct WGPUInstanceImpl), INSTANCE, NULL);
}
WGPUBool wgpuHasInstanceFeature(WGPUInstanceFeatureName feature) { return feature == WGPUInstanceFeatureName_TimedWaitAny; }
void wgpuGetInstanceFeatures(WGPUSupportedInstanceFeatures *features) {
  static const WGPUInstanceFeatureName all[] = {WGPUInstanceFeatureName_TimedWaitAny};
  *features = (WGPUSupportedInstanceFeatures){1, all};
}
void wgpuSupportedInstanceFeaturesFreeMembers(WGPUSupportedInstanceFeatures features) { (void)features; }
WGPUStatus wgpuGetInstanceLimits(WGPUInstanceLimits *limits) { limits->timedWaitAnyMaxCount = SIZE_MAX; return WGPUStatus_Success; }
WGPUBool wgpuInstanceHasWGSLLanguageFeature(WGPUInstance instance, WGPUWGSLLanguageFeatureName feature) {
  (void)instance;
  return feature >= 1 && feature <= 31 && (atomic_load(&ring[LANGUAGE]) >> (feature - 1) & 1);
}
/** A list of the numbers of the bits set in `bits`, from 1, which is the caller's to free. */
static size_t list_bits(uint32_t bits, void const **to) {
  uint32_t *l = calloc(32, 4);
  size_t n = 0;
  for (unsigned i = 0; l && i < 32; i++) if (bits >> i & 1) l[n++] = i + 1;
  *to = l;
  return n;
}
void wgpuInstanceGetWGSLLanguageFeatures(WGPUInstance instance, WGPUSupportedWGSLLanguageFeatures *features) {
  (void)instance;
  features->featureCount = list_bits(atomic_load(&ring[LANGUAGE]), (void const **)&features->features);
}
void wgpuSupportedWGSLLanguageFeaturesFreeMembers(WGPUSupportedWGSLLanguageFeatures features) { free((void *)features.features); }

WGPUFuture wgpuInstanceRequestAdapter(WGPUInstance instance, WGPURequestAdapterOptions const *options, WGPURequestAdapterCallbackInfo info) {
  WGPUAdapter a = make(sizeof *a, ADAPTER, instance);
  struct future *f = future(GET_ADAPTER, info.mode, info.userdata1, info.userdata2, &a->o);
  f->call.adapter = info.callback;
  // A program that says nothing of power is here to compute: the faster card of two. A card imitated in software is refused, but for tests.
  const char *software = getenv("OSSYS_WEBGPU_SOFTWARE");
  // (OSSYS_WEBGPU_POWER=low, from whoever started it: the computer is on battery. The browser may do as it likes.)
  const char *power = getenv("OSSYS_WEBGPU_POWER");
  uint32_t flags = (options && options->powerPreference == WGPUPowerPreference_LowPower) || (power && !strcmp(power, "low")) ? 1 : 2;
  if (software && *software == '1') flags |= 4;
  if (options && options->forceFallbackAdapter) flags |= 8;
  WGPUFuture r = {f->id};
  return put(OP_ADAPTER, (uint32_t[]){a->o.id, ADDRESS(&f->answer), ADDRESS(&a->about), flags}, 4, NULL, 0, NOW) ? r : asked(f, false);
}

#define LIMITS(X) X(maxTextureDimension1D) X(maxTextureDimension2D) X(maxTextureDimension3D) X(maxTextureArrayLayers) X(maxBindGroups) X(maxBindGroupsPlusVertexBuffers) \
  X(maxBindingsPerBindGroup) X(maxDynamicUniformBuffersPerPipelineLayout) X(maxDynamicStorageBuffersPerPipelineLayout) X(maxSampledTexturesPerShaderStage) X(maxSamplersPerShaderStage) \
  X(maxStorageBuffersPerShaderStage) X(maxStorageTexturesPerShaderStage) X(maxUniformBuffersPerShaderStage) X(maxUniformBufferBindingSize) X(maxStorageBufferBindingSize) \
  X(minUniformBufferOffsetAlignment) X(minStorageBufferOffsetAlignment) X(maxVertexBuffers) X(maxBufferSize) X(maxVertexAttributes) X(maxVertexBufferArrayStride) \
  X(maxInterStageShaderVariables) X(maxColorAttachments) X(maxColorAttachmentBytesPerSample) X(maxComputeWorkgroupStorageSize) X(maxComputeInvocationsPerWorkgroup) \
  X(maxComputeWorkgroupSizeX) X(maxComputeWorkgroupSizeY) X(maxComputeWorkgroupSizeZ) X(maxComputeWorkgroupsPerDimension) X(maxImmediateSize)
#define ONE(name) +1
_Static_assert(LIMITS(ONE) == 32 && sizeof(struct about) == 228 * 4 && sizeof(struct answer) == 64 * 4, "webgpu.ts has the same sizes");

static WGPUStatus limits_of(struct about *about, WGPULimits *limits) {
  int i = 0;
#define TAKE(name) limits->name = (__typeof__(limits->name))(about->limits[i][0] | (uint64_t)about->limits[i][1] << 32), i++;
  LIMITS(TAKE)
  return WGPUStatus_Success;
}
WGPUStatus wgpuAdapterGetLimits(WGPUAdapter adapter, WGPULimits *limits) { return limits_of(&adapter->about, limits); }
WGPUStatus wgpuDeviceGetLimits(WGPUDevice device, WGPULimits *limits) { return limits_of(&device->about, limits); }
WGPUBool wgpuAdapterHasFeature(WGPUAdapter adapter, WGPUFeatureName feature) { return feature >= 1 && feature <= 31 && (adapter->about.features >> (feature - 1) & 1); }
WGPUBool wgpuDeviceHasFeature(WGPUDevice device, WGPUFeatureName feature) { return feature >= 1 && feature <= 31 && (device->about.features >> (feature - 1) & 1); }
void wgpuAdapterGetFeatures(WGPUAdapter adapter, WGPUSupportedFeatures *features) { features->featureCount = list_bits(adapter->about.features, (void const **)&features->features); }
void wgpuDeviceGetFeatures(WGPUDevice device, WGPUSupportedFeatures *features) { features->featureCount = list_bits(device->about.features, (void const **)&features->features); }
void wgpuSupportedFeaturesFreeMembers(WGPUSupportedFeatures features) { free((void *)features.features); }
/** The info's texts are the program's to free: one block, which the first points to. */
static WGPUStatus info_of(struct about *about, WGPUAdapterInfo *info) {
  size_t all = 1;
  for (int i = 0; i < 4; i++) all += about->texts[i].length;
  char *text = calloc(1, all);
  if (!text) return WGPUStatus_Error;
  WGPUStringView *to[] = {&info->vendor, &info->architecture, &info->device, &info->description};
  for (int i = 0; i < 4; i++) {
    memcpy(text, about->texts[i].text, about->texts[i].length);
    *to[i] = view(text, about->texts[i].length);
    text += about->texts[i].length;
  }
  info->backendType = WGPUBackendType_WebGPU;
  info->adapterType = about->flags & 1 ? WGPUAdapterType_CPU : WGPUAdapterType_Unknown;
  info->vendorID = info->deviceID = 0;
  info->subgroupMinSize = about->subgroup_min;
  info->subgroupMaxSize = about->subgroup_max;
  return WGPUStatus_Success;
}
WGPUStatus wgpuAdapterGetInfo(WGPUAdapter adapter, WGPUAdapterInfo *info) { return info_of(&adapter->about, info); }
WGPUStatus wgpuDeviceGetAdapterInfo(WGPUDevice device, WGPUAdapterInfo *info) { return info_of(&((WGPUAdapter)device->o.parent)->about, info); }
size_t ossysWebGPUBrowser(WGPUAdapter adapter, char *text, size_t room) {
  size_t n = adapter->about.texts[4].length;
  if (room) snprintf(text, room, "%.*s", (int)n, adapter->about.texts[4].text);
  return n;
}
void wgpuAdapterInfoFreeMembers(WGPUAdapterInfo info) { free((void *)info.vendor.data); }

// ---- Device, queue, buffers ----

WGPUFuture wgpuAdapterRequestDevice(WGPUAdapter adapter, WGPUDeviceDescriptor const *descriptor, WGPURequestDeviceCallbackInfo info) {
  WGPUDevice d = make(sizeof *d, DEVICE, adapter);
  struct future *f = future(GET_DEVICE, info.mode, info.userdata1, info.userdata2, &d->o);
  f->call.device = info.callback;
  WGPUFuture r = {f->id};
  uint32_t features = 0;
  if (descriptor) {
    d->lost = descriptor->deviceLostCallbackInfo;
    d->error = descriptor->uncapturedErrorCallbackInfo;
    for (size_t i = 0; i < descriptor->requiredFeatureCount; i++) {
      WGPUFeatureName n = descriptor->requiredFeatures[i];
      if (!wgpuAdapterHasFeature(adapter, n)) {
        char text[80];
        snprintf(text, sizeof text, "the graphics card, or the browser, has not the feature %u", (unsigned)n);
        d->told = true;
        answer_here(f, WGPURequestDeviceStatus_Error, text);
        return r;
      }
      features |= UINT32_C(1) << (n - 1);
    }
  }
  pthread_mutex_lock(&list_lock);
  d->next = devices;
  devices = d;
  pthread_mutex_unlock(&list_lock);
  struct words l = {0};
  ADD(&l, adapter->o.id, d->o.id, ADDRESS(&f->answer), ADDRESS(&d->about), features);
  add_text(&l, descriptor ? descriptor->label : view(NULL, 0));
  unsigned count = l.n, n = 0, i = 0;
  ADD(&l, 0);
  if (descriptor && descriptor->requiredLimits) {
#define ASK(name) { uint64_t v = descriptor->requiredLimits->name, none = sizeof descriptor->requiredLimits->name == 8 ? WGPU_LIMIT_U64_UNDEFINED : WGPU_LIMIT_U32_UNDEFINED; if (v != none) { ADD(&l, i, WIDE(v)); n++; } i++; }
    LIMITS(ASK)
  }
  l.w[count] = n;
  return send(OP_DEVICE, &l, NOW) ? r : asked(f, false);
}
void wgpuDeviceDestroy(WGPUDevice device) { put(OP_DESTROY, &device->o.id, 1, NULL, 0, NOW); }
WGPUQueue wgpuDeviceGetQueue(WGPUDevice device) { return make(sizeof(struct WGPUQueueImpl), QUEUE, device); }

WGPUBuffer wgpuDeviceCreateBuffer(WGPUDevice device, WGPUBufferDescriptor const *descriptor) {
  if (descriptor->mappedAtCreation) missing("wgpuDeviceCreateBuffer with mappedAtCreation");
  WGPUBuffer b = make(sizeof *b, BUFFER, device);
  b->size = descriptor->size;
  b->usage = descriptor->usage;
  atomic_init(&b->map_state, WGPUBufferMapState_Unmapped);
  struct words l = {0};
  ADD(&l, device->o.id, b->o.id, (uint32_t)descriptor->usage, WIDE(descriptor->size));
  add_text(&l, descriptor->label);
  send(OP_BUFFER, &l, NOW);
  return b;
}
void wgpuBufferDestroy(WGPUBuffer buffer) { put(OP_DESTROY, &buffer->o.id, 1, NULL, 0, LATER); wgpuBufferUnmap(buffer); }
uint64_t wgpuBufferGetSize(WGPUBuffer buffer) { return buffer->size; }
WGPUBufferUsage wgpuBufferGetUsage(WGPUBuffer buffer) { return buffer->usage; }
WGPUBufferMapState wgpuBufferGetMapState(WGPUBuffer buffer) { return (WGPUBufferMapState)atomic_load(&buffer->map_state); }

// A buffer mapped for reading is copied into this program's memory by the helper, which gives it back to the GPU at
// once: what the program reads is the copy, kept with the buffer for the next time.
WGPUFuture wgpuBufferMapAsync(WGPUBuffer buffer, WGPUMapMode mode, size_t offset, size_t size, WGPUBufferMapCallbackInfo info) {
  if (mode != WGPUMapMode_Read) missing("wgpuBufferMapAsync for writing");
  if (size == WGPU_WHOLE_MAP_SIZE) size = buffer->size > offset ? (size_t)(buffer->size - offset) : 0;
  ossys_wgpu_add_ref(buffer);
  struct future *f = future(MAP, info.mode, info.userdata1, info.userdata2, &buffer->o);
  f->call.map = info.callback;
  WGPUFuture r = {f->id};
  int unmapped = WGPUBufferMapState_Unmapped;
  if (!atomic_compare_exchange_strong(&buffer->map_state, &unmapped, WGPUBufferMapState_Pending)) {
    // (Its state stays what the other mapping makes of it.)
    ossys_wgpu_release(buffer);
    f->object = make(sizeof *buffer, BUFFER, NULL);
    answer_here(f, WGPUMapAsyncStatus_Error, "the buffer is mapped already, or about to be");
    return r;
  }
  if (size > buffer->map_room || !buffer->map) {
    free(buffer->map);
    buffer->map_room = size;
    if (!(buffer->map = malloc(size ? size : 1))) { buffer->map_room = 0; answer_here(f, WGPUMapAsyncStatus_Error, "there is not enough memory for the program's copy of the buffer"); return r; }
  }
  buffer->map_offset = offset;
  buffer->map_size = size;
  ossys_wgpu_add_ref(f->device = (WGPUDevice)buffer->o.parent);
  f->upto = atomic_load(&buffer->used);
  return put(OP_READ, (uint32_t[]){buffer->o.id, WIDE(offset), (uint32_t)size, ADDRESS(buffer->map), ADDRESS(&f->answer)}, 6, NULL, 0, NOW) ? r : asked(f, false);
}
void const *wgpuBufferGetConstMappedRange(WGPUBuffer buffer, size_t offset, size_t size) {
  if (atomic_load(&buffer->map_state) != WGPUBufferMapState_Mapped || offset < buffer->map_offset) return NULL;
  size_t at = offset - buffer->map_offset;
  if (at > buffer->map_size || (size != WGPU_WHOLE_MAP_SIZE && size > buffer->map_size - at)) return NULL;
  return buffer->map + at;
}
/** (For writing there is none: a buffer is mapped to be read.) */
void *wgpuBufferGetMappedRange(WGPUBuffer buffer, size_t offset, size_t size) { (void)buffer; (void)offset; (void)size; return NULL; }
WGPUStatus wgpuBufferReadMappedRange(WGPUBuffer buffer, size_t offset, void *data, size_t size) {
  void const *from = wgpuBufferGetConstMappedRange(buffer, offset, size);
  if (!from || size == WGPU_WHOLE_MAP_SIZE) return WGPUStatus_Error;
  memcpy(data, from, size);
  return WGPUStatus_Success;
}
void wgpuBufferUnmap(WGPUBuffer buffer) {
  int mapped = WGPUBufferMapState_Mapped;
  atomic_compare_exchange_strong(&buffer->map_state, &mapped, WGPUBufferMapState_Unmapped);
}

void wgpuQueueWriteBuffer(WGPUQueue queue, WGPUBuffer buffer, uint64_t offset, void const *data, size_t size) {
  uint32_t device = queue->o.parent->id;
  if (size == 0) return;
  if (size <= INLINE_BYTES) put(OP_WRITE, (uint32_t[]){device, buffer->o.id, WIDE(offset), (uint32_t)size}, 5, data, (unsigned)size, LATER);
  // (The data is the program's again when this returns, so it is waited for.)
  else { put(OP_WRITE_FROM, (uint32_t[]){device, buffer->o.id, WIDE(offset), ADDRESS(data), (uint32_t)size}, 6, NULL, 0, TAKEN); events(); }
}
WGPUFuture wgpuQueueOnSubmittedWorkDone(WGPUQueue queue, WGPUQueueWorkDoneCallbackInfo info) {
  struct future *f = future(WORK, info.mode, info.userdata1, info.userdata2, NULL);
  f->call.work = info.callback;
  WGPUFuture r = {f->id};
  WGPUDevice d = (WGPUDevice)queue->o.parent;
  uint32_t sent = atomic_load(&d->sent);
  if (atomic_load(&d->done) == sent && !atomic_load(&gone)) { answer_here(f, WGPUQueueWorkDoneStatus_Success, ""); return r; }
  ossys_wgpu_add_ref(f->device = d);
  f->upto = sent;
  return put(OP_WORK_DONE, (uint32_t[]){queue->o.parent->id, ADDRESS(&f->answer)}, 2, NULL, 0, NOW) ? r : asked(f, false);
}
void wgpuQueueSubmit(WGPUQueue queue, size_t count, WGPUCommandBuffer const *commands) {
  struct words l = {0};
  ADD(&l, queue->o.parent->id);
  for (size_t i = 0; i < count; i++) add(&l, commands[i]->words.w, commands[i]->words.n);
  // (Counted once it is in the ring, and in the ring's order.)
  WGPUDevice d = (WGPUDevice)queue->o.parent;
  pthread_mutex_lock(&submit_lock);
  send(OP_SUBMIT, &l, NOW);
  uint32_t number = atomic_load(&d->sent) + 1;
  for (size_t i = 0; i < count; i++) for (unsigned k = 0; k < commands[i]->n; k++) if (commands[i]->kept[k]->kind == BUFFER) atomic_store(&((WGPUBuffer)commands[i]->kept[k])->used, number);
  atomic_store(&d->sent, number);
  pthread_mutex_unlock(&submit_lock);
  events();
}

// ---- Shaders, pipelines, bind groups ----

WGPUShaderModule wgpuDeviceCreateShaderModule(WGPUDevice device, WGPUShaderModuleDescriptor const *descriptor) {
  WGPUChainedStruct *s = descriptor->nextInChain;
  while (s && s->sType != WGPUSType_ShaderSourceWGSL) s = s->next;
  if (!s) missing("wgpuDeviceCreateShaderModule with a source that is not WGSL");
  WGPUStringView code = ((WGPUShaderSourceWGSL *)s)->code;
  WGPUShaderModule m = make(sizeof *m, SHADER, device);
  struct words l = {0};
  ADD(&l, device->o.id, m->o.id, ADDRESS(code.data), (uint32_t)(code.length == WGPU_STRLEN ? strlen(code.data) : code.length));
  add_text(&l, descriptor->label);
  send(OP_SHADER, &l, TAKEN);
  return m;
}
WGPUComputePipeline wgpuDeviceCreateComputePipeline(WGPUDevice device, WGPUComputePipelineDescriptor const *descriptor) {
  if (descriptor->layout) missing("wgpuDeviceCreateComputePipeline with a layout of its own");
  WGPUComputePipeline p = make(sizeof *p, PIPELINE, device);
  WGPUComputeState const *c = &descriptor->compute;
  struct words l = {0};
  ADD(&l, device->o.id, p->o.id, c->module->o.id);
  add_text(&l, c->entryPoint);
  ADD(&l, (uint32_t)c->constantCount);
  for (size_t i = 0; i < c->constantCount; i++) {
    uint32_t v[2];
    memcpy(v, &c->constants[i].value, 8);
    ADD(&l, v[0], v[1]);
    add_text(&l, c->constants[i].key);
  }
  add_text(&l, descriptor->label);
  send(OP_PIPELINE, &l, NOW);
  return p;
}
WGPUBindGroupLayout wgpuComputePipelineGetBindGroupLayout(WGPUComputePipeline pipeline, uint32_t index) {
  // (Asked for before every dispatch by some: made once, and kept with the pipeline.)
  static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
  if (index >= GROUPS) index = GROUPS - 1;
  pthread_mutex_lock(&lock);
  WGPUBindGroupLayout l = pipeline->layouts[index];
  if (!l) {
    l = pipeline->layouts[index] = make(sizeof *l, LAYOUT, pipeline->o.parent);
    put(OP_LAYOUT_OF, (uint32_t[]){pipeline->o.id, index, l->o.id}, 3, NULL, 0, LATER);
  }
  ossys_wgpu_add_ref(l);
  pthread_mutex_unlock(&lock);
  return l;
}
WGPUBindGroup wgpuDeviceCreateBindGroup(WGPUDevice device, WGPUBindGroupDescriptor const *descriptor) {
  unsigned n = (unsigned)descriptor->entryCount;
  WGPUBindGroup g = make(sizeof *g + n * sizeof(struct object *), GROUP, device);
  uint32_t small[4 + 6 * 16], *w = n <= 16 ? small : malloc((4 + 6 * n) * 4), *e = w + 4;
  if (!w) { fputs("webgpu: there is not enough memory\n", stderr); abort(); }
  w[0] = device->o.id; w[1] = g->o.id; w[2] = descriptor->layout->o.id; w[3] = n;
  for (unsigned i = 0; i < n; i++, e += 6) {
    WGPUBindGroupEntry const *from = &descriptor->entries[i];
    if (!from->buffer) missing("wgpuDeviceCreateBindGroup with anything but buffers");
    ossys_wgpu_add_ref(g->buffers[g->n++] = &from->buffer->o);
    memcpy(e, (uint32_t[]){from->binding, from->buffer->o.id, WIDE(from->offset), WIDE(from->size)}, 24);
  }
  put(OP_BIND_GROUP, w, 4 + 6 * n, NULL, 0, LATER);
  if (w != small) free(w);
  return g;
}

// ---- Commands ----

WGPUCommandEncoder wgpuDeviceCreateCommandEncoder(WGPUDevice device, WGPUCommandEncoderDescriptor const *descriptor) {
  (void)descriptor;
  ENCODING();
  return make(sizeof(struct WGPUCommandEncoderImpl), ENCODER, device);
}
static uint32_t keep(WGPUCommandEncoder e, void *object) {
  if (e->n == e->room) {
    e->room = e->room ? e->room * 2 : 64;
    e->kept = realloc(e->kept, e->room * sizeof *e->kept);
    if (!e->kept) { fputs("webgpu: there is not enough memory\n", stderr); abort(); }
  }
  ossys_wgpu_add_ref(e->kept[e->n++] = object);
  return ((struct object *)object)->id;
}
WGPUCommandBuffer wgpuCommandEncoderFinish(WGPUCommandEncoder encoder, WGPUCommandBufferDescriptor const *descriptor) {
  (void)descriptor;
  WGPUCommandBuffer c = make(sizeof *c, COMMANDS, encoder->o.parent);
  ADD(&encoder->words, DO_FINISH);
  c->words = encoder->words; c->kept = encoder->kept; c->n = encoder->n;
  encoder->words = (struct words){0}; encoder->kept = NULL; encoder->n = encoder->room = 0;
  return c;
}
void wgpuCommandEncoderCopyBufferToBuffer(WGPUCommandEncoder encoder, WGPUBuffer source, uint64_t at, WGPUBuffer destination, uint64_t there, uint64_t size) {
  ADD(&encoder->words, DO_COPY, keep(encoder, source), WIDE(at), keep(encoder, destination), WIDE(there), WIDE(size));
}
void wgpuCommandEncoderClearBuffer(WGPUCommandEncoder encoder, WGPUBuffer buffer, uint64_t offset, uint64_t size) {
  if (size == WGPU_WHOLE_SIZE) size = buffer->size > offset ? buffer->size - offset : 0;
  ADD(&encoder->words, DO_CLEAR, keep(encoder, buffer), WIDE(offset), WIDE(size));
}
WGPUComputePassEncoder wgpuCommandEncoderBeginComputePass(WGPUCommandEncoder encoder, WGPUComputePassDescriptor const *descriptor) {
  if (descriptor && descriptor->timestampWrites) missing("wgpuCommandEncoderBeginComputePass with timestamps");
  ADD(&encoder->words, DO_PASS);
  return make(sizeof(struct WGPUComputePassEncoderImpl), PASS, encoder);
}
#define OF(pass) ((WGPUCommandEncoder)(pass)->o.parent)
void wgpuComputePassEncoderSetPipeline(WGPUComputePassEncoder pass, WGPUComputePipeline pipeline) { ADD(&OF(pass)->words, DO_PIPELINE, keep(OF(pass), pipeline)); }
void wgpuComputePassEncoderSetBindGroup(WGPUComputePassEncoder pass, uint32_t index, WGPUBindGroup group, size_t count, uint32_t const *offsets) {
  ADD(&OF(pass)->words, DO_BIND, index, group ? keep(OF(pass), group) : 0, (uint32_t)count);
  add(&OF(pass)->words, offsets, (unsigned)count);
}
void wgpuComputePassEncoderDispatchWorkgroups(WGPUComputePassEncoder pass, uint32_t x, uint32_t y, uint32_t z) { ADD(&OF(pass)->words, DO_DISPATCH, x, y, z); }
void wgpuComputePassEncoderEnd(WGPUComputePassEncoder pass) { ADD(&OF(pass)->words, DO_END); }
