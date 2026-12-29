/* pace: the same drawing on SDL 3 and on SDL 2, for comparing them (docs/ref/ports.md, "SDL 3"). Built here for SDL 3; for SDL 2:
     ossys-cc -pthread -O2 -DPACE_SDL2 -I<dev-threads>/include pace.c -L<dev-threads>/lib -lSDL2 -lm
   (SDL 2 with its OpenGL ES renderer: the library sdl2/build-gles-render.sh makes, -Wl,-u,eglGetDisplay, -lGLESv2 -lEGL.)
     pace draw <renderer> [frames]   a 640 by 480 window: a clear, 400 filled rectangles and 200 textured ones a frame.
                                     Says the mean time to draw and present, the frames a second and the processor's time.
     pace idle <renderer> [seconds]  one frame, then waiting for events, with sound open and silent: the processor's time a second. */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <time.h>
#ifdef PACE_SDL2
#include <SDL2/SDL.h>
typedef SDL_FRect Rect;
#define FILL SDL_RenderFillRectF
#define COPY SDL_RenderCopyF
#else
#include <SDL3/SDL.h>
#include <SDL3/SDL_main.h>
typedef SDL_FRect Rect;
#define FILL SDL_RenderFillRect
#define COPY SDL_RenderTexture
#endif

static double now(void)
{
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static double used(void)
{
    struct rusage u;
    getrusage(RUSAGE_SELF, &u);
    return (u.ru_utime.tv_sec + u.ru_stime.tv_sec) * 1e3 + (u.ru_utime.tv_usec + u.ru_stime.tv_usec) / 1e3;
}

int main(int argc, char **argv)
{
    const char *what = argc > 1 ? argv[1] : "draw", *driver = argc > 2 ? argv[2] : "software";
    int n = argc > 3 ? atoi(argv[3]) : 0, f, i, done = 0;
    static Uint32 pixels[32 * 32];
    SDL_Window *window;
    SDL_Renderer *r;
    SDL_Texture *t;
    SDL_Event e;
    double start, cpu, drawing = 0;

    SDL_SetHint(SDL_HINT_RENDER_DRIVER, driver);
#ifdef PACE_SDL2
    if (SDL_Init(SDL_INIT_VIDEO | SDL_INIT_AUDIO) != 0) return 1;
    window = SDL_CreateWindow("pace", 0, 0, 640, 480, 0);
    r = window ? SDL_CreateRenderer(window, -1, 0) : NULL;
#else
    if (!SDL_Init(SDL_INIT_VIDEO | SDL_INIT_AUDIO)) return 1;
    window = SDL_CreateWindow("pace", 640, 480, 0);
    r = window ? SDL_CreateRenderer(window, NULL) : NULL;
#endif
    if (!r) {
        printf("FAIL %s\n", SDL_GetError());
        return 1;
    }
    for (i = 0; i < 32 * 32; i++) pixels[i] = 0x80000000u | (Uint32)(i * 4099);
    t = SDL_CreateTexture(r, SDL_PIXELFORMAT_ABGR8888, SDL_TEXTUREACCESS_STATIC, 32, 32);
    SDL_UpdateTexture(t, NULL, pixels, 32 * 4);
    SDL_SetTextureBlendMode(t, SDL_BLENDMODE_BLEND);
    if (strcmp(what, "idle") == 0) {
        n = n ? n : 10;
#ifdef PACE_SDL2
        SDL_AudioSpec want = { .freq = 48000, .format = AUDIO_S16SYS, .channels = 2, .samples = 1024 };
        SDL_AudioDeviceID a = SDL_OpenAudioDevice(NULL, 0, &want, NULL, 0);
        SDL_PauseAudioDevice(a, 0);
#else
        SDL_AudioSpec want = { SDL_AUDIO_S16, 2, 48000 };
        SDL_ResumeAudioStreamDevice(SDL_OpenAudioDeviceStream(SDL_AUDIO_DEVICE_DEFAULT_PLAYBACK, &want, NULL, NULL));
#endif
        SDL_RenderClear(r);
        SDL_RenderPresent(r);
        start = now();
        while (now() - start < 1000) SDL_WaitEventTimeout(&e, 200);
        start = now();
        cpu = used();
        while (now() - start < n * 1000.0) SDL_WaitEventTimeout(&e, 1000);
        printf("idle %s: %.2f ms of processor a second\n", driver, (used() - cpu) / ((now() - start) / 1e3));
    } else {
        n = n ? n : 600;
        start = cpu = 0;
        for (f = -60; f < n && !done; f++) {
            double at;
            if (f == 0) {
                start = now();
                cpu = used();
                drawing = 0;
            }
            while (SDL_PollEvent(&e)) {
#ifdef PACE_SDL2
                done |= e.type == SDL_QUIT;
#else
                done |= e.type == SDL_EVENT_QUIT;
#endif
            }
            at = now();
            SDL_SetRenderDrawColor(r, 0, 0, 64, 255);
            SDL_RenderClear(r);
            for (i = 0; i < 400; i++) {
                Rect q = { (float)((i * 37 + f) % 620), (float)((i * 53) % 460), 20, 20 };
                SDL_SetRenderDrawColor(r, (Uint8)(i * 5), (Uint8)(i * 3), 90, 255);
                FILL(r, &q);
            }
            for (i = 0; i < 200; i++) {
                Rect q = { (float)((i * 71 + f) % 600), (float)((i * 29) % 440), 32, 32 };
                COPY(r, t, NULL, &q);
            }
#ifdef PACE_SDL2
            SDL_RenderFlush(r);
#else
            SDL_FlushRenderer(r);
#endif
            drawing += now() - at;
            SDL_RenderPresent(r);
        }
        printf("draw %s: %.2f ms to draw, %.1f frames a second, %.2f ms of processor a frame\n", driver, drawing / n, n / ((now() - start) / 1e3), (used() - cpu) / n);
    }
    SDL_Quit();
    return 0;
}
