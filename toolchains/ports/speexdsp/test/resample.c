/* The SpeexDSP port's test (toolchains/ports/speexdsp/build.sh): a 1 kHz tone at 49,716 Hz (the OPL
 * chip's rate, as DOSBox resamples it) resampled to 48,000 Hz. The count of samples out and the tone's
 * frequency, from its zero crossings, are checked; prints one line, which
 * packages/personalities/test/ports.test.ts checks. */
#include <math.h>
#include <speex/speex_resampler.h>
#include <stdio.h>

#define IN 49716
#define OUT 48000

static float in[IN], out[OUT + 64];

int main(void) {
	for (int i = 0; i < IN; i++) in[i] = (float)sin(2 * M_PI * 1000.0 * i / IN);
	int err = 0;
	SpeexResamplerState *r = speex_resampler_init(1, IN, OUT, 5, &err);
	if (!r || err) { printf("speexdsp: init failed %d\n", err); return 1; }
	spx_uint32_t in_len = IN, out_len = OUT + 64;
	speex_resampler_process_float(r, 0, in, &in_len, out, &out_len);
	speex_resampler_destroy(r);
	int crossings = 0;
	for (spx_uint32_t i = 1000; i < out_len; i++)
		if (out[i - 1] < 0 && out[i] >= 0) crossings++;
	/* Over (out_len - 1000) samples at 48 kHz a 1 kHz tone crosses upwards about once a 48 samples. */
	double hz = crossings * (double)OUT / (out_len - 1000);
	printf("speexdsp: in %u out %u tone %.0f Hz\n", in_len, out_len, hz);
	return out_len > OUT - 200 && out_len <= OUT + 64 && fabs(hz - 1000) < 15 ? 0 : 1;
}
