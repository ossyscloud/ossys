/* vdec_lavc.h: the browser's video decoder in place of libavcodec's, for a program that decodes with libavcodec
   (vdec_lavc.c beside this file says how). BSD-3-Clause, OSSys's own. */
#ifndef OSSYS_VDEC_LAVC_H
#define OSSYS_VDEC_LAVC_H
struct AVCodecContext;
struct AVPacket;
struct AVFrame;
typedef struct OssysVdec OssysVdec;

/** The browser's decoder for the stream `avctx` was opened for, or NULL: the program was not started for it
    (OSSYS_WEBCODECS=1), the browser has none, or it will not decode this stream. */
OssysVdec *ossys_vdec_lavc_open(struct AVCodecContext *avctx);
/** In place of avcodec_send_packet, avcodec_receive_frame and avcodec_flush_buffers (the caller still flushes `avctx`
    itself), and with their answers. */
int ossys_vdec_lavc_send(OssysVdec *v, struct AVCodecContext *avctx, const struct AVPacket *pkt);
int ossys_vdec_lavc_receive(OssysVdec *v, struct AVCodecContext *avctx, struct AVFrame *frame);
void ossys_vdec_lavc_flush(OssysVdec *v);
void ossys_vdec_lavc_close(OssysVdec **v);
/** 1 while the browser decodes, 0 once libavcodec has taken over. */
int ossys_vdec_lavc_active(const OssysVdec *v);
/** How many pictures the browser's decoder has given. */
long ossys_vdec_lavc_frames(const OssysVdec *v);
#endif
