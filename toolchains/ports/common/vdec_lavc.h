/* vdec_lavc.h: the browser's video decoder in place of libavcodec's, for a program that decodes with libavcodec
   (vdec_lavc.c beside this file says how). BSD-3-Clause, OSSys's own. */
#ifndef OSSYS_VDEC_LAVC_H
#define OSSYS_VDEC_LAVC_H
struct AVCodecContext;
struct AVPacket;
struct AVFrame;
typedef struct OssysVdec OssysVdec;

/** The browser's decoder for the stream `avctx` was opened for, or NULL: the program was not started for it
    (OSSYS_WEBCODECS=1, or auto), the browser has none, or it will not decode this stream. */
OssysVdec *ossys_vdec_lavc_open(struct AVCodecContext *avctx);
/** In place of avcodec_send_packet, avcodec_receive_frame and avcodec_flush_buffers (the caller still flushes `avctx`
    itself), and with their answers. */
int ossys_vdec_lavc_send(OssysVdec *v, struct AVCodecContext *avctx, const struct AVPacket *pkt);
int ossys_vdec_lavc_receive(OssysVdec *v, struct AVCodecContext *avctx, struct AVFrame *frame);
void ossys_vdec_lavc_flush(OssysVdec *v);
/** The pictures of the packets sent from now on (until told 0) are likely to be passed over, being before a place sought:
    they come as frames whose memory is not filled, as below, so whoever may look at one calls ossys_vdec_lavc_pixels
    first. `v` may be NULL. */
void ossys_vdec_lavc_passing(OssysVdec *v, int on);
/** A receive that has waited `ms` for the browser answers AVERROR(ETIMEDOUT), to be asked again when the caller has seen
    to its other work (0, as opened: it waits until there is an answer). `v` may be NULL. */
void ossys_vdec_lavc_patience(OssysVdec *v, int ms);
void ossys_vdec_lavc_close(OssysVdec **v);
/** 1 while the browser decodes, 0 once libavcodec has taken over. */
int ossys_vdec_lavc_active(const OssysVdec *v);
/** How many pictures the browser's decoder has given. */
long ossys_vdec_lavc_frames(const OssysVdec *v);
/** How many pictures have been copied out of the browser, by every stream of the process. */
long ossys_vdec_lavc_copied(void);

/* Pictures shown where they are (ADR 0159). While ossys_vdec_lavc_direct(1) stands, the browser's pictures come as frames
   whose memory is not filled: ossys_vdec_lavc_held says which picture it is, for ossys_vdec_show, and whoever is to read
   its pixels first calls ossys_vdec_lavc_pixels, which has the browser copy them then. Any thread may; `data` is any
   address in the frame's memory. A frame that is not one of these is none of theirs, and costs one word read. */
struct ossys_vdec_held { int ticket, width, height, matrix, range, transfer; };
void ossys_vdec_lavc_direct(int on);
/** How many streams the browser decodes in this process now. */
int ossys_vdec_lavc_open_count(void);
/** 1, and what it is, if the frame's picture is still in the browser. */
int ossys_vdec_lavc_held(const void *data, struct ossys_vdec_held *out);
/** 0 once the frame's memory has its picture; -1 if the browser could not give it (libavcodec then takes the stream over). */
int ossys_vdec_lavc_pixels(const void *data);
#endif
