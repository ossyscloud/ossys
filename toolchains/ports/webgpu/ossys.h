/* webgpu/ossys.h: what OSSys adds to webgpu.h (docs/ref/graphics.md, "WebGPU"; ADR 0167). */
#ifndef WEBGPU_OSSYS_H
#define WEBGPU_OSSYS_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <webgpu/webgpu.h>
#ifdef __cplusplus
extern "C" {
#endif

/** Why this program has no WebGPU, as a sentence for its user, or NULL if it has. wgpuCreateInstance answers NULL where this does not. */
const char *ossysWebGPUWhy(void);

/** The browser the card is had from, as "Chrome 160", into `text`; returns its length. (A measurement kept for later is worth no more once either changes.) */
size_t ossysWebGPUBrowser(WGPUAdapter adapter, char *text, size_t room);

/** The most memory a program may have in buffers on the graphics card (the personality's MOST_BYTES). */
#define OSSYS_WEBGPU_MEMORY (UINT64_C(16) << 30)

/** Where the time goes, for a program started with OSSYS_WEBGPU_TIMES=1 in its environment (docs/ref/graphics.md). Milliseconds, counts and
 * bytes. The helper's part is written by it (webgpu.ts, TIMES); a program's time is in one stage or another, so `stage` adds up to all of it. */
enum ossysWebGPUStage { OSSYS_WEBGPU_BEFORE, OSSYS_WEBGPU_ENCODING, OSSYS_WEBGPU_HANDING, OSSYS_WEBGPU_WAITING, OSSYS_WEBGPU_BETWEEN, OSSYS_WEBGPU_OWN, OSSYS_WEBGPU_STAGES };
struct ossysWebGPUTimes {
  double wakes, busy, replay, submitting, groups, writing, commands, submits, dispatches, groups_made, writes, write_bytes, waits, read_bytes, waited, copying, ring_bytes, card_busy, card_idle, card_passes, asked, spare[3];
  double stage[OSSYS_WEBGPU_STAGES];
};
/** What was measured since it was last asked for, and into `shaders` (of `room` bytes) a line for each shader, "ms count name", where each dispatch
 * was timed by itself. It all begins anew, with each dispatch by itself (`apart`) or not. False if nothing is measured. */
bool ossysWebGPUTimesRead(struct ossysWebGPUTimes *out, char *shaders, size_t room, bool apart);
/** The calling thread turns to work of its own that is to be told from the rest (OSSYS_WEBGPU_OWN), or to the next request (OSSYS_WEBGPU_BEFORE). */
void ossysWebGPUTimesStage(enum ossysWebGPUStage stage);

#ifdef __cplusplus
}
#endif
#endif
