// libossys_offload.a: what a program built with flang -foffload=webgpu calls for its marked loops (flang-offload.cpp writes
// the calls). It opens the graphics card by WebGPU (ADR 0167), keeps the arrays that are on it, runs a region's shader there,
// or answers that the processor is to do it. docs/ref/ports.md; ADR 0195. BSD-3-Clause, as OSSys.
#include <math.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <webgpu/ossys.h>
#include <webgpu/webgpu.h>

static const char f64_wgsl[] = {
#embed "f64.wgsl"
  , 0}, exp_wgsl[] = {
#embed "exp.wgsl"
  , 0}, log_wgsl[] = {
#embed "log.wgsl"
  , 0}, pow_wgsl[] = {
#embed "pow.wgsl"
  , 0}, trig_wgsl[] = {
#embed "trig.wgsl"
  , 0}, single_wgsl[] = {
#embed "single.wgsl"
  , 0}, powi_wgsl[] = {
#embed "powi.wgsl"
  , 0};
static const char fill_wgsl[] = "@group(0) @binding(0) var<storage, read_write> B: array<u32>; @group(0) @binding(1) var<storage, read> P: array<u32>;\n"
  "@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) { let i = P[0] + g.x + g.y * 4194240u; if (i < P[1]) { B[i] = 0xffffffffu; } }";
// The C library's own tables (musl, src/math/*_data.h), which the shaders' exp, log and pow need too.
extern const struct { double head[14]; uint64_t tab[256]; } __exp_data;
extern const struct { double head[18]; double tab[512]; } __log_data;
extern const struct { double head[9]; double tab[128][4]; } __pow_log_data;

enum { TO = 1, FROM = 2, PRESENT = 4, DELETE = 8, UNCHANGED = 16, REAL = 32 };
enum { ENTER_REGION, ENTER, EXIT, UPDATE };
enum { MOST_LOOPS = 8, MOST_DIMS = 15 };
#define STORAGE (WGPUBufferUsage_Storage | WGPUBufferUsage_CopyDst | WGPUBufferUsage_CopySrc)
#define SAY(...) (fflush(stdout), fprintf(stderr, "offload: " __VA_ARGS__))

struct dim { int lo, hi, extent; ptrdiff_t step; };
struct array {
  int flags, size, dims;
  char *base, *from, *to; // its first element; the least and one past the greatest address wanted
  const char *name;
  struct dim dim[MOST_DIMS];
  WGPUBuffer buffer;
  uint64_t offset;        // where `from` is in the buffer
  bool own;               // the buffer is this call's
  void *kept;             // what the card made of it, to compare
};
struct kept { char *from, *to; WGPUBuffer buffer; int refs; };
struct region {
  const char *about;
  char at[256], name[64];
  int loops, arrays, scalars, reductions, f64, single;
  struct { char op[4], kind; } reduction[16];
  const char *wgsl[2];
  WGPUComputePipeline pipeline[2];
  WGPUBindGroupLayout layout[2];
  bool warm[2];
  uint32_t slice;
  bool said;
  unsigned flags, on_card, on_processor;
  double ms, compiled, processor_ms;
  uint64_t sent, back;
  struct region *next;
};
struct frame { struct frame *next; int count; struct array *arrays; };

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static struct { bool read, processor, card, info, compare; int single; } asked = {.single = -1};
static WGPUInstance instance;
static WGPUAdapter adapter;
static WGPUDevice device;
static WGPUQueue queue;
static WGPULimits limits;
static WGPUComputePipeline fill;
static int opened;          // 0 not tried, 1 there, -1 none
static char why[512], card[128], broken[512];
static struct region *regions;
static struct kept *keeps;
static int nkeeps, mkeeps;
static struct { WGPUBuffer buffer; uint64_t size; WGPUBufferUsage usage; } pool[32];
static uint64_t held;       // bytes in buffers

static _Thread_local struct {
  struct region *r;
  int32_t loop[MOST_LOOPS][3];
  int loops, arrays, room, scalars, reductions, dims;
  struct dim dim[MOST_DIMS];
  struct array *array;
  uint32_t (*scalar)[2];
  int scalar_room;
  void *reduction[16];
  double found[16], from;   // what the card made of the reductions, to compare; when the region began
  int kind;                 // of a data directive
  bool comparing;
  struct frame *frames;
} my;

static double ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }
static void *need(void *p) { if (!p) { SAY("out of memory\n"); exit(1); } return p; }
static WGPUStringView str(const char *s) { return (WGPUStringView){s, WGPU_STRLEN}; }
static void copy_view(char *to, size_t room, WGPUStringView m) { snprintf(to, room, "%.*s", (int)(m.length == WGPU_STRLEN ? strlen(m.data) : m.length), m.data ? m.data : ""); }

// ---- the card

static void on_adapter(WGPURequestAdapterStatus s, WGPUAdapter a, WGPUStringView m, void *x, void *y) { (void)x; (void)y; if (s == WGPURequestAdapterStatus_Success) adapter = a; else copy_view(why, sizeof why, m); }
static void on_device(WGPURequestDeviceStatus s, WGPUDevice d, WGPUStringView m, void *x, void *y) { (void)x; (void)y; if (s == WGPURequestDeviceStatus_Success) device = d; else copy_view(why, sizeof why, m); }
static void on_error(WGPUDevice const *d, WGPUErrorType t, WGPUStringView m, void *x, void *y) { (void)d; (void)t; (void)x; (void)y; if (!*broken) copy_view(broken, sizeof broken, m); }
static void on_lost(WGPUDevice const *d, WGPUDeviceLostReason r, WGPUStringView m, void *x, void *y) { (void)d; (void)x; (void)y; if (r != WGPUDeviceLostReason_Destroyed && !*broken) { snprintf(broken, sizeof broken, "the card was lost: "); copy_view(broken + strlen(broken), sizeof broken - strlen(broken), m); } }
static void on_map(WGPUMapAsyncStatus s, WGPUStringView m, void *ok, void *y) { (void)y; *(bool *)ok = s == WGPUMapAsyncStatus_Success; if (s != WGPUMapAsyncStatus_Success && !*broken) copy_view(broken, sizeof broken, m); }
static void on_done(WGPUQueueWorkDoneStatus s, WGPUStringView m, void *x, void *y) { (void)x; (void)y; if (s != WGPUQueueWorkDoneStatus_Success && !*broken) copy_view(broken, sizeof broken, m); }
static void await(WGPUFuture f) {
  WGPUFutureWaitInfo w = {.future = f};
  if (wgpuInstanceWaitAny(instance, 1, &w, UINT64_MAX) != WGPUWaitStatus_Success && !*broken) snprintf(broken, sizeof broken, "no answer from the graphics card");
}

/** The least of what one program holds among many: a buffer of the pool, or a new one. */
static WGPUBuffer take(uint64_t size, WGPUBufferUsage usage) {
  size = size < 16 ? 16 : (size + 15) & ~UINT64_C(15);
  for (int i = 0; i < 32; i++)
    if (pool[i].buffer && pool[i].size == size && pool[i].usage == usage) { WGPUBuffer b = pool[i].buffer; pool[i].buffer = NULL; return b; }
  for (int i = 0; i < 32 && held + size > OSSYS_WEBGPU_MEMORY; i++)
    if (pool[i].buffer) { held -= pool[i].size; wgpuBufferDestroy(pool[i].buffer); wgpuBufferRelease(pool[i].buffer); pool[i].buffer = NULL; }
  if (size > limits.maxBufferSize || held + size > OSSYS_WEBGPU_MEMORY) { if (!*broken) snprintf(broken, sizeof broken, "there is no room on it for %llu MB more", (unsigned long long)(size >> 20)); return NULL; }
  held += size;
  return wgpuDeviceCreateBuffer(device, &(WGPUBufferDescriptor){.label = str("offload"), .size = size, .usage = usage});
}
static void give(WGPUBuffer b) {
  if (!b) return;
  uint64_t size = wgpuBufferGetSize(b);
  static int next;
  int i = next++ % 32;
  if (pool[i].buffer) { held -= pool[i].size; wgpuBufferDestroy(pool[i].buffer); wgpuBufferRelease(pool[i].buffer); }
  pool[i].buffer = b; pool[i].size = size; pool[i].usage = wgpuBufferGetUsage(b);
}
static WGPUComputePipeline compile(const char *code) {
  WGPUShaderSourceWGSL source = {.chain = {.sType = WGPUSType_ShaderSourceWGSL}, .code = str(code)};
  WGPUShaderModule m = wgpuDeviceCreateShaderModule(device, &(WGPUShaderModuleDescriptor){.nextInChain = &source.chain, .label = str("offload")});
  WGPUComputePipeline p = wgpuDeviceCreateComputePipeline(device, &(WGPUComputePipelineDescriptor){.label = str("offload"), .compute = {.module = m, .entryPoint = str("main")}});
  wgpuShaderModuleRelease(m);
  return p;
}
/** Waits until the card has done all it was given. */
static void finish(void) { await(wgpuQueueOnSubmittedWorkDone(queue, (WGPUQueueWorkDoneCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_done})); }
/** One dispatch of `p` on `buffers`, submitted. */
static void dispatch(WGPUComputePipeline p, WGPUBindGroupLayout layout, WGPUBuffer *buffers, int count, uint32_t x, uint32_t y) {
  WGPUBindGroupEntry *e = need(calloc(count, sizeof *e));
  for (int i = 0; i < count; i++) e[i] = (WGPUBindGroupEntry){.binding = i, .buffer = buffers[i], .size = WGPU_WHOLE_SIZE};
  WGPUBindGroup g = wgpuDeviceCreateBindGroup(device, &(WGPUBindGroupDescriptor){.layout = layout, .entryCount = count, .entries = e});
  free(e);
  WGPUCommandEncoder c = wgpuDeviceCreateCommandEncoder(device, NULL);
  WGPUComputePassEncoder q = wgpuCommandEncoderBeginComputePass(c, NULL);
  wgpuComputePassEncoderSetPipeline(q, p);
  wgpuComputePassEncoderSetBindGroup(q, 0, g, 0, NULL);
  wgpuComputePassEncoderDispatchWorkgroups(q, x, y, 1);
  wgpuComputePassEncoderEnd(q);
  wgpuComputePassEncoderRelease(q);
  WGPUCommandBuffer done = wgpuCommandEncoderFinish(c, NULL);
  wgpuCommandEncoderRelease(c);
  wgpuQueueSubmit(queue, 1, &done);
  wgpuCommandBufferRelease(done);
  wgpuBindGroupRelease(g);
}
/** `size` bytes of `b` from `offset` on, for the caller to free; NULL if the card fails. */
static void *fetch(WGPUBuffer b, uint64_t offset, uint64_t size) {
  WGPUBuffer t = take(size, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst);
  if (!t) return NULL;
  WGPUCommandEncoder c = wgpuDeviceCreateCommandEncoder(device, NULL);
  wgpuCommandEncoderCopyBufferToBuffer(c, b, offset, t, 0, size);
  WGPUCommandBuffer done = wgpuCommandEncoderFinish(c, NULL);
  wgpuCommandEncoderRelease(c);
  wgpuQueueSubmit(queue, 1, &done);
  wgpuCommandBufferRelease(done);
  bool ok = false;
  await(wgpuBufferMapAsync(t, WGPUMapMode_Read, 0, size, (WGPUBufferMapCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_map, .userdata1 = &ok}));
  void *to = NULL;
  if (ok) { to = need(malloc(size)); memcpy(to, wgpuBufferGetConstMappedRange(t, 0, size), size); wgpuBufferUnmap(t); }
  give(t);
  return *broken ? free(to), NULL : to;
}

static void words(const char *list, void (*each)(const char *)) {
  char *copy = need(strdup(list)), *rest = copy, *w;
  while ((w = strtok_r(rest, ", ", &rest))) each(w);
  free(copy);
}
static void ask(const char *w) {
  if (!strcmp(w, "processor")) asked.processor = true;
  else if (!strcmp(w, "card")) asked.card = true;
  else if (!strcmp(w, "info")) asked.info = true;
  else if (!strcmp(w, "compare")) asked.compare = true;
  else if (!strcmp(w, "single")) asked.single = 1;
  else if (!strcmp(w, "exact")) asked.single = 0;
  else SAY("OSSYS_OFFLOAD=%s is not known: processor, card, info, compare, single, exact\n", w);
}
static const char *times(unsigned n) { static char t[24]; snprintf(t, sizeof t, n == 1 ? "once" : "%u times", n); return t; }
static void at_end(void) {
  for (struct region *r = regions; r; r = r->next) {
    if (r->flags) SAY("%s: worked in 32 bits, %s%s%s%s%s\n", r->at, r->flags & 1 ? "a number was too large for them" : "", r->flags & 1 && r->flags & 6 ? "; " : "", r->flags & 2 ? "a number was too small for them and became nought or lost digits" : "",
      r->flags & 2 && r->flags & 4 ? "; " : "", r->flags & 4 ? "a result was infinite or not a number" : "");
    if (!asked.info) continue;
    if (r->on_card) SAY("%s (%s): on the graphics card (%s), %s, %.1f ms; %.1f MB sent, %.1f MB back; %.0f ms of it making the shader ready%s\n", r->at, r->name, card, times(r->on_card), r->ms, r->sent / 1e6, r->back / 1e6, r->compiled,
      r->f64 ? r->said ? "; 64-bit numbers in 32 bits" : "; 64-bit numbers exact" : "");
    if (r->on_processor) SAY("%s (%s): on the processor, %s, %.1f ms\n", r->at, r->name, times(r->on_processor), r->processor_ms);
  }
}
static void read_wishes(void) {
  if (asked.read) return;
  asked.read = true;
  const char *a = getenv("OSSYS_OFFLOAD"), *o = getenv("OMP_TARGET_OFFLOAD");
  if (a) words(a, ask);
  if (o && !strcasecmp(o, "disabled")) asked.processor = true;
  if (o && !strcasecmp(o, "mandatory")) asked.card = true;
  if (asked.processor) asked.card = asked.compare = false;
  atexit(at_end);
}
static bool open_card(void) {
  if (opened) return opened > 0;
  opened = -1;
  const char *none = ossysWebGPUWhy();
  if (none) snprintf(why, sizeof why, "%s", none);
  else {
    instance = wgpuCreateInstance(&(WGPUInstanceDescriptor){.requiredFeatureCount = 1, .requiredFeatures = &(WGPUInstanceFeatureName){WGPUInstanceFeatureName_TimedWaitAny}});
    WGPURequestAdapterOptions best = {.powerPreference = WGPUPowerPreference_HighPerformance};
    if (instance) await(wgpuInstanceRequestAdapter(instance, &best, (WGPURequestAdapterCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_adapter}));
    if (adapter) {
      WGPUAdapterInfo i = {0};
      wgpuAdapterGetInfo(adapter, &i);
      copy_view(card, sizeof card, i.vendor);
      size_t n = strlen(card);
      if (i.architecture.length) { card[n++] = ' '; copy_view(card + n, sizeof card - n, i.architecture); }
      // (An imitation is had only where OSSYS_WEBGPU_SOFTWARE=1 asks for it: ossysWebGPUWhy.)
      if (i.adapterType == WGPUAdapterType_CPU) { n = strlen(card); snprintf(card + n, sizeof card - n, ", imitated in software"); }
      wgpuAdapterInfoFreeMembers(i);
      wgpuAdapterGetLimits(adapter, &limits);
      WGPUDeviceDescriptor want = {.requiredLimits = &limits, .deviceLostCallbackInfo = {.mode = WGPUCallbackMode_AllowSpontaneous, .callback = on_lost}, .uncapturedErrorCallbackInfo = {.callback = on_error}};
      await(wgpuAdapterRequestDevice(adapter, &want, (WGPURequestDeviceCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_device}));
    }
    if (device) { queue = wgpuDeviceGetQueue(device); opened = 1; }
    if (!device && !*why) snprintf(why, sizeof why, "%s", *broken ? broken : "WebGPU gives no graphics card");
  }
  if (opened < 0) {
    if (asked.card) { SAY("the graphics card was asked for, and there is none: %s\n", why); exit(1); }
    SAY("the marked loops run on the processor: %s\n", why);
  }
  return opened > 0;
}

// ---- arrays

static void measure(struct array *a) {
  ptrdiff_t step = a->size, least = 0, most = 0;
  bool empty = false;
  for (int i = 0; i < a->dims; i++) {
    struct dim *d = &a->dim[i];
    if (!d->step) d->step = step;
    step = d->step * d->extent;
    if (d->hi < d->lo) empty = true;
    ptrdiff_t p = d->lo * d->step, q = d->hi * d->step;
    least += p < q ? p : q;
    most += p < q ? q : p;
  }
  a->from = a->base + least;
  a->to = empty ? a->from : a->base + most + a->size;
}
/** Each run of the array's wanted elements that lie together: f(where, bytes). */
static void pieces(const struct array *a, void (*f)(const struct array *, char *, size_t, void *), void *with) {
  if (a->to == a->from) return;
  size_t run = a->size;
  int first = 0;
  while (first < a->dims && a->dim[first].step == (ptrdiff_t)run) {
    const struct dim *d = &a->dim[first++];
    bool whole = d->lo == 0 && d->hi == d->extent - 1;
    run *= d->hi - d->lo + 1;
    if (!whole) break;
  }
  int at[MOST_DIMS];
  char *p = a->base;
  for (int i = 0; i < a->dims; i++) { at[i] = a->dim[i].lo; p += at[i] * a->dim[i].step; }
  for (;;) {
    f(a, p, run, with);
    int i = first;
    for (; i < a->dims; i++) {
      p += a->dim[i].step;
      if (++at[i] <= a->dim[i].hi) break;
      p -= (at[i] - a->dim[i].lo) * a->dim[i].step;
      at[i] = a->dim[i].lo;
    }
    if (i == a->dims) return;
  }
}
static void put_piece(const struct array *a, char *p, size_t n, void *got) { memcpy(p, (char *)got + (p - a->from), n); }
static void send_piece(const struct array *a, char *p, size_t n, void *sent) { wgpuQueueWriteBuffer(queue, a->buffer, a->offset + (p - a->from), p, n); *(uint64_t *)sent += n; }
static void send(struct array *a, uint64_t *sent) { pieces(a, send_piece, sent); }
/** What was not sent is not-a-number (-1 in whole numbers), so that a loop which needed it shows. */
static void blank(struct array *a) {
  if (!fill) fill = compile(fill_wgsl);
  WGPUBuffer p = take(16, STORAGE);
  if (!fill || !p) return;
  uint32_t n = (a->to - a->from) / 4, range[4] = {a->offset / 4, a->offset / 4 + n}, groups = (n + 63) / 64, rows = (groups + 65534) / 65535;
  wgpuQueueWriteBuffer(queue, p, 0, range, sizeof range);
  WGPUBindGroupLayout l = wgpuComputePipelineGetBindGroupLayout(fill, 0);
  if (n) dispatch(fill, l, (WGPUBuffer[]){a->buffer, p}, 2, rows > 1 ? 65535 : groups, rows);
  wgpuBindGroupLayoutRelease(l);
  give(p);
}
static bool bring(struct array *a, uint64_t *back) {
  if (a->to == a->from) return true;
  void *got = fetch(a->buffer, a->offset, a->to - a->from);
  if (!got) return false;
  pieces(a, put_piece, got);
  *back += a->to - a->from;
  free(got);
  return true;
}
static struct kept *find(const struct array *a) {
  for (int i = 0; i < nkeeps; i++) {
    struct kept *k = &keeps[i];
    if (a->from >= k->from && a->to <= k->to) return k;
    if (a->to > k->from && a->from < k->to) { SAY("a part of %s is on the graphics card already, and another part is asked for\n", a->name); exit(1); }
  }
  return NULL;
}
static bool place(struct array *a, uint64_t *sent) {
  if ((uint64_t)(a->to - a->from) > limits.maxStorageBufferBindingSize) { snprintf(broken, sizeof broken, "%s is %u MB, and it takes %u MB", a->name, (unsigned)((a->to - a->from) >> 20), (unsigned)(limits.maxStorageBufferBindingSize >> 20)); return false; }
  a->buffer = take(a->to - a->from, STORAGE);
  a->offset = 0;
  if (!a->buffer) return false;
  // (All between its ends at once: what lies between the wanted elements does no harm in a buffer of its own.)
  if (a->flags & TO) { if (a->to > a->from) wgpuQueueWriteBuffer(queue, a->buffer, 0, a->from, a->to - a->from); *sent += a->to - a->from; } else blank(a);
  return true;
}
void ossys_offload_dimension(int lo, int hi, int extent, int step) { if (my.dims < MOST_DIMS) my.dim[my.dims++] = (struct dim){lo, hi, extent, step}; }
void ossys_offload_array(int flags, void *base, int size, const char *name) {
  if (my.arrays == my.room) my.array = need(realloc(my.array, (my.room = my.room * 2 + 8) * sizeof *my.array));
  struct array *a = &my.array[my.arrays++];
  *a = (struct array){.flags = flags, .base = base, .size = size, .name = name, .dims = my.dims};
  memcpy(a->dim, my.dim, sizeof my.dim);
  my.dims = 0;
  measure(a);
}

// ---- data directives

static void no_more(const char *at) { SAY("%s: the graphics card failed, and arrays are kept on it that the processor has no copy of: %s\n", at, broken); exit(1); }
int ossys_offload_data(int kind, int on, const char *at) {
  pthread_mutex_lock(&lock);
  read_wishes();
  on = on && !asked.processor && !asked.compare && open_card();
  my.kind = kind;
  my.arrays = my.dims = 0;
  if (kind == ENTER_REGION) { struct frame *f = need(calloc(1, sizeof *f)); f->next = my.frames; my.frames = f; }
  if (!on) pthread_mutex_unlock(&lock);
  (void)at;
  return on;
}
static void leave(struct array *a, const char *at) {
  struct kept *k = find(a);
  uint64_t bytes = 0;
  if (!k) return;
  k->refs = a->flags & DELETE ? 0 : k->refs - 1;
  if (k->refs > 0) return;
  a->buffer = k->buffer;
  a->offset = a->from - k->from;
  if (a->flags & FROM && !bring(a, &bytes)) no_more(at);
  give(k->buffer);
  *k = keeps[--nkeeps];
}
void ossys_offload_data_go(void) {
  uint64_t bytes = 0;
  for (int i = 0; i < my.arrays; i++) {
    struct array *a = &my.array[i];
    struct kept *k;
    if (my.kind == EXIT) { leave(a, "a data directive"); continue; }
    if (a->from == a->to) continue;
    k = find(a);
    if (my.kind == UPDATE) {
      if (!k) continue;
      a->buffer = k->buffer;
      a->offset = a->from - k->from;
      if (a->flags & TO) send(a, &bytes);
      if (a->flags & FROM && !bring(a, &bytes)) no_more("an update");
      continue;
    }
    if (k) { k->refs++; continue; }
    if (a->flags & PRESENT && !(a->flags & (TO | FROM))) { SAY("%s is said to be present on the graphics card, and is not\n", a->name); exit(1); }
    if (!place(a, &bytes)) { SAY("%s cannot be kept on the graphics card: %s (OSSYS_OFFLOAD=processor runs the program without it)\n", a->name, broken); exit(1); }
    if (nkeeps == mkeeps) keeps = need(realloc(keeps, (mkeeps = mkeeps * 2 + 8) * sizeof *keeps));
    keeps[nkeeps++] = (struct kept){a->from, a->to, a->buffer, 1};
  }
  if (*broken) no_more("a data directive");
  if (my.kind == ENTER_REGION) {
    my.frames->count = my.arrays;
    my.frames->arrays = need(malloc((my.arrays + 1) * sizeof(struct array)));
    memcpy(my.frames->arrays, my.array, my.arrays * sizeof(struct array));
  }
  my.arrays = 0;
  pthread_mutex_unlock(&lock);
}
void ossys_offload_data_end(void) {
  struct frame *f = my.frames;
  if (!f) return;
  my.frames = f->next;
  if (f->count) {
    pthread_mutex_lock(&lock);
    for (int i = 0; i < f->count; i++) if (f->arrays[i].from != f->arrays[i].to) { f->arrays[i].flags &= ~DELETE; leave(&f->arrays[i], "the end of a data region"); }
    pthread_mutex_unlock(&lock);
  }
  free(f->arrays);
  free(f);
}

// ---- a region

static struct region *region(const char *about) {
  for (struct region *r = regions; r; r = r->next) if (r->about == about) return r;
  struct region *r = need(calloc(1, sizeof *r));
  r->about = about;
  int n = 0;
  sscanf(about, "%d %d %d %d %d %d\n%255[^\n]\n%63[^\n]\n%n", &r->loops, &r->arrays, &r->scalars, &r->reductions, &r->f64, &r->single, r->at, r->name, &n);
  for (int i = 0; i < r->reductions && i < 16; i++) { int m = 0; sscanf(about + n, "%3s %c\n%n", r->reduction[i].op, &r->reduction[i].kind, &m); n += m; }
  r->wgsl[0] = about + strlen(about) + 1;
  r->wgsl[1] = r->wgsl[0] + strlen(r->wgsl[0]) + 1;
  r->slice = 8192;
  struct region **last = &regions;
  while (*last) last = &(*last)->next;
  return *last = r;
}
static bool wants(const char *needs, const char *what) {
  size_t n = strlen(what);
  for (const char *p = needs; (p = strstr(p, what)); p += n) if (p[-1] == ' ' && (p[n] == ' ' || p[n] == '\n')) return true;
  return false;
}
static void table(FILE *f, const char *name, const void *data, int count, int across, int skip) {
  const uint32_t *w = data;
  fprintf(f, "const %s = array<vec2u, %d>(", name, count);
  for (int i = 0, row = 0; i < count; row++) for (int j = 0; j < across; j++) if (j != skip) { fprintf(f, "%svec2u(%uu, %uu)", i ? ", " : "", w[2 * (row * across + j)], w[2 * (row * across + j) + 1]); i++; }
  fputs(");\n", f);
}
static bool ready(struct region *r, int single) {
  if (r->pipeline[single]) return true;
  double t = ms();
  const char *body = r->wgsl[single], *needs = strrchr(body, '/');
  char *code = NULL;
  size_t size = 0;
  FILE *f = need(open_memstream(&code, &size));
  fputs(body, f);
  if (wants(needs, "f64")) fputs(f64_wgsl, f);
  if (wants(needs, "single")) fputs(single_wgsl, f);
  if (wants(needs, "powi")) fputs(powi_wgsl, f);
  if (wants(needs, "exp") || wants(needs, "pow")) table(f, "EXP_T", __exp_data.tab, 256, 2, -1);
  if (wants(needs, "exp")) fputs(exp_wgsl, f);
  if (wants(needs, "log")) { table(f, "LOG_T", __log_data.tab, 512, 2, -1); fputs(log_wgsl, f); }
  if (wants(needs, "pow")) { table(f, "POW_T", __pow_log_data.tab, 384, 4, 1); fputs(pow_wgsl, f); }
  if (wants(needs, "trig")) fputs(trig_wgsl, f);
  fclose(f);
  if (getenv("OSSYS_OFFLOAD_SHADERS")) fprintf(stderr, "%s\n", code);
  r->pipeline[single] = compile(code);
  free(code);
  if (!r->pipeline[single]) return false;
  r->layout[single] = wgpuComputePipelineGetBindGroupLayout(r->pipeline[single], 0);
  r->compiled += ms() - t;
  return true;
}
int ossys_offload_begin(const char *about, int on) {
  pthread_mutex_lock(&lock);
  read_wishes();
  my.r = region(about);
  my.from = ms();
  my.loops = my.arrays = my.scalars = my.reductions = my.dims = 0;
  my.comparing = false;
  if (on && !asked.processor && open_card()) return 1;
  my.r->on_processor++;
  pthread_mutex_unlock(&lock);
  return 0;
}
void ossys_offload_loop(int lo, int hi, int step) {
  int64_t n = step ? ((int64_t)hi - lo + step) / step : 0;
  my.loop[my.loops][0] = lo; my.loop[my.loops][1] = step; my.loop[my.loops++][2] = n > 0 ? (int32_t)n : 0;
}
static uint32_t *scalar(void) {
  if (my.scalars == my.scalar_room) my.scalar = need(realloc(my.scalar, (my.scalar_room = my.scalar_room * 2 + 16) * sizeof *my.scalar));
  uint32_t *s = my.scalar[my.scalars++];
  s[0] = s[1] = 0;
  return s;
}
void ossys_offload_integer(int v) { scalar()[0] = v; }
void ossys_offload_number(const void *p, int size) { memcpy(scalar(), p, size); }
void ossys_offload_reduction(void *p) { my.reduction[my.reductions++] = p; }

static double number(char kind, const void *p) { if (kind == 'd') return *(const double *)p; if (kind == 'f') return *(const float *)p; return *(const int32_t *)p; }
static double join(const char *op, char kind, double a, double b) {
  if (kind == 'i') {
    uint32_t x = (uint32_t)(int32_t)a, y = (uint32_t)(int32_t)b;
    if (!strcmp(op, "add")) return (int32_t)(x + y);
    if (!strcmp(op, "mul")) return (int32_t)(x * y);
    if (!strcmp(op, "and")) return (int32_t)(x & y);
    if (!strcmp(op, "or")) return (int32_t)(x | y);
    if (!strcmp(op, "xor")) return (int32_t)(x ^ y);
  }
  if (!strcmp(op, "max")) return isnan(b) || a > b ? a : b;
  if (!strcmp(op, "min")) return isnan(b) || a < b ? a : b;
  double v = *op == 'a' ? a + b : a * b;
  return kind == 'f' ? (float)v : v;
}
static void set_number(char kind, void *p, double v) { if (kind == 'd') *(double *)p = v; else if (kind == 'f') *(float *)p = v; else *(int32_t *)p = v; }

/** The region on the card; 0 if the processor is to do it: the card could not, or both are to be compared. */
int ossys_offload_run(void) {
  struct region *r = my.r;
  int single = r->f64 && (asked.single >= 0 ? asked.single : r->single), done = 0, extra = 0;
  uint64_t total = 1, sent = 0, back = 0;
  bool kept = false;
  WGPUBuffer P = NULL, R = NULL, F = NULL, *bind = need(calloc(r->arrays + 3, sizeof *bind));
  uint32_t *p = NULL, words = 4 + 3 * r->loops + r->arrays + 2 * r->scalars, groups_most = r->reductions ? 1024 : 65535;
  for (int i = 0; i < r->loops; i++) total *= my.loop[i][2];
  if (total == 0) { done = 1; goto end; }
  if (total > INT32_MAX - (UINT64_C(65535) * 64)) { snprintf(broken, sizeof broken, "%llu iterations are more than it can count", (unsigned long long)total); goto end; }
  if ((unsigned)r->arrays + 3 > limits.maxStorageBuffersPerShaderStage) { snprintf(broken, sizeof broken, "the loop uses %d arrays, and it takes %u", r->arrays, limits.maxStorageBuffersPerShaderStage - 3); goto end; }
  if (single && !r->said) SAY("%s: 64-bit numbers are worked in 32 bits here, about 7 digits%s\n", r->at, asked.single > 0 ? " (OSSYS_OFFLOAD=single)" : " (built with -foffload=webgpu-single; OSSYS_OFFLOAD=exact for all 64)");
  if (single) r->said = true;
  if (!ready(r, single)) goto end;
  for (int i = 0; i < my.arrays; i++) {
    struct array *a = &my.array[i];
    struct kept *k = asked.compare || a->from == a->to ? NULL : find(a);
    if (k) { a->buffer = k->buffer; a->offset = a->from - k->from; kept = true; }
    else {
      if (a->flags & PRESENT && !(a->flags & (TO | FROM)) && !asked.compare && a->from != a->to) { SAY("%s: %s is said to be present on the graphics card, and is not\n", r->at, a->name); exit(1); }
      if (asked.compare && a->flags & PRESENT) a->flags |= TO;
      if (!place(a, &sent)) goto end;
      a->own = true;
    }
    for (int j = 0; j < i; j++) if (my.array[j].from < a->to && a->from < my.array[j].to && !(my.array[j].flags & a->flags & UNCHANGED)) { snprintf(broken, sizeof broken, "%s and %s share memory, and one is set in the loop", my.array[j].name, a->name); goto end; }
    bind[1 + i] = a->buffer;
  }
  p = need(calloc(words, 4));
  P = take(words * 4, STORAGE);
  extra = 1 + r->arrays;
  if (r->reductions) bind[extra++] = R = take(groups_most * 8 * r->reductions, STORAGE);
  if (single) { bind[extra++] = F = take(16, STORAGE); if (F) wgpuQueueWriteBuffer(queue, F, 0, (uint32_t[4]){0}, 16); }
  bind[0] = P;
  if (!P || (r->reductions && !R) || (single && !F)) goto end;
  uint32_t at = 4;
  for (int i = 0; i < r->loops; i++) for (int j = 0; j < 3; j++) p[at++] = my.loop[i][j];
  for (int i = 0; i < my.arrays; i++) p[at++] = (uint32_t)(int32_t)((my.array[i].base - my.array[i].from + (ptrdiff_t)my.array[i].offset) / 4);
  for (int i = 0; i < my.scalars; i++) { p[at++] = my.scalar[i][0]; p[at++] = my.scalar[i][1]; }
  double x[16];
  for (int i = 0; i < r->reductions; i++) x[i] = number(r->reduction[i].kind, my.reduction[i]);
  if (!r->warm[single]) { // The driver makes a shader ready at its first use, which may take seconds: a run of no iterations, so that the parts below go by the loop's own time.
    double t = ms();
    p[1] = 64; p[2] = p[3] = 0;
    wgpuQueueWriteBuffer(queue, P, 0, p, words * 4);
    dispatch(r->pipeline[single], r->layout[single], bind, extra, 1, 1);
    finish();
    if (*broken) goto end;
    r->warm[single] = true;
    r->compiled += ms() - t;
  }
  // In parts, each short enough that the desktop goes on being drawn; how large one may be is learnt as it goes.
  for (uint32_t start = 0; start < total;) {
    uint32_t n = total - start < r->slice ? total - start : r->slice, groups = (n + 63) / 64 < groups_most ? (n + 63) / 64 : groups_most;
    p[1] = groups * 64; p[2] = start; p[3] = start + n;
    double t = ms();
    wgpuQueueWriteBuffer(queue, P, 0, p, words * 4);
    dispatch(r->pipeline[single], r->layout[single], bind, extra, groups, 1);
    if (R) {
      char *got = fetch(R, 0, groups * 8 * r->reductions);
      if (!got) goto end;
      for (uint32_t g = 0; g < groups; g++) for (int i = 0; i < r->reductions; i++) x[i] = join(r->reduction[i].op, r->reduction[i].kind, x[i], number(r->reduction[i].kind, got + 8 * (g * r->reductions + i)));
      free(got);
    } else if (start + n < total || n == r->slice) finish();
    if (*broken) goto end;
    t = ms() - t;
    start += n;
    if (n == r->slice) { double f = 100 / (t > 0.1 ? t : 0.1); uint64_t next = r->slice * (f > 8 ? 8 : f < 0.25 ? 0.25 : f); r->slice = next > INT32_MAX ? INT32_MAX : next < 64 ? 64 : (uint32_t)next; }
  }
  if (F) { uint32_t *got = fetch(F, 0, 16); if (!got) goto end; r->flags |= got[0]; free(got); }
  if (asked.compare) {
    for (int i = 0; i < my.arrays; i++) if (!(my.array[i].flags & UNCHANGED) && my.array[i].to != my.array[i].from && !(my.array[i].kept = fetch(my.array[i].buffer, 0, my.array[i].to - my.array[i].from))) goto end;
    memcpy(my.found, x, sizeof x);
    my.comparing = true;
    goto end;
  }
  for (int i = 0; i < my.arrays; i++) { struct array *a = &my.array[i]; if (a->own && a->flags & FROM && !(a->flags & UNCHANGED) && !bring(a, &back)) goto end; }
  if (*broken) goto end;
  for (int i = 0; i < r->reductions; i++) set_number(r->reduction[i].kind, my.reduction[i], x[i]);
  done = 1;
end:
  if (!done && !my.comparing) {
    if (kept || nkeeps) no_more(r->at);
    if (asked.card) { SAY("%s: the graphics card was asked for, and could not: %s\n", r->at, broken); exit(1); }
    SAY("%s: runs on the processor, as the graphics card could not: %s\n", r->at, broken);
    *broken = 0;
  }
  for (int i = 0; i < my.arrays; i++) if (my.array[i].own) { give(my.array[i].buffer); my.array[i].own = false; }
  give(P); give(R); give(F);
  free(p); free(bind);
  if (done || my.comparing) { r->on_card++; r->sent += sent; r->back += back; r->ms += ms() - my.from; } else r->on_processor++;
  my.from = ms();
  if (!my.comparing) pthread_mutex_unlock(&lock);
  return done;
}

struct difference { uint64_t of, differ; double most, a, b; const char *got; };
static void compare_piece(const struct array *a, char *p, size_t n, void *with) {
  struct difference *d = with;
  const char *q = d->got + (p - a->from);
  char kind = !(a->flags & REAL) ? 'i' : a->size == 8 ? 'd' : 'f';
  for (size_t i = 0; i < n; i += a->size) {
    d->of++;
    if (!memcmp(p + i, q + i, a->size)) continue;
    double x = number(kind, p + i), y = number(kind, q + i);
    if (isnan(x) && isnan(y)) continue;
    double e = x == y ? 0 : isnan(x) || isnan(y) || x == 0 ? INFINITY : fabs(y - x) / fabs(x);
    if (!d->differ++ || e > d->most) { d->most = e; d->a = x; d->b = y; }
  }
}
static void tell(const char *at, const char *name, struct difference *d) {
  if (!d->differ) SAY("%s: %s is the same on both, bit for bit (%llu number%s)\n", at, name, (unsigned long long)d->of, d->of == 1 ? "" : "s");
  else SAY("%s: %s differs in %llu of %llu; the most where the processor has %.17g and the card %.17g\n", at, name, (unsigned long long)d->differ, (unsigned long long)d->of, d->a, d->b);
}
void ossys_offload_end(const char *about) {
  (void)about;
  struct region *r = my.r;
  if (!r || my.from == 0) return;
  r->processor_ms += r->on_processor ? ms() - my.from : 0;
  if (!my.comparing) return;
  for (int i = 0; i < my.arrays; i++) {
    struct array *a = &my.array[i];
    if (!a->kept) continue;
    struct difference d = {.got = a->kept};
    pieces(a, compare_piece, &d);
    tell(r->at, a->name, &d);
    free(a->kept);
    a->kept = NULL;
  }
  for (int i = 0; i < r->reductions; i++) {
    double x = number(r->reduction[i].kind, my.reduction[i]), y = my.found[i];
    tell(r->at, "the reduction", &(struct difference){.of = 1, .differ = x != y && !(isnan(x) && isnan(y)), .a = x, .b = y});
  }
  my.comparing = false;
  pthread_mutex_unlock(&lock);
}

// pow as the shader has it: called so, the compiler does not put x*x or sqrt in its place.
double ossys_offload_pow(double x, double y) { return pow(x, y); }
