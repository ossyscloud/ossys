// The browser's video decoder (WebCodecs, ossys/vdec.h; ADR 0158) for a program that decodes with libavcodec:
// compiled into mpv (components/ossys-lgpl) and WebDog (components/webdog), which call ossys_vdec_lavc_send and
// _receive where they called avcodec_send_packet and avcodec_receive_frame, with the same packets and the same
// answers. It uses libavcodec's and libavutil's public interfaces only, and FFmpeg itself is unchanged.
// BSD-3-Clause, OSSys's own.
//
// The decoder libavcodec opened stays open beside the browser's, unused, and is what takes over: if the browser's
// decoder fails (it may at any picture: its error callback, a stream it said it would take and will not, a decoder
// the browser took back), the packets since the last key frame, which are kept for this, are given to libavcodec's,
// the pictures already shown are left out of what it then gives, and from there the stream is decoded as if the
// browser had never been asked. Nothing is shown twice and nothing is missed, and the caller is not told.
//
// Times: each packet is sent with its pts (its dts, or a count, where it has none), and the picture decoded from
// it comes back with that number, in the order pictures are shown; what else belonged to the packet (its duration)
// is kept here meanwhile. Pictures are copied by the browser straight into a frame's planes, in the format they
// come in (I420 or NV12, the RGB orders where a browser has converted already): no conversion is made here.
// A picture's colours are said as the stream's own (take(), below), so that what the caller shows is what it showed.
//
// Direct presentation (ADR 0159): a caller that can show a picture without its pixels asks for pictures left in the
// browser. They come as ordinary frames, in the same format, whose memory is filled only if somebody asks for it, so a
// caller may stop showing them so at any picture, and nothing else in it need know. The picture is let go with the
// frame's last reference.
//
// Seeking: an exact seek decodes from the key frame before the place asked for, and most of what comes out is passed
// over. The caller says so as it sends those packets (ossys_vdec_lavc_passing), and their pictures are left in the
// browser in the same way, whether or not it shows any directly: a copy out of a GPU's memory costs milliseconds, and
// nobody was to look at it. Those that are to be shown are copied at once as ever, on the thread that decodes, so
// playing has nothing more to do where it draws. A packet flagged AV_PKT_FLAG_DISCARD gives no picture at all, as
// libavcodec's own decoder gives none.
//
// OSSYS_WEBCODECS=1 (or auto, which is Configure's tick) turns it on (the personality gives the program a decoder only when it was started so);
// OSSYS_WEBCODECS_HW=software or hardware states a preference; OSSYS_WEBCODECS_FAIL=n makes the browser's decoder
// fail after n pictures (the tests' way to the taking over).
#include "vdec_lavc.h"
#include <ossys/vdec.h>
#include <libavcodec/avcodec.h>
#include <libavutil/buffer.h>
#include <libavutil/imgutils.h>
#include <libavutil/pixdesc.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

/* The packets kept since the last key frame: no more than this many, or this many bytes (then none: libavcodec starts at the next key frame). */
#define KEPT_MOST 600
#define KEPT_BYTES (64 << 20)
/* The packets whose pictures are still to come. */
#define TIMES 256
/* Pictures waiting to be taken, beyond which no more is sent. */
#define WAITING_MOST 8
/* How long the browser's decoder may have work and give nothing before it is taken to have stopped (ms), at a start or
   after a seek, when it may be a new one, and with pictures coming; and how many packets it may
   take with no picture (far more than a stream may hold back: 16 for H.264 and HEVC). */
#define STUCK_NEW_MS 2000
#define STUCK_MS 1000
#define UNANSWERED_MOST 64

struct OssysVdec {
  int id;
  /* libavcodec has taken over; then: it starts at the next key frame; pictures up to `shown` are left out. */
  int software, wait_key, catching;
  int draining, annexb;
  long frames;
  int64_t shown, count;
  AVPacket *kept[KEPT_MOST];
  int nkept, kept_lost;
  /* libavcodec has yet to be given kept[replayed] and those after it. */
  int replaying, replayed;
  size_t kept_bytes;
  struct { int64_t time, pts, duration; int passing, discard; } times[TIMES];
  /* The packets sent now are on the way to a place sought; the pictures given since the last seek, and `copies` then. */
  int passing;
  long given, copies_then;
  /* Packets sent since a picture last came. */
  int unanswered;
  /* How long a receive may wait (0: for as long as it takes), what the decoder's words last were, for how long
     they have stood so, and when that was last looked at (ms). */
  int patience, event, still;
  int64_t looked;
  unsigned ntimes;
  AVFrame *ready[64];
  int nready;
  AVBufferPool *pool;
  size_t pool_size;
  char codec[64];
};

/* The frames whose pictures are still in the browser, whichever stream they are of. */
struct held {
  struct held *next;
  struct ossys_vdec_held of;
  const uint8_t *from, *to;
  int filled, nplanes;
  struct ossys_vdec_plane planes[4];
  AVBufferRef *memory;
};
static pthread_mutex_t held_lock = PTHREAD_MUTEX_INITIALIZER;
static struct held *held_all;
static atomic_int held_count, open_count, direct_on, read_failed;
/* Pictures copied out of the browser, in the whole process. */
static atomic_long copies;

void ossys_vdec_lavc_direct(int on) { atomic_store(&direct_on, on); }
int ossys_vdec_lavc_open_count(void) { return atomic_load(&open_count); }
void ossys_vdec_lavc_passing(OssysVdec *v, int on) { if (v) v->passing = on; }
void ossys_vdec_lavc_patience(OssysVdec *v, int ms) { if (v) v->patience = ms; }
long ossys_vdec_lavc_copied(void) { return atomic_load(&copies); }

static struct held *held_at(const void *data) {
  struct held *h = held_all;
  while (h && !((const uint8_t *)data >= h->from && (const uint8_t *)data < h->to)) h = h->next;
  return h;
}

int ossys_vdec_lavc_held(const void *data, struct ossys_vdec_held *out) {
  if (!atomic_load(&held_count)) return 0;
  pthread_mutex_lock(&held_lock);
  struct held *h = held_at(data);
  if (h) *out = h->of;
  pthread_mutex_unlock(&held_lock);
  return h != NULL;
}

int ossys_vdec_lavc_pixels(const void *data) {
  int r = 0;
  if (!atomic_load(&held_count)) return 0;
  pthread_mutex_lock(&held_lock);
  struct held *h = held_at(data);
  if (h && !h->filled) {
    r = ossys_vdec_read(h->of.ticket, h->planes, h->nplanes);
    h->filled = 1;
    if (r < 0) { memset(h->memory->data, 0, h->memory->size); atomic_store(&read_failed, 1); }
    else atomic_fetch_add(&copies, 1);
  }
  pthread_mutex_unlock(&held_lock);
  return r;
}

/* The frame's last reference has gone (libavutil's callback, on whatever thread that was). */
static void held_free(void *opaque, uint8_t *data) {
  struct held *h = opaque;
  (void)data;
  pthread_mutex_lock(&held_lock);
  for (struct held **p = &held_all; *p; p = &(*p)->next) if (*p == h) { *p = h->next; break; }
  pthread_mutex_unlock(&held_lock);
  atomic_fetch_sub(&held_count, 1);
  ossys_vdec_drop(h->of.ticket);
  av_buffer_unref(&h->memory);
  av_free(h);
}

/* The waiting picture left where it is, and `frame`'s memory made to say so; -1 if it is to be copied after all. */
static int hold(OssysVdec *v, const struct ossys_vdec_frame *f, AVFrame *frame, const struct ossys_vdec_plane *planes, int n) {
  struct held *h = av_mallocz(sizeof *h);
  if (!h) return -1;
  h->memory = frame->buf[0];
  h->from = h->memory->data; h->to = h->from + h->memory->size;
  h->nplanes = n;
  memcpy(h->planes, planes, n * sizeof *planes);
  // (Read-only, so that whoever would write in it makes a copy, which is a read.)
  AVBufferRef *b = av_buffer_create(h->memory->data, h->memory->size, held_free, h, AV_BUFFER_FLAG_READONLY);
  if (!b) { av_free(h); return -1; }
  int ticket = ossys_vdec_hold(v->id);
  h->of = (struct ossys_vdec_held){ ticket, f->width, f->height, f->matrix, f->range, f->transfer };
  frame->buf[0] = b;
  atomic_fetch_add(&held_count, 1);
  pthread_mutex_lock(&held_lock);
  h->next = held_all; held_all = h;
  pthread_mutex_unlock(&held_lock);
  return ticket < 0 ? -2 : 0;
}

static int64_t now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static void forget(OssysVdec *v) {
  for (int i = 0; i < v->nkept; i++) av_packet_free(&v->kept[i]);
  v->nkept = 0; v->kept_bytes = 0;
}

/* The name WebCodecs has for the stream, and whether its packets are in Annex B form (no description is given then). */
static int codec_name(const AVCodecContext *c, char *out, size_t n, int *annexb) {
  const uint8_t *x = c->extradata;
  int xs = c->extradata_size;
  *annexb = 0;
  switch (c->codec_id) {
  case AV_CODEC_ID_H264:
    if (xs >= 7 && x[0] == 1) { snprintf(out, n, "avc1.%02x%02x%02x", x[1], x[2], x[3]); return 0; }
    *annexb = 1;
    if (c->profile > 0 && c->level > 0) snprintf(out, n, "avc1.%02x%02x%02x", c->profile & 0xff, c->profile & AV_PROFILE_H264_CONSTRAINED ? 0x40 : 0, c->level & 0xff);
    else snprintf(out, n, "avc1.640028");
    return 0;
  case AV_CODEC_ID_HEVC:
    if (xs >= 23 && x[0] == 1) {
      uint32_t compat = 0, given = (uint32_t)x[2] << 24 | x[3] << 16 | x[4] << 8 | x[5];
      for (int i = 0; i < 32; i++) if (given & (1u << i)) compat |= 1u << (31 - i);
      int last = 11;
      while (last > 6 && !x[last]) last--;
      int w = snprintf(out, n, "hvc1.%s%d.%X.%c%d", (const char *[]){ "", "A", "B", "C" }[x[1] >> 6], x[1] & 31, compat, x[1] & 32 ? 'H' : 'L', x[12]);
      for (int i = 6; i <= last && w > 0 && (size_t)w < n; i++) w += snprintf(out + w, n - w, ".%X", x[i]);
      return 0;
    }
    *annexb = 1;
    snprintf(out, n, c->profile == AV_PROFILE_HEVC_MAIN_10 ? "hev1.2.4.L%d.B0" : "hev1.1.6.L%d.B0", c->level > 0 ? c->level : 120);
    return 0;
  case AV_CODEC_ID_VP8:
    snprintf(out, n, "vp8");
    return 0;
  case AV_CODEC_ID_VP9: {
    int profile = c->profile > 0 ? c->profile : 0;
    const AVPixFmtDescriptor *d = av_pix_fmt_desc_get(c->pix_fmt);
    int depth = d && d->comp[0].depth > 8 ? d->comp[0].depth : profile >= 2 ? 10 : 8;
    snprintf(out, n, "vp09.%02d.%02d.%02d", profile, (int64_t)c->width * c->height > 1920 * 1088 ? 51 : 41, depth);
    return 0;
  }
  case AV_CODEC_ID_AV1:
    if (xs >= 4 && x[0] == 0x81) snprintf(out, n, "av01.%d.%02d%c.%02d", x[1] >> 5, x[1] & 31, x[2] & 0x80 ? 'H' : 'M', x[2] & 0x40 ? (x[2] & 0x20 ? 12 : 10) : 8);
    else snprintf(out, n, "av01.0.08M.08");
    return 0;
  default:
    return -1;
  }
}

/* The stream's own record, given to the browser as it is: H.264's and HEVC's when the packets carry lengths. */
static const uint8_t *description(const AVCodecContext *c, int annexb, const uint8_t *x, int xs, int *len) {
  *len = 0;
  if (annexb || !x || xs <= 0 || (c->codec_id != AV_CODEC_ID_H264 && c->codec_id != AV_CODEC_ID_HEVC)) return NULL;
  *len = xs;
  return x;
}

OssysVdec *ossys_vdec_lavc_open(AVCodecContext *avctx) {
  const char *on = getenv("OSSYS_WEBCODECS"), *hw = getenv("OSSYS_WEBCODECS_HW"), *fail = getenv("OSSYS_WEBCODECS_FAIL");
  char codec[64];
  int annexb, dlen;
  if (!on || (strcmp(on, "1") && strcmp(on, "auto")) || !avctx || codec_name(avctx, codec, sizeof codec, &annexb) < 0) return NULL;
  const uint8_t *d = description(avctx, annexb, avctx->extradata, avctx->extradata_size, &dlen);
  int flags = (hw && !strcmp(hw, "software") ? OSSYS_VDEC_SOFTWARE : hw && !strcmp(hw, "hardware") ? OSSYS_VDEC_HARDWARE : 0) | (fail ? atoi(fail) << 8 : 0);
  int id = ossys_vdec_open(codec, avctx->width, avctx->height, d, dlen, flags);
  if (id < 0) {
    if (errno != ENOSYS) av_log(avctx, AV_LOG_INFO, "ossys: the browser will not decode %s: libavcodec does\n", codec);
    return NULL;
  }
  OssysVdec *v = av_mallocz(sizeof *v);
  if (!v) { ossys_vdec_close(id); return NULL; }
  atomic_fetch_add(&open_count, 1);
  v->id = id; v->annexb = annexb; v->shown = INT64_MIN; v->copies_then = atomic_load(&copies);
  snprintf(v->codec, sizeof v->codec, "%s", codec);
  av_log(avctx, AV_LOG_INFO, "ossys: the browser decodes this stream (%s, %dx%d)\n", codec, avctx->width, avctx->height);
  return v;
}

/* libavcodec's pictures, as they come, into `ready`, but those already shown. */
static int ready_from(OssysVdec *v, AVCodecContext *avctx) {
  int r = 0;
  while (v->nready < (int)(sizeof v->ready / sizeof *v->ready)) {
    AVFrame *f = av_frame_alloc();
    if (!f) return AVERROR(ENOMEM);
    r = avcodec_receive_frame(avctx, f);
    if (r < 0) { av_frame_free(&f); break; }
    if (v->catching && f->pts != AV_NOPTS_VALUE && f->pts <= v->shown) { av_frame_free(&f); continue; }
    v->catching = 0;
    v->ready[v->nready++] = f;
  }
  return r;
}

/* The browser's decoder has failed: libavcodec's takes the packets since the last key frame, and goes on from there. */
static void take_over(OssysVdec *v, AVCodecContext *avctx) {
  char why[200] = "";
  if (v->software) return;
  ossys_vdec_error(v->id, why, sizeof why);
  ossys_vdec_close(v->id);
  atomic_fetch_sub(&open_count, 1);
  v->software = 1; v->id = 0;
  v->catching = v->shown != INT64_MIN;
  v->wait_key = v->kept_lost || v->nkept == 0;
  av_log(avctx, AV_LOG_INFO, "ossys: the browser's decoder failed after %ld pictures (%s): libavcodec decodes from here%s\n", v->frames, why[0] ? why : "no reason given",
         v->wait_key ? ", at the next key frame" : "");
  v->replaying = 1; v->replayed = 0;
}

/* The kept packets given to libavcodec, until a picture is ready or, if the caller is not to be kept, `until` has come (0 then). */
static int replay(OssysVdec *v, AVCodecContext *avctx, int64_t until) {
  while (v->replayed < v->nkept && !v->nready) {
    if (until && now_ms() >= until) return 0;
    if (avcodec_send_packet(avctx, v->kept[v->replayed]) != AVERROR(EAGAIN)) v->replayed++;
    ready_from(v, avctx);
  }
  if (v->replayed < v->nkept) return 1;
  v->replaying = 0;
  forget(v);
  if (v->draining) avcodec_send_packet(avctx, NULL);
  return 1;
}

int ossys_vdec_lavc_send(OssysVdec *v, AVCodecContext *avctx, const AVPacket *pkt) {
  if (!v->software && pkt) {
    struct ossys_vdec_frame f;
    int r = ossys_vdec_poll(v->id, &f);
    if (r < 0) take_over(v, avctx);
    else if (r == OSSYS_VDEC_FRAME && f.frames >= WAITING_MOST) return AVERROR(EAGAIN);
  }
  if (!v->software && !pkt) {
    if (ossys_vdec_drain(v->id) < 0) { v->draining = 1; take_over(v, avctx); return 0; }
    v->draining = 1;
    return 0;
  }
  if (!v->software) {
    int key = !!(pkt->flags & AV_PKT_FLAG_KEY);
    size_t xs = 0;
    const uint8_t *x = av_packet_get_side_data(pkt, AV_PKT_DATA_NEW_EXTRADATA, &xs);
    if (x && xs > 0 && !v->annexb) {
      // The stream goes on in another configuration (another size, often): the browser's decoder is told its new record.
      char codec[64];
      if (avctx->codec_id == AV_CODEC_ID_H264 && xs >= 7 && x[0] == 1) snprintf(codec, sizeof codec, "avc1.%02x%02x%02x", x[1], x[2], x[3]);
      else snprintf(codec, sizeof codec, "%s", v->codec);
      if (ossys_vdec_configure(v->id, codec, 0, 0, x, xs) < 0) take_over(v, avctx);
    }
    if (!v->software) {
      if (key) { forget(v); v->kept_lost = 0; }
      if (!v->kept_lost) {
        AVPacket *copy = v->nkept < KEPT_MOST && v->kept_bytes + pkt->size <= KEPT_BYTES ? av_packet_clone(pkt) : NULL;
        if (copy) { v->kept[v->nkept++] = copy; v->kept_bytes += pkt->size; }
        else { forget(v); v->kept_lost = 1; }
      }
      int64_t time = pkt->pts != AV_NOPTS_VALUE ? pkt->pts : pkt->dts != AV_NOPTS_VALUE ? pkt->dts : v->count;
      v->count++;
      unsigned at = v->ntimes++ % TIMES;
      v->times[at].time = time; v->times[at].pts = pkt->pts; v->times[at].duration = pkt->duration;
      v->times[at].passing = v->passing; v->times[at].discard = !!(pkt->flags & AV_PKT_FLAG_DISCARD);
      if (ossys_vdec_send(v->id, pkt->data, pkt->size, time, key) == 0) { v->unanswered++; return 0; }
      // (The packet is among those kept, so libavcodec has it now.)
      int lost = v->kept_lost;
      take_over(v, avctx);
      if (!lost) return 0;
    }
  }
  if (pkt && v->wait_key) {
    if (!(pkt->flags & AV_PKT_FLAG_KEY)) return 0;
    v->wait_key = 0;
  }
  if (v->replaying) {
    // (After those still to be given to it.)
    if (!pkt) { v->draining = 1; return 0; }
    AVPacket *copy = v->nkept < KEPT_MOST ? av_packet_clone(pkt) : NULL;
    if (!copy) return AVERROR(EAGAIN);
    v->kept[v->nkept++] = copy;
    return 0;
  }
  return avcodec_send_packet(avctx, pkt);
}

static enum AVPixelFormat format_of(int f) {
  switch (f) {
  case OSSYS_VDEC_I420: return AV_PIX_FMT_YUV420P;
  case OSSYS_VDEC_I420A: return AV_PIX_FMT_YUVA420P;
  case OSSYS_VDEC_I422: return AV_PIX_FMT_YUV422P;
  case OSSYS_VDEC_I444: return AV_PIX_FMT_YUV444P;
  case OSSYS_VDEC_NV12: return AV_PIX_FMT_NV12;
  case OSSYS_VDEC_RGBA: return AV_PIX_FMT_RGBA;
  case OSSYS_VDEC_RGBX: return AV_PIX_FMT_RGB0;
  case OSSYS_VDEC_BGRA: return AV_PIX_FMT_BGRA;
  case OSSYS_VDEC_BGRX: return AV_PIX_FMT_BGR0;
  case OSSYS_VDEC_I420P10: return AV_PIX_FMT_YUV420P10LE;
  case OSSYS_VDEC_I422P10: return AV_PIX_FMT_YUV422P10LE;
  case OSSYS_VDEC_I444P10: return AV_PIX_FMT_YUV444P10LE;
  default: return AV_PIX_FMT_NONE;
  }
}

/* Which of `times` the waiting picture's packet is, or -1. */
static int sent_as(const OssysVdec *v, const struct ossys_vdec_frame *f) {
  int64_t time = ((int64_t)f->time_high << 32) | (uint32_t)f->time_low;
  for (unsigned i = 0; i < TIMES && i < v->ntimes; i++) {
    unsigned at = (v->ntimes - 1 - i) % TIMES;
    if (v->times[at].time == time) return (int)at;
  }
  return -1;
}

/* The waiting picture as a frame of ours: copied into it by the browser, or left there until somebody asks (hold). */
static int take(OssysVdec *v, AVCodecContext *avctx, const struct ossys_vdec_frame *f, int sent, AVFrame *frame) {
  enum AVPixelFormat fmt = format_of(f->format);
  const AVPixFmtDescriptor *d = av_pix_fmt_desc_get(fmt);
  if (!d || f->width <= 0 || f->height <= 0 || av_image_check_size(f->width, f->height, 0, avctx) < 0) return AVERROR_EXTERNAL;
  av_frame_unref(frame);
  if (av_image_fill_linesizes(frame->linesize, fmt, FFALIGN(f->width, 64)) < 0) return AVERROR_EXTERNAL;
  int size = av_image_fill_pointers(frame->data, fmt, FFALIGN(f->height, 2), NULL, frame->linesize);
  if (size <= 0) return AVERROR_EXTERNAL;
  if (!v->pool || v->pool_size != (size_t)size + 64) {
    av_buffer_pool_uninit(&v->pool);
    v->pool_size = (size_t)size + 64;
    v->pool = av_buffer_pool_init(v->pool_size, NULL);
  }
  frame->buf[0] = v->pool ? av_buffer_pool_get(v->pool) : NULL;
  if (!frame->buf[0]) return AVERROR(ENOMEM);
  av_image_fill_pointers(frame->data, fmt, FFALIGN(f->height, 2), frame->buf[0]->data, frame->linesize);
  frame->extended_data = frame->data;
  frame->format = fmt; frame->width = f->width; frame->height = f->height;
  struct ossys_vdec_plane planes[4];
  int n = av_pix_fmt_count_planes(fmt);
  for (int i = 0; i < n; i++) {
    int chroma = (i == 1 || i == 2) && !(d->flags & AV_PIX_FMT_FLAG_RGB);
    planes[i] = (struct ossys_vdec_plane){ frame->data[i], frame->linesize[i], chroma ? AV_CEIL_RSHIFT(f->height, d->log2_chroma_h) : f->height };
  }
  int left = atomic_load(&direct_on) || (sent >= 0 && v->times[sent].passing) ? hold(v, f, frame, planes, n) : -1;
  if (left == -2 || (left == -1 && ossys_vdec_take(v->id, planes, n) < 0)) { av_frame_unref(frame); return AVERROR_EXTERNAL; }
  if (left == -1) atomic_fetch_add(&copies, 1);
  frame->pts = sent >= 0 ? v->times[sent].pts : ((int64_t)f->time_high << 32) | (uint32_t)f->time_low;
  frame->duration = sent >= 0 ? v->times[sent].duration : 0;
  frame->pkt_dts = AV_NOPTS_VALUE;
  frame->best_effort_timestamp = frame->pts;
  frame->sample_aspect_ratio = avctx->sample_aspect_ratio;
  // Its colours are the stream's own where the caller knows them (the container's, or what a parser read), as
  // libavcodec's decoder would say them. A browser names colours for every picture, by a guess of its own where the
  // stream says nothing, and a guess is not passed on (the caller has its own, which it then makes as it always did):
  // only what no browser guesses is taken from it, the wide-gamut and high-range ones and the full range.
  int wide = f->matrix == AVCOL_SPC_BT2020_NCL || f->transfer == AVCOL_TRC_SMPTE2084 || f->transfer == AVCOL_TRC_ARIB_STD_B67;
  frame->colorspace = avctx->colorspace != AVCOL_SPC_UNSPECIFIED ? avctx->colorspace : wide && f->matrix ? f->matrix : AVCOL_SPC_UNSPECIFIED;
  frame->color_primaries = avctx->color_primaries != AVCOL_PRI_UNSPECIFIED ? avctx->color_primaries : wide && f->primaries ? f->primaries : AVCOL_PRI_UNSPECIFIED;
  frame->color_trc = avctx->color_trc != AVCOL_TRC_UNSPECIFIED ? avctx->color_trc : wide && f->transfer ? f->transfer : AVCOL_TRC_UNSPECIFIED;
  frame->color_range = avctx->color_range != AVCOL_RANGE_UNSPECIFIED ? avctx->color_range : f->range == 2 ? AVCOL_RANGE_JPEG : AVCOL_RANGE_UNSPECIFIED;
  if (frame->pts != AV_NOPTS_VALUE) v->shown = frame->pts;
  v->frames++; v->given++;
  return 0;
}

/* What was given since the last seek, and what of it was copied (in the whole process: one stream is the usual). */
static void say_given(OssysVdec *v) {
  long now = atomic_load(&copies);
  if (v->given) av_log(NULL, AV_LOG_VERBOSE, "ossys: %ld pictures from the browser since the last seek, %ld copied\n", v->given, now - v->copies_then);
  v->given = 0; v->copies_then = now;
}

int ossys_vdec_lavc_receive(OssysVdec *v, AVCodecContext *avctx, AVFrame *frame) {
  int64_t until = v->patience ? now_ms() + v->patience : 0;
  if (!v->software && atomic_exchange(&read_failed, 0)) take_over(v, avctx);
  while (!v->software) {
    struct ossys_vdec_frame f;
    int r = ossys_vdec_poll(v->id, &f);
    if (r == OSSYS_VDEC_FRAME) {
      v->unanswered = 0; v->looked = 0;
      int sent = sent_as(v, &f);
      if (sent >= 0 && v->times[sent].discard && ossys_vdec_take(v->id, NULL, 0) == 0) continue;
      if (take(v, avctx, &f, sent, frame) == 0) return 0;
      take_over(v, avctx);
    } else if (r == OSSYS_VDEC_SEND) {
      v->looked = 0;
      if (v->unanswered <= UNANSWERED_MOST) return AVERROR(EAGAIN);
      take_over(v, avctx);
    }
    else if (r == OSSYS_VDEC_END) return AVERROR_EOF;
    else if (r == OSSYS_VDEC_BUSY) {
      // (Counted in short steps: the computer may have slept, or the program been stopped, between two of them.)
      int64_t now = now_ms(), step = now - v->looked;
      v->still = !v->looked || f.event != v->event ? 0 : v->still + (step > 50 ? 50 : (int)step);
      v->event = f.event; v->looked = now;
      if (v->still > (v->given ? STUCK_MS : STUCK_NEW_MS)) take_over(v, avctx);
      else if (until && now >= until) return AVERROR(ETIMEDOUT);
      else ossys_vdec_wait(v->id, f.event, 20);
    } else take_over(v, avctx);
  }
  if (v->replaying && !replay(v, avctx, until)) return AVERROR(ETIMEDOUT);
  if (v->nready == 0) {
    int r = ready_from(v, avctx);
    if (v->nready == 0) return r < 0 ? r : AVERROR(EAGAIN);
  }
  av_frame_unref(frame);
  av_frame_move_ref(frame, v->ready[0]);
  av_frame_free(&v->ready[0]);
  memmove(v->ready, v->ready + 1, --v->nready * sizeof *v->ready);
  return 0;
}

void ossys_vdec_lavc_flush(OssysVdec *v) {
  if (!v) return;
  say_given(v);
  forget(v);
  for (int i = 0; i < v->nready; i++) av_frame_free(&v->ready[i]);
  v->nready = 0; v->ntimes = 0; v->draining = 0; v->unanswered = 0; v->looked = 0; v->replaying = 0; v->catching = 0; v->kept_lost = 0;
  v->shown = INT64_MIN;
  if (v->software) { v->wait_key = 0; return; }
  // (One that will not start again has failed: the next call finds that out, and libavcodec starts at the key frame a seek goes to.)
  ossys_vdec_reset(v->id);
}

void ossys_vdec_lavc_close(OssysVdec **pv) {
  OssysVdec *v = pv ? *pv : NULL;
  if (!v) return;
  say_given(v);
  if (!v->software) { ossys_vdec_close(v->id); atomic_fetch_sub(&open_count, 1); }
  forget(v);
  for (int i = 0; i < v->nready; i++) av_frame_free(&v->ready[i]);
  av_buffer_pool_uninit(&v->pool);
  av_free(v);
  *pv = NULL;
}

int ossys_vdec_lavc_active(const OssysVdec *v) { return v && !v->software; }
long ossys_vdec_lavc_frames(const OssysVdec *v) { return v ? v->frames : 0; }
