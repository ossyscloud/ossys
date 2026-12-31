// webgpuinfo: what graphics card programs have for computing here, and what it is asked with --test: that it computes
// what it should, and how long an answer takes. (Written for OSSys, BSD-3-Clause; docs/ref/graphics.md, "WebGPU".)
#include <inttypes.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <webgpu/ossys.h>
#include <webgpu/webgpu.h>

static double ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }
static WGPUStringView str(const char *s) { return (WGPUStringView){s, WGPU_STRLEN}; }
static int errors;
static char failed[512];
static void note(WGPUStringView m) { snprintf(failed, sizeof failed, "%.*s", (int)m.length, m.data ? m.data : ""); }
static void on_adapter(WGPURequestAdapterStatus s, WGPUAdapter a, WGPUStringView m, void *to, void *b) { (void)b; note(m); if (s == WGPURequestAdapterStatus_Success) *(WGPUAdapter *)to = a; }
static void on_device(WGPURequestDeviceStatus s, WGPUDevice d, WGPUStringView m, void *to, void *b) { (void)b; note(m); if (s == WGPURequestDeviceStatus_Success) *(WGPUDevice *)to = d; }
static void on_error(WGPUDevice const *d, WGPUErrorType t, WGPUStringView m, void *a, void *b) { (void)d; (void)a; (void)b; errors++; note(m); fprintf(stderr, "webgpuinfo: error %d: %s\n", (int)t, failed); }
static void on_lost(WGPUDevice const *d, WGPUDeviceLostReason r, WGPUStringView m, void *a, void *b) { (void)d; (void)a; (void)b; if (r != WGPUDeviceLostReason_Destroyed) printf("lost: %.*s\n", (int)m.length, m.data); }
static void on_map(WGPUMapAsyncStatus s, WGPUStringView m, void *ok, void *b) { (void)b; note(m); *(int *)ok = s == WGPUMapAsyncStatus_Success; }

static const char shader[] =
  "@group(0) @binding(0) var<storage, read> a: array<u32>; @group(0) @binding(1) var<storage, read_write> b: array<u32>;\n"
  "override add: u32 = 1;\n"
  "@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) g: vec3u) { if (g.x < arrayLength(&a)) { b[g.x] = a[g.x] * 3u + add; } }";

static WGPUInstance instance;
static WGPUDevice device;
static WGPUQueue queue;
static WGPUComputePipeline pipeline;

static WGPUBuffer buffer(uint64_t size, WGPUBufferUsage usage) { return wgpuDeviceCreateBuffer(device, &(WGPUBufferDescriptor){.label = str("webgpuinfo"), .size = size, .usage = usage}); }
/** Reads `size` bytes of `b` back to `to`. */
static int read_back(WGPUBuffer b, void *to, size_t size) {
  int ok = 0;
  WGPUFutureWaitInfo w = {.future = wgpuBufferMapAsync(b, WGPUMapMode_Read, 0, size, (WGPUBufferMapCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_map, .userdata1 = &ok})};
  if (wgpuInstanceWaitAny(instance, 1, &w, UINT64_C(30000000000)) != WGPUWaitStatus_Success) { snprintf(failed, sizeof failed, "no answer in 30 seconds"); return 0; }
  if (ok) memcpy(to, wgpuBufferGetConstMappedRange(b, 0, size), size);
  wgpuBufferUnmap(b);
  return ok;
}
static int by_size(const void *a, const void *b) { double d = *(const double *)a - *(const double *)b; return d < 0 ? -1 : d > 0; }

/** `words` numbers sent, computed and read back, `times` over; how many were wrong, or -1. Prints the times if `say`. */
static int compute(unsigned words, unsigned times, int say) {
  size_t size = words * 4;
  WGPUBuffer in = buffer(size, WGPUBufferUsage_Storage | WGPUBufferUsage_CopyDst), out = buffer(size, WGPUBufferUsage_Storage | WGPUBufferUsage_CopySrc), back = buffer(size, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst);
  WGPUBindGroupLayout layout = wgpuComputePipelineGetBindGroupLayout(pipeline, 0);
  WGPUBindGroup group = wgpuDeviceCreateBindGroup(device, &(WGPUBindGroupDescriptor){.layout = layout, .entryCount = 2,
    .entries = (WGPUBindGroupEntry[]){{.binding = 0, .buffer = in, .size = size}, {.binding = 1, .buffer = out, .size = WGPU_WHOLE_SIZE}}});
  uint32_t *data = malloc(size), *got = malloc(size);
  double *took = malloc(times * sizeof(double));
  int wrong = 0;
  for (unsigned t = 0; t < times && wrong >= 0; t++) {
    for (unsigned i = 0; i < words; i++) data[i] = i * 7 + t;
    double from = ms();
    wgpuQueueWriteBuffer(queue, in, 0, data, size);
    WGPUCommandEncoder e = wgpuDeviceCreateCommandEncoder(device, NULL);
    WGPUComputePassEncoder p = wgpuCommandEncoderBeginComputePass(e, NULL);
    wgpuComputePassEncoderSetPipeline(p, pipeline);
    wgpuComputePassEncoderSetBindGroup(p, 0, group, 0, NULL);
    wgpuComputePassEncoderDispatchWorkgroups(p, (words + 63) / 64, 1, 1);
    wgpuComputePassEncoderEnd(p);
    wgpuComputePassEncoderRelease(p);
    wgpuCommandEncoderCopyBufferToBuffer(e, out, 0, back, 0, size);
    WGPUCommandBuffer c = wgpuCommandEncoderFinish(e, NULL);
    wgpuCommandEncoderRelease(e);
    wgpuQueueSubmit(queue, 1, &c);
    wgpuCommandBufferRelease(c);
    if (!read_back(back, got, size)) { wrong = -1; break; }
    took[t] = ms() - from;
    for (unsigned i = 0; i < words; i++) wrong += got[i] != (i * 7 + t) * 3 + 5;
  }
  if (say && wrong >= 0) {
    qsort(took, times, sizeof *took, by_size);
    printf("  %7u bytes there and back: %.2f ms (the middle one of %u; the least %.2f), %d wrong\n", (unsigned)size, took[times / 2], times, took[0], wrong);
  }
  free(data); free(got); free(took);
  wgpuBindGroupRelease(group); wgpuBindGroupLayoutRelease(layout);
  wgpuBufferRelease(in); wgpuBufferRelease(out); wgpuBufferRelease(back);
  return wrong;
}
static void *other(void *wrong) { *(int *)wrong = compute(1024, 20, 0); return NULL; }

static int test(void) {
  WGPUShaderSourceWGSL source = {.chain = {.sType = WGPUSType_ShaderSourceWGSL}, .code = str(shader)};
  WGPUShaderModule module = wgpuDeviceCreateShaderModule(device, &(WGPUShaderModuleDescriptor){.nextInChain = &source.chain, .label = str("webgpuinfo")});
  WGPUConstantEntry add = {.key = str("add"), .value = 5};
  pipeline = wgpuDeviceCreateComputePipeline(device, &(WGPUComputePipelineDescriptor){.label = str("webgpuinfo"), .compute = {.module = module, .entryPoint = str("main"), .constantCount = 1, .constants = &add}});
  wgpuShaderModuleRelease(module);
  printf("test:\n");
  int wrong = compute(1024, 5, 0);
  if (wrong < 0) { printf("  failed: %s\n", failed); return 1; }
  wrong += compute(256, 200, 1);
  wrong += compute(1024, 200, 1);
  wrong += compute(1 << 18, 20, 1);
  // Two threads at once, on the same device.
  pthread_t a, b;
  int one = -1, two = -1;
  pthread_create(&a, NULL, other, &one);
  pthread_create(&b, NULL, other, &two);
  pthread_join(a, NULL);
  pthread_join(b, NULL);
  printf("  two threads at once: %d and %d wrong\n", one, two);
  wgpuComputePipelineRelease(pipeline);
  // What must go wrong, does, in words: more memory than a program may have.
  int before = errors;
  WGPUBuffer most[5];
  for (int i = 0; i < 5; i++) most[i] = NULL;
  if (getenv("WEBGPUINFO_ERRORS")) {
    WGPULimits l = {0};
    wgpuDeviceGetLimits(device, &l);
    WGPUBuffer huge = buffer(OSSYS_WEBGPU_MEMORY + 4, WGPUBufferUsage_Storage);
    int r = 0;
    read_back(huge, &r, 4);
    wgpuBufferRelease(huge);
    printf("  more than it may have: %s\n", errors > before ? "refused" : "not refused");
    wgpuDeviceDestroy(device);
    WGPUBuffer after = buffer(16, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst);
    printf("  after the device is destroyed: %s\n", read_back(after, &r, 4) ? "read" : "not read");
    wgpuBufferRelease(after);
    return one || two || wrong;
  }
  return one || two || wrong || errors > before;
}

// ---- Whether so much fits on the card ----

static const char reading[] =
  "@group(0) @binding(0) var<storage, read> a: array<vec4u>; @group(0) @binding(1) var<storage, read_write> b: array<atomic<u32>, 1>;\n"
  "@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) g: vec3u) { let n = arrayLength(&a) / 65536u; var x = vec4u(0u); let at = g.x + g.y * 256u;\n"
  "  for (var i = 0u; i < n; i++) { x ^= a[at + i * 65536u]; } if ((x.x | x.y | x.z | x.w) != 0u) { atomicAdd(&b[0], 1u); } }";
#define PIECE (UINT64_C(256) << 20)
#define PIECES 128

/** Reads buffers `from` to `to`, each whole, and waits; the milliseconds, or -1. */
static double read_all(WGPUBindGroup *groups, int from, int to, WGPUBuffer sum, WGPUBuffer back) {
  double start = ms();
  // (A GiB at a time, so that no one piece of work needs all of the card.)
  for (int at = from; at < to;) {
    WGPUCommandEncoder e = wgpuDeviceCreateCommandEncoder(device, NULL);
    WGPUComputePassEncoder p = wgpuCommandEncoderBeginComputePass(e, NULL);
    wgpuComputePassEncoderSetPipeline(p, pipeline);
    for (int end = at + 4; at < to && at < end; at++) { wgpuComputePassEncoderSetBindGroup(p, 0, groups[at], 0, NULL); wgpuComputePassEncoderDispatchWorkgroups(p, 1, 256, 1); }
    wgpuComputePassEncoderEnd(p);
    wgpuComputePassEncoderRelease(p);
    if (at >= to) wgpuCommandEncoderCopyBufferToBuffer(e, sum, 0, back, 0, 4);
    WGPUCommandBuffer c = wgpuCommandEncoderFinish(e, NULL);
    wgpuCommandEncoderRelease(e);
    wgpuQueueSubmit(queue, 1, &c);
    wgpuCommandBufferRelease(c);
  }
  uint32_t wrong = 1;
  if (!read_back(back, &wrong, 4) || wrong || errors) return -1;
  return ms() - start;
}

/** Whether `mb` fit. A browser does not say how much memory a card has. Some refuse what does not fit; Chrome on Windows does not: it moves
 * what was used longest ago out to the computer's memory, and all goes on, many times slower. So it is filled, read whole, and timed. */
static int room(unsigned long mb) {
  int n = (int)((((uint64_t)mb << 20) + PIECE - 1) / PIECE);
  if (n < 4) n = 4;
  if (n > PIECES || (uint64_t)n * PIECE + (1 << 20) > OSSYS_WEBGPU_MEMORY) { printf("room for %lu MB: no: OSSys lets a program have %" PRIu64 " MB on the card\n", mb, OSSYS_WEBGPU_MEMORY >> 20); return 1; }
  WGPUShaderSourceWGSL source = {.chain = {.sType = WGPUSType_ShaderSourceWGSL}, .code = str(reading)};
  WGPUShaderModule module = wgpuDeviceCreateShaderModule(device, &(WGPUShaderModuleDescriptor){.nextInChain = &source.chain, .label = str("webgpuinfo room")});
  pipeline = wgpuDeviceCreateComputePipeline(device, &(WGPUComputePipelineDescriptor){.label = str("webgpuinfo room"), .compute = {.module = module, .entryPoint = str("main")}});
  WGPUBindGroupLayout layout = wgpuComputePipelineGetBindGroupLayout(pipeline, 0);
  static WGPUBuffer held[PIECES];
  static WGPUBindGroup groups[PIECES];
  WGPUBuffer sum = buffer(4, WGPUBufferUsage_Storage | WGPUBufferUsage_CopySrc), back = buffer(4, WGPUBufferUsage_MapRead | WGPUBufferUsage_CopyDst);
  double few = 0, all = 0;
  int have = 0;
  for (int i = 0; i < n && !errors; i++) {
    held[i] = buffer(PIECE, WGPUBufferUsage_Storage);
    groups[i] = wgpuDeviceCreateBindGroup(device, &(WGPUBindGroupDescriptor){.layout = layout, .entryCount = 2, .entries = (WGPUBindGroupEntry[]){{.binding = 0, .buffer = held[i], .size = PIECE}, {.binding = 1, .buffer = sum, .size = 4}}});
    // (Its first use has the browser write zeros all over it, and tells whether it was refused.)
    if (read_all(groups, i, i + 1, sum, back) < 0) break;
    have++;
    if (have == 4) for (int t = 0; t < 4; t++) { double took = read_all(groups, 0, 4, sum, back); if (!t || took < few) few = took; }
  }
  for (int t = 0; t < 3 && have == n && all >= 0; t++) { double took = read_all(groups, 0, n, sum, back); if (!t || took < all) all = took; }
  int fits = have == n && all >= 0 && !errors;
  double gb = (double)PIECE / (1 << 30), first = fits ? 4 * gb / few * 1e3 : 0, whole = fits ? n * gb / all * 1e3 : 0;
  if (!fits) printf("room for %lu MB: no: refused after %d MB\n", mb, have * 256);
  else if (whole < first / 3) { printf("room for %lu MB: no: it would not all stay on the card (read at %.0f GB a second, the first GB at %.0f)\n", mb, whole, first); fits = 0; }
  else printf("room for %lu MB: yes (read at %.0f GB a second, the first GB at %.0f)\n", mb, whole, first);
  for (int i = 0; i < n; i++) { if (groups[i]) wgpuBindGroupRelease(groups[i]); if (held[i]) { wgpuBufferDestroy(held[i]); wgpuBufferRelease(held[i]); } }
  wgpuDeviceDestroy(device);
  return !fits;
}

int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IOLBF, 0);
  int testing = argc > 1 && !strcmp(argv[1], "--test");
  unsigned long mb = argc > 2 && !strcmp(argv[1], "--room") ? strtoul(argv[2], NULL, 10) : 0;
  if (argc > 1 && !testing && !mb) {
    puts("webgpuinfo [--test | --room MB]: what graphics card programs have for computing here; with --test, whether it computes rightly and how long an answer takes; with --room, whether so much memory is to be had on it");
    return strcmp(argv[1], "--help") ? 2 : 0;
  }
  const char *why = ossysWebGPUWhy();
  if (why) { printf("none: %s\n", why); return 1; }
  WGPUInstanceFeatureName timed = WGPUInstanceFeatureName_TimedWaitAny;
  instance = wgpuCreateInstance(&(WGPUInstanceDescriptor){.requiredFeatureCount = 1, .requiredFeatures = &timed});
  WGPUAdapter adapter = NULL;
  WGPUFutureWaitInfo w = {.future = wgpuInstanceRequestAdapter(instance, NULL, (WGPURequestAdapterCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_adapter, .userdata1 = &adapter})};
  wgpuInstanceWaitAny(instance, 1, &w, UINT64_MAX);
  if (!adapter) { printf("none: %s\n", failed); return 1; }
  WGPUAdapterInfo info = {0};
  WGPULimits limits = {0};
  wgpuAdapterGetInfo(adapter, &info);
  wgpuAdapterGetLimits(adapter, &limits);
#define TEXT(v) (int)(v).length, (v).data
  printf("graphics card: maker \"%.*s\", kind \"%.*s\"", TEXT(info.vendor), TEXT(info.architecture));
  if (info.device.length || info.description.length) printf(", \"%.*s\" \"%.*s\"", TEXT(info.device), TEXT(info.description));
  puts(info.adapterType == WGPUAdapterType_CPU ? " (imitated in software)" : "");
  char browser[64];
  ossysWebGPUBrowser(adapter, browser, sizeof browser);
  printf("browser: %s\n", browser);
  printf("limits: a buffer %" PRIu64 " MB, a shader's view of one %" PRIu64 " MB, %u buffers a shader; a program may have %" PRIu64 " MB\n", limits.maxBufferSize >> 20,
    limits.maxStorageBufferBindingSize >> 20, limits.maxStorageBuffersPerShaderStage, OSSYS_WEBGPU_MEMORY >> 20);
  printf("16-bit numbers: %s; subgroups: ", wgpuAdapterHasFeature(adapter, WGPUFeatureName_ShaderF16) ? "yes" : "no (llama.cpp needs them)");
  if (wgpuAdapterHasFeature(adapter, WGPUFeatureName_Subgroups)) printf("%u to %u", info.subgroupMinSize, info.subgroupMaxSize); else printf("no");
  printf("; 8-bit dot products: %s\n", wgpuInstanceHasWGSLLanguageFeature(instance, WGPUWGSLLanguageFeatureName_Packed4x8IntegerDotProduct) ? "yes" : "no");
  wgpuAdapterInfoFreeMembers(info);
  if (!testing && !mb) return 0;
  double from = ms();
  WGPUDeviceDescriptor want = {.requiredLimits = &limits, .deviceLostCallbackInfo = {.mode = WGPUCallbackMode_AllowSpontaneous, .callback = on_lost}, .uncapturedErrorCallbackInfo = {.callback = on_error}};
  w = (WGPUFutureWaitInfo){.future = wgpuAdapterRequestDevice(adapter, &want, (WGPURequestDeviceCallbackInfo){.mode = WGPUCallbackMode_WaitAnyOnly, .callback = on_device, .userdata1 = &device})};
  wgpuInstanceWaitAny(instance, 1, &w, UINT64_MAX);
  if (!device) { printf("no device: %s\n", failed); return 1; }
  printf("device: in %.0f ms\n", ms() - from);
  queue = wgpuDeviceGetQueue(device);
  int bad = mb ? room(mb) : test();
  wgpuQueueRelease(queue);
  wgpuDeviceRelease(device);
  wgpuAdapterRelease(adapter);
  wgpuInstanceRelease(instance);
  if (!mb) puts(bad ? "failed" : "passed");
  return bad;
}
