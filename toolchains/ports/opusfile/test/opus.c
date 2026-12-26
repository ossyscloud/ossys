/* The Opus and opusfile ports' test (toolchains/ports/opusfile/build.sh): one second of a 440 Hz tone at 48 kHz,
 * encoded by libopus into an Ogg Opus stream made with libogg (the identification and comment headers, then a packet
 * every 20 ms), then read back from memory by opusfile. Checks the count of samples decoded, the channel count and
 * the tone's frequency from its zero crossings; prints one line, which packages/personalities/test/ports.test.ts
 * checks. */
#include <math.h>
#include <ogg/ogg.h>
#include <opus.h>
#include <opusfile.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define RATE 48000
#define FRAME 960 /* 20 ms */

static unsigned char *file;
static size_t length, room;

static void put(const unsigned char *p, long n) {
	if (length + n > room) { room = (length + n) * 2; file = realloc(file, room); }
	memcpy(file + length, p, n);
	length += n;
}

static void flush(ogg_stream_state *os, int force) {
	ogg_page pg;
	while (force ? ogg_stream_flush(os, &pg) : ogg_stream_pageout(os, &pg)) {
		put(pg.header, pg.header_len);
		put(pg.body, pg.body_len);
	}
}

static void le16(unsigned char *p, int v) { p[0] = v; p[1] = v >> 8; }
static void le32(unsigned char *p, unsigned v) { p[0] = v; p[1] = v >> 8; p[2] = v >> 16; p[3] = v >> 24; }

int main(void) {
	int err;
	OpusEncoder *enc = opus_encoder_create(RATE, 1, OPUS_APPLICATION_AUDIO, &err);
	if (err != OPUS_OK) { printf("opus: encoder %d\n", err); return 1; }
	int lookahead = 0;
	opus_encoder_ctl(enc, OPUS_GET_LOOKAHEAD(&lookahead));
	ogg_stream_state os;
	ogg_stream_init(&os, 1);

	unsigned char head[19] = "OpusHead";
	head[8] = 1; head[9] = 1; le16(head + 10, lookahead); le32(head + 12, RATE); le16(head + 16, 0); head[18] = 0;
	ogg_packet op = { head, sizeof head, 1, 0, 0, 0 };
	ogg_stream_packetin(&os, &op);
	flush(&os, 1);
	unsigned char tags[8 + 4 + 5 + 4] = "OpusTags";
	le32(tags + 8, 5); memcpy(tags + 12, "OSSys", 5); le32(tags + 17, 0);
	op = (ogg_packet){ tags, sizeof tags, 0, 0, 0, 1 };
	ogg_stream_packetin(&os, &op);
	flush(&os, 1);

	float pcm[FRAME];
	unsigned char packet[1500];
	int frames = RATE / FRAME;
	for (int f = 0; f < frames; f++) {
		for (int i = 0; i < FRAME; i++) pcm[i] = 0.5f * (float)sin(2 * M_PI * 440.0 * (f * FRAME + i) / RATE);
		int n = opus_encode_float(enc, pcm, FRAME, packet, sizeof packet);
		if (n < 0) { printf("opus: encode %d\n", n); return 1; }
		op = (ogg_packet){ packet, n, 0, f == frames - 1, (ogg_int64_t)(f + 1) * FRAME, f + 2 };
		ogg_stream_packetin(&os, &op);
		flush(&os, 0);
	}
	flush(&os, 1);
	ogg_stream_clear(&os);
	opus_encoder_destroy(enc);

	OggOpusFile *of = op_open_memory(file, length, &err);
	if (!of) { printf("opusfile: open %d\n", err); return 1; }
	int channels = op_channel_count(of, -1);
	static float out[RATE * 2];
	long total = 0;
	for (;;) {
		int n = op_read_float(of, out + total, (int)(sizeof out / sizeof out[0] - total), NULL);
		if (n < 0) { printf("opusfile: read %d\n", n); return 1; }
		if (n == 0) break;
		total += n;
	}
	op_free(of);
	int crossings = 0;
	for (long i = 4800; i < total; i++)
		if (out[i - 1] < 0 && out[i] >= 0) crossings++;
	double hz = crossings * (double)RATE / (total - 4800);
	printf("opusfile: %zu bytes, %d channel, %ld samples, tone %.0f Hz\n", length, channels, total, hz);
	return channels == 1 && total > RATE - 2 * FRAME && total <= RATE && fabs(hz - 440) < 10 ? 0 : 1;
}
