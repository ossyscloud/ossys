/* webgpu/ossys.h: what OSSys adds to webgpu.h (docs/ref/graphics.md, "WebGPU"; ADR 0167). */
#ifndef WEBGPU_OSSYS_H
#define WEBGPU_OSSYS_H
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
#define OSSYS_WEBGPU_MEMORY (UINT64_C(4) << 30)

#ifdef __cplusplus
}
#endif
#endif
