/* dsptest: plays a second of a sine wave on /dev/dsp, the classic OSS device, and prints what
   each ioctl answered. Optional arguments: rate (default 22050), then frequency (default 220).
   The request numbers are those of <linux/soundcard.h> (the musl port has no sys/soundcard.h
   of its own): _IOWR('P', n, int) and the like. */
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

#define SNDCTL_DSP_SYNC 0x00005001
#define SNDCTL_DSP_SPEED 0xc0045002
#define SNDCTL_DSP_STEREO 0xc0045003
#define SNDCTL_DSP_GETBLKSIZE 0xc0045004
#define SNDCTL_DSP_SETFMT 0xc0045005
#define SNDCTL_DSP_CHANNELS 0xc0045006
#define SNDCTL_DSP_GETFMTS 0x8004500b
#define SNDCTL_DSP_GETOSPACE 0x8010500c
#define AFMT_U8 0x08
#define AFMT_S16_LE 0x10
#define AFMT_S32_LE 0x1000

typedef struct { int fragments, fragstotal, fragsize, bytes; } audio_buf_info;

int main(int argc, char **argv) {
    int rate = argc > 1 ? atoi(argv[1]) : 22050;
    double hz = argc > 2 ? atof(argv[2]) : 220;
    int fd = open("/dev/dsp", O_WRONLY);
    if (fd < 0) { printf("open: %s\n", strerror(errno)); return 1; }

    int wide = argc > 3 && atoi(argv[3]) == 32;
    int fmts = 0, fmt = wide ? AFMT_S32_LE : AFMT_S16_LE, channels = 2, speed = rate, stereo = 1, block = 0;
    audio_buf_info info;
    printf("GETFMTS %d 0x%x\n", ioctl(fd, SNDCTL_DSP_GETFMTS, &fmts), fmts);
    printf("SETFMT %d 0x%x\n", ioctl(fd, SNDCTL_DSP_SETFMT, &fmt), fmt);
    printf("CHANNELS %d %d\n", ioctl(fd, SNDCTL_DSP_CHANNELS, &channels), channels);
    printf("STEREO %d %d\n", ioctl(fd, SNDCTL_DSP_STEREO, &stereo), stereo);
    printf("SPEED %d %d\n", ioctl(fd, SNDCTL_DSP_SPEED, &speed), speed);
    printf("GETBLKSIZE %d %d\n", ioctl(fd, SNDCTL_DSP_GETBLKSIZE, &block), block);
    int r = ioctl(fd, SNDCTL_DSP_GETOSPACE, &info);
    printf("GETOSPACE %d fragments=%d fragstotal=%d fragsize=%d bytes=%d\n", r, info.fragments, info.fragstotal, info.fragsize, info.bytes);
    fflush(stdout);

    /* One second of a sine wave, stereo, the right channel at half the level. */
    size_t frames = (size_t)rate;
    int16_t *samples = malloc(frames * 2 * sizeof(int32_t));
    for (size_t i = 0; i < frames; i++) {
        double v = sin(2 * M_PI * hz * (double)i / rate) * 16000;
        if (wide) {
            ((int32_t *)samples)[2 * i] = (int32_t)v << 16;
            ((int32_t *)samples)[2 * i + 1] = (int32_t)(v / 2) << 16;
        } else {
            samples[2 * i] = (int16_t)v;
            samples[2 * i + 1] = (int16_t)(v / 2);
        }
    }
    size_t want = frames * (wide ? 8 : 4);
    ssize_t wrote = write(fd, samples, want);
    printf("write %ld of %lu\n", (long)wrote, (unsigned long)want);
    printf("SYNC %d\n", ioctl(fd, SNDCTL_DSP_SYNC, 0));
    printf("close %d\n", close(fd));
    return 0;
}
