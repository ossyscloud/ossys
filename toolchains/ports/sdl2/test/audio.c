/* audio: SDL's own OSS ("dsp") driver on OSSys's /dev/dsp. Opens the default device for 16-bit
   stereo at 48 kHz and plays a second of tone from the callback, which SDL calls on its audio
   thread: 440 Hz, the left channel at half of full scale and the right at a quarter. Prints
   what was granted and how many frames the callback made. The test's runner checks what the
   (stand-in) page played. Ends "PASS". */
#include <math.h>
#include <stdio.h>
#include "SDL.h"

static int failures;
#define CHECK(cond, ...) do { if (!(cond)) { printf("FAIL %s: ", #cond); printf(__VA_ARGS__); printf("\n"); failures++; } } while (0)

#define RATE 48000
#define HZ 440
#define SECONDS 1

static SDL_atomic_t calls, frames_made;
static SDL_threadID main_thread, audio_thread;
static double phase;

static void callback(void *userdata, Uint8 *stream, int len)
{
    Sint16 *out = (Sint16 *)stream;
    int frames = len / 4, i, done = SDL_AtomicGet(&frames_made);
    (void)userdata;
    audio_thread = SDL_ThreadID();
    for (i = 0; i < frames; i++) {
        /* A second of tone, then silence. */
        double v = done + i < RATE * SECONDS ? sin(phase) : 0;
        out[2 * i] = (Sint16)(v * 16384);
        out[2 * i + 1] = (Sint16)(v * 8192);
        phase += 2 * M_PI * HZ / RATE;
    }
    SDL_AtomicAdd(&frames_made, frames);
    SDL_AtomicAdd(&calls, 1);
}

int main(void)
{
    SDL_AudioSpec want, have;
    SDL_AudioDeviceID dev;
    Uint64 t0, waited;
    int i;

    main_thread = SDL_ThreadID();
    if (SDL_Init(SDL_INIT_AUDIO) != 0) {
        printf("FAIL SDL_Init: %s\n", SDL_GetError());
        return 1;
    }
    printf("audio driver %s\n", SDL_GetCurrentAudioDriver());
    CHECK(SDL_strcmp(SDL_GetCurrentAudioDriver(), "dsp") == 0, "driver");
    printf("output devices:");
    for (i = 0; i < SDL_GetNumAudioDevices(0); i++) printf(" %s", SDL_GetAudioDeviceName(i, 0));
    printf("\ncapture devices: %d\n", SDL_GetNumAudioDevices(1));

    SDL_zero(want);
    want.freq = RATE;
    want.format = AUDIO_S16LSB;
    want.channels = 2;
    want.samples = 1024;
    want.callback = callback;
    dev = SDL_OpenAudioDevice(NULL, 0, &want, &have, 0);
    if (dev == 0) {
        printf("FAIL SDL_OpenAudioDevice: %s\n", SDL_GetError());
        return 1;
    }
    printf("granted %d Hz, format 0x%04x, %d channels, %d samples, %u bytes\n", have.freq, have.format, have.channels, have.samples, have.size);
    CHECK(have.freq == RATE && have.format == AUDIO_S16LSB && have.channels == 2, "the spec asked for");

    t0 = SDL_GetTicks64();
    SDL_PauseAudioDevice(dev, 0);
    CHECK(SDL_GetAudioDeviceStatus(dev) == SDL_AUDIO_PLAYING, "playing");
    /* Until the callback has made the second of tone and the device has had time to take it. */
    while (SDL_AtomicGet(&frames_made) < RATE * SECONDS + 2 * 1024 && SDL_GetTicks64() - t0 < 20000) SDL_Delay(20);
    waited = SDL_GetTicks64() - t0;
    SDL_CloseAudioDevice(dev);
    printf("info callback: %d calls, %d frames, %llu ms\n", SDL_AtomicGet(&calls), SDL_AtomicGet(&frames_made), (unsigned long long)waited);
    CHECK(SDL_AtomicGet(&frames_made) >= RATE * SECONDS, "the callback made %d frames", SDL_AtomicGet(&frames_made));
    CHECK(audio_thread != 0 && audio_thread != main_thread, "the callback ran on SDL's audio thread");
    /* The device takes samples as they are played: a second of them cannot go in much faster. */
    CHECK(waited >= 700, "played a second's worth in %llu ms", (unsigned long long)waited);

    SDL_Quit();
    if (failures) return 1;
    printf("PASS\n");
    return 0;
}
