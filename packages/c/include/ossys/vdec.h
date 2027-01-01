/* ossys/vdec.h: the browser's own video decoder (WebCodecs), for a program that would otherwise decode by itself.
   Header only: the work is the POSIX personality's (packages/personalities/src/vdec.ts and vdec-worker.ts; ADR 0158).

   A program has it only if it was started with OSSYS_WEBCODECS=1 (or auto: Configure's tick) in its environment, has threads (its memory is
   shared with the helper that owns the decoders), and runs in a browser with a VideoDecoder: otherwise every call
   answers ENOSYS, and the program decodes as it always did. A forked child has none. Any thread may call, and a
   decoder may be used from any thread, one at a time.

       int d = ossys_vdec_open("avc1.640028", 1920, 1080, avcc, avcc_len, 0);    // < 0: decode by yourself
       ...
       ossys_vdec_send(d, packet, length, pts, key);                 // one encoded picture, whole
       struct ossys_vdec_frame f;
       switch (ossys_vdec_poll(d, &f)) {
         case OSSYS_VDEC_FRAME:    // one waits: f says its format, size and time; take it into planes of yours
           struct ossys_vdec_plane p[3] = { { y, y_stride, f.height }, { u, c_stride, (f.height + 1) / 2 }, ... };
           ossys_vdec_take(d, p, 3);
           break;
         case OSSYS_VDEC_SEND:     // none yet, and the decoder would have more: send the next
         case OSSYS_VDEC_BUSY:     // none yet, and it has enough to do: ossys_vdec_wait(d, f.event, 50), then ask again
         case OSSYS_VDEC_END:      // after ossys_vdec_drain: every picture has been taken
         default:                  // < 0: it failed (ossys_vdec_error says why); close it and decode by yourself
       }

   What is sent: one picture's encoded data to a call, as the container holds it (H.264 and HEVC with lengths, and
   their avcC or hvcC record given at the open as `description`; or in Annex B form with no description), with a
   time of the program's choosing, which the picture decoded from it carries. Pictures come out in the order they
   are shown. The first sent after an open, a reset or a drain must be a key frame (others are left out, unsaid).

   The codec is named as WebCodecs names it ("avc1.640028", "vp09.00.40.08", "vp8", "av01.0.08M.08",
   "hvc1.1.6.L120.B0"); an open the browser will not decode answers ENOTSUP, having asked it (isConfigSupported).
   A decoder can fail later too, at any call: the browser's own decoders refuse some streams they said they would
   take, and a browser may take back a decoder of a page left in the background.

   Pictures shown where they are (ADR 0159). A picture need not be copied to be shown: ossys_vdec_hold takes the first
   waiting one and answers a ticket for it, and ossys_vdec_show draws a ticket's picture in a layer, which stands
   behind the window this thread draws in by OpenGL ES, under what the program draws there. The program says which
   picture and when; the pictures it does not show it drops by their tickets, and every ticket is to be dropped (a
   hardware decoder has only so many pictures: past eight held, the oldest is copied out of the browser's own memory).

       int l = ossys_vdec_layer();
       if (l > 0 && ossys_vdec_layer_ready(l) == 1) {                // the page has given it its canvas (a frame or two)
         int t = ossys_vdec_hold(d);
         ossys_vdec_place(l, &(struct ossys_vdec_rect){ x, y, w, h }, 1);     // in the window's pixels
         ossys_vdec_show(l, t, &(struct ossys_vdec_rect){ 0, 0, f.width, f.height }, w, h);
         ...
         ossys_vdec_drop(t);
       }

   It is seen where the window's frame is clear, so its EGL configuration must have an alpha. ossys_vdec_read copies a held picture into planes, for whatever wants its pixels. A layer that fails
   answers EIO: copy the pictures from then on.

   Cost: asking and waiting are reads of shared memory; a send and a take are each one exchange with the helper
   (tens of microseconds), and a take copies the picture once, from the browser's memory (or the GPU's) into the
   planes given. */
#ifndef OSSYS_VDEC_H
#define OSSYS_VDEC_H
#include <errno.h>
#include <stddef.h>
#include <stdint.h>

__attribute__((import_module("ossys"), import_name("vdec")))
int __ossys_vdec(int op, int a, int b, int c, int d, int e, int f);

/** A picture's format: the planes it has are its own (three for the I4xx, two for NV12, one for the four RGB ones; I420A has a fourth). */
enum {
  OSSYS_VDEC_I420 = 1, OSSYS_VDEC_I420A, OSSYS_VDEC_I422, OSSYS_VDEC_I444, OSSYS_VDEC_NV12,
  OSSYS_VDEC_RGBA, OSSYS_VDEC_RGBX, OSSYS_VDEC_BGRA, OSSYS_VDEC_BGRX,
  /* (ten bits to a sample, in two bytes, the low first) */
  OSSYS_VDEC_I420P10, OSSYS_VDEC_I422P10, OSSYS_VDEC_I444P10,
};
/** What ossys_vdec_poll answers, if not an error. */
enum { OSSYS_VDEC_SEND = 0, OSSYS_VDEC_FRAME = 1, OSSYS_VDEC_BUSY = 2, OSSYS_VDEC_END = 3 };
/** ossys_vdec_open's flags: the browser's decoder in software, or by hardware, if it has the choice. */
enum { OSSYS_VDEC_SOFTWARE = 1, OSSYS_VDEC_HARDWARE = 2 };

/** The first picture waiting. Its colours are the numbers of ISO/IEC 23091-2 (0: not said); `range` is 1 limited, 2 full, 0 not said. */
struct ossys_vdec_frame {
  int32_t format, width, height;
  int32_t time_low, time_high;
  int32_t matrix, range, primaries, transfer;
  /** For ossys_vdec_wait; how many pictures wait; how many chunks sent are not yet decoded. */
  int32_t event, frames, queued;
};
/** Where a plane of a picture is to go: its first row, the bytes from one row to the next, its rows. */
struct ossys_vdec_plane { void *data; int32_t stride, rows; };

static inline int __ossys_vdec_r(int r) { return r < 0 ? (errno = -r, -1) : r; }

/** A decoder for `codec` (NUL-terminated) at that size, with the stream's own record if it has one: its number (> 0), or -1 (errno). */
static inline int ossys_vdec_open(const char *codec, int width, int height, const void *description, size_t length, int flags) {
  return __ossys_vdec_r(__ossys_vdec(1, (int)(intptr_t)codec, width, height, (int)(intptr_t)description, (int)length, flags));
}
/** The stream goes on in another configuration: what was sent is decoded first, and its pictures are still to take. 0, or -1 (errno; it has failed). */
static inline int ossys_vdec_configure(int decoder, const char *codec, int width, int height, const void *description, size_t length) {
  return __ossys_vdec_r(__ossys_vdec(2, decoder, (int)(intptr_t)codec, width, height, (int)(intptr_t)description, (int)length));
}
/** One encoded picture. 0, or -1 (errno: EIO, it has failed). */
static inline int ossys_vdec_send(int decoder, const void *data, size_t length, int64_t time, int key) {
  return __ossys_vdec_r(__ossys_vdec(3, decoder, (int)(intptr_t)data, (int)length, (int)(uint32_t)time, (int)(time >> 32), key));
}
/** Copies the first waiting picture into `planes` and lets it go; with no planes, only lets it go. 0, or -1 (errno). */
static inline int ossys_vdec_take(int decoder, const struct ossys_vdec_plane *planes, int count) {
  return __ossys_vdec_r(__ossys_vdec(4, decoder, (int)(intptr_t)planes, count, 0, 0, 0));
}
/** No more is coming: the pictures of what was sent come out, then OSSYS_VDEC_END. */
static inline int ossys_vdec_drain(int decoder) { return __ossys_vdec_r(__ossys_vdec(5, decoder, 0, 0, 0, 0, 0)); }
/** A seek: what was sent and not taken is forgotten. Also after OSSYS_VDEC_END, to send again. */
static inline int ossys_vdec_reset(int decoder) { return __ossys_vdec_r(__ossys_vdec(6, decoder, 0, 0, 0, 0, 0)); }
static inline int ossys_vdec_close(int decoder) { return __ossys_vdec_r(__ossys_vdec(7, decoder, 0, 0, 0, 0, 0)); }
/** Why a decoder failed, as text (cut short to fit, NUL-terminated); its length. */
static inline int ossys_vdec_error(int decoder, char *buf, size_t length) { return __ossys_vdec_r(__ossys_vdec(8, decoder, (int)(intptr_t)buf, (int)length, 0, 0, 0)); }
/** Whether a picture waits (OSSYS_VDEC_FRAME, and `frame` says what it is), or what to do meanwhile; -1 (errno) once it has failed. No call is made: it reads. */
static inline int ossys_vdec_poll(int decoder, struct ossys_vdec_frame *frame) { return __ossys_vdec_r(__ossys_vdec(9, decoder, (int)(intptr_t)frame, 0, 0, 0, 0)); }
/** Waits until something has changed since the poll that gave `event`, or `ms` have passed (at most a second). */
static inline void ossys_vdec_wait(int decoder, int event, int ms) { __ossys_vdec(10, decoder, event, ms, 0, 0, 0); }

/** The first waiting picture, held as it is: a ticket for it (> 0), or -1 (errno). Its shape and time are what the poll said. */
static inline int ossys_vdec_hold(int decoder) { return __ossys_vdec_r(__ossys_vdec(11, decoder, 0, 0, 0, 0, 0)); }
/** A held picture copied into `planes`, as ossys_vdec_take copies one; it stays held. */
static inline int ossys_vdec_read(int ticket, const struct ossys_vdec_plane *planes, int count) { return __ossys_vdec_r(__ossys_vdec(12, ticket, (int)(intptr_t)planes, count, 0, 0, 0)); }
static inline int ossys_vdec_drop(int ticket) { return __ossys_vdec_r(__ossys_vdec(13, ticket, 0, 0, 0, 0, 0)); }

struct ossys_vdec_rect { int32_t x, y, width, height; };
/** A held picture drawn in a layer: the part `from` of it, `width` by `height` pixels (the page scales it to the layer's place). -1 with EAGAIN until the layer is ready. */
static inline int ossys_vdec_show(int layer, int ticket, const struct ossys_vdec_rect *from, int width, int height) {
  int32_t w[6] = { from->x, from->y, from->width, from->height, width, height };
  return __ossys_vdec_r(__ossys_vdec(14, layer, ticket, (int)(intptr_t)w, 0, 0, 0));
}
/** A layer behind the window this thread draws in by OpenGL ES, or else last presented pixels to (ossys/surface.h): its number (> 0), or -1 (errno: EBADF, neither).
    Behind pixels, it is seen where their alpha is less than 255, which counts only while a layer is shown (straight, not premultiplied). */
static inline int ossys_vdec_layer(void) { return __ossys_vdec_r(__ossys_vdec(15, 0, 0, 0, 0, 0, 0)); }
/** 1 once it can be shown in, 0 while the page has yet to give it a canvas, -1 (errno) once it has failed or its window has gone. */
static inline int ossys_vdec_layer_ready(int layer) { return __ossys_vdec_r(__ossys_vdec(16, layer, 0, 0, 0, 0, 0)); }
/** Where it stands, in the window's pixels, and whether it is shown. No call is made: it writes. */
static inline int ossys_vdec_place(int layer, const struct ossys_vdec_rect *at, int shown) { return __ossys_vdec_r(__ossys_vdec(17, layer, (int)(intptr_t)at, shown, 0, 0, 0)); }
static inline int ossys_vdec_layer_close(int layer) { return __ossys_vdec_r(__ossys_vdec(18, layer, 0, 0, 0, 0, 0)); }
#endif
