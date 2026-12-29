/* show: SDL 3 on the desktop, by its main-callback entry (SDL_MAIN_USE_CALLBACKS). One window of 160 by 120, drawn by
   the renderer named in the first argument ("software", "opengles2"; none: SDL's choice): navy, an orange square at
   10,10, a texture of four colours at 100,10 and what has been typed. It says each event it is given, so that
   tests/e2e/sdl.spec.ts can compare; nothing is drawn or run between events. Keys:
     t  a tone of half a second ("tone done" when it has all been taken)   c  copies, and reads the clipboard back
     r  relative mode on and off     f  full screen on and off     s  the window to 200 by 150     p  a hand for a pointer
     m  a message box ("box 7" when its second button was pressed)
   It ends when its window is closed, with "PASS". */
#define SDL_MAIN_USE_CALLBACKS 1
#include <SDL3/SDL.h>
#include <SDL3/SDL_main.h>
#include <SDL3/SDL_ossys.h>
#include <stdio.h>

static SDL_Window *window;
static SDL_Renderer *renderer;
static SDL_Texture *texture;
static SDL_AudioStream *tone;
static SDL_Cursor *hand;
static Uint32 tone_event;
static char typed[64];

static SDL_AppResult fail(const char *what)
{
    printf("FAIL %s: %s\n", what, SDL_GetError());
    fflush(stdout);
    return SDL_APP_FAILURE;
}

static void draw(void)
{
    static const SDL_FRect square = { 10, 10, 20, 20 }, picture = { 100, 10, 40, 40 };
    static bool said;
    SDL_Surface *shot = NULL;
    Uint8 r = 0, g = 0, b = 0, a = 0;

    SDL_SetRenderDrawColor(renderer, 0, 0, 128, 255);
    SDL_RenderClear(renderer);
    SDL_SetRenderDrawColor(renderer, 255, 128, 0, 255);
    SDL_RenderFillRect(renderer, &square);
    SDL_RenderTexture(renderer, texture, NULL, &picture);
    SDL_SetRenderDrawColor(renderer, 255, 255, 255, 255);
    SDL_RenderDebugText(renderer, 10, 100, typed);
    if (!said) {
        shot = SDL_RenderReadPixels(renderer, NULL);
        if (shot && SDL_ReadSurfacePixel(shot, 15, 15, &r, &g, &b, &a)) {
            printf("read %d,%d,%d\n", r, g, b);
        } else {
            printf("read: %s\n", SDL_GetError());
        }
        SDL_DestroySurface(shot);
        said = true;
    }
    if (!SDL_RenderPresent(renderer)) {
        printf("present: %s\n", SDL_GetError());
    }
}

/* (On SDL's timer thread: looks whether the device has taken all of the tone.) */
static Uint32 SDLCALL heard(void *user, SDL_TimerID id, Uint32 interval)
{
    SDL_Event e;
    (void)user;
    (void)id;
    if (SDL_GetAudioStreamQueued(tone) > 0) {
        return interval;
    }
    SDL_zero(e);
    e.type = tone_event;
    SDL_PushEvent(&e);
    return 0;
}

static bool play(void)
{
    static const SDL_AudioSpec spec = { SDL_AUDIO_F32, 1, 48000 };
    static float samples[24000];
    int i;
    if (!tone) {
        tone = SDL_OpenAudioDeviceStream(SDL_AUDIO_DEVICE_DEFAULT_PLAYBACK, &spec, NULL, NULL);
        if (!tone) {
            return false;
        }
        for (i = 0; i < 24000; i++) {
            samples[i] = 0.3f * SDL_sinf(2.0f * SDL_PI_F * 440.0f * (float)i / 48000.0f);
        }
    }
    return SDL_PutAudioStreamData(tone, samples, sizeof(samples)) && SDL_FlushAudioStream(tone) && SDL_ResumeAudioStreamDevice(tone) && SDL_AddTimer(50, heard, NULL) != 0;
}

SDL_AppResult SDL_AppInit(void **state, int argc, char **argv)
{
    static const Uint8 colours[16] = { 255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255 };
    const char *name = argc > 1 ? argv[1] : NULL;
    char title[64];
    SDL_GPUDevice *gpu;
    (void)state;

    /* (Nothing to do between events: the program sleeps until there is one.) */
    SDL_SetHint(SDL_HINT_MAIN_CALLBACK_RATE, "waitevent");
    if (!SDL_Init(SDL_INIT_VIDEO | SDL_INIT_AUDIO)) {
        return fail("SDL_Init");
    }
    tone_event = SDL_RegisterEvents(1);
    printf("video %s audio %s\n", SDL_GetCurrentVideoDriver(), SDL_GetCurrentAudioDriver());
    gpu = SDL_CreateGPUDevice(SDL_GPU_SHADERFORMAT_SPIRV, false, NULL);
    printf("gpu %s: %s\n", gpu ? "yes" : "no", gpu ? "" : SDL_GetError());
    SDL_snprintf(title, sizeof(title), "SDL 3 %s", name ? name : "default");
    window = SDL_CreateWindow(title, 160, 120, SDL_WINDOW_RESIZABLE);
    if (!window) {
        return fail("SDL_CreateWindow");
    }
    renderer = SDL_CreateRenderer(window, name);
    if (!renderer) {
        return fail("SDL_CreateRenderer");
    }
    printf("renderer %s\n", SDL_GetRendererName(renderer));
    texture = SDL_CreateTexture(renderer, SDL_PIXELFORMAT_RGBA32, SDL_TEXTUREACCESS_STATIC, 2, 2);
    if (!texture || !SDL_UpdateTexture(texture, NULL, colours, 8)) {
        return fail("texture");
    }
    SDL_SetTextureScaleMode(texture, SDL_SCALEMODE_NEAREST);
    SDL_StartTextInput(window);
    draw();
    fflush(stdout);
    return SDL_APP_CONTINUE;
}

static void key(const SDL_KeyboardEvent *e)
{
    char *text;
    switch (e->key) {
    case SDLK_T:
        if (!play()) {
            printf("tone: %s\n", SDL_GetError());
        }
        break;
    case SDLK_C:
        SDL_SetClipboardText("from SDL 3");
        text = SDL_GetClipboardText();
        printf("clipboard %s\n", text);
        SDL_free(text);
        break;
    case SDLK_R:
        printf("relative %d\n", SDL_SetWindowRelativeMouseMode(window, !SDL_GetWindowRelativeMouseMode(window)));
        break;
    case SDLK_F:
        printf("fullscreen %d\n", SDL_SetWindowFullscreen(window, !(SDL_GetWindowFlags(window) & SDL_WINDOW_FULLSCREEN)));
        break;
    case SDLK_S:
        printf("size %d\n", SDL_SetWindowSize(window, 200, 150));
        break;
    case SDLK_P:
        hand = SDL_CreateSystemCursor(SDL_SYSTEM_CURSOR_POINTER);
        printf("pointer %d\n", SDL_SetCursor(hand));
        break;
    case SDLK_M: {
        static const SDL_MessageBoxButtonData buttons[] = { { 0, 3, "Three" }, { 0, 7, "Seven" } };
        const SDL_MessageBoxData box = { SDL_MESSAGEBOX_INFORMATION, window, "A box", "Which of the two?", 2, buttons, NULL };
        int pressed = 0;
        const bool shown = SDL_ShowMessageBox(&box, &pressed);
        printf("box %d%s\n", pressed, shown ? "" : SDL_GetError());
        break;
    }
    default:
        break;
    }
}

SDL_AppResult SDL_AppEvent(void *state, SDL_Event *e)
{
    (void)state;
    if (e->type == tone_event) {
        printf("tone done\n");
    }
    switch (e->type) {
    case SDL_EVENT_KEY_DOWN:
    case SDL_EVENT_KEY_UP:
        printf("%s %s%s\n", e->key.down ? "down" : "up", SDL_GetKeyName(e->key.key), (e->key.mod & SDL_KMOD_CTRL) ? " +ctrl" : (e->key.mod & SDL_KMOD_SHIFT) ? " +shift" : "");
        if (e->key.down && !e->key.repeat && !(e->key.mod & SDL_KMOD_CTRL)) {
            key(&e->key);
        }
        break;
    case SDL_EVENT_TEXT_INPUT:
        printf("text %s\n", e->text.text);
        SDL_strlcat(typed, e->text.text, sizeof(typed));
        draw();
        break;
    case SDL_EVENT_MOUSE_MOTION:
        if (SDL_GetWindowRelativeMouseMode(window)) {
            printf("moved %g,%g\n", e->motion.xrel, e->motion.yrel);
        }
        break;
    case SDL_EVENT_MOUSE_BUTTON_DOWN:
    case SDL_EVENT_MOUSE_BUTTON_UP:
        printf("%s %d at %g,%g\n", e->button.down ? "press" : "release", e->button.button, e->button.x, e->button.y);
        break;
    case SDL_EVENT_MOUSE_WHEEL:
        printf("wheel %s\n", e->wheel.y > 0 ? "up" : "down");
        break;
    case SDL_EVENT_WINDOW_RESIZED:
        printf("resized %dx%d\n", (int)e->window.data1, (int)e->window.data2);
        draw();
        break;
    case SDL_EVENT_WINDOW_EXPOSED:
        draw();
        break;
    case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
        printf("close\n");
        break;
    case SDL_EVENT_QUIT:
        printf("quit\n");
        return SDL_APP_SUCCESS;
    default:
        break;
    }
    fflush(stdout);
    return SDL_APP_CONTINUE;
}

SDL_AppResult SDL_AppIterate(void *state)
{
    (void)state;
    return SDL_APP_CONTINUE;
}

void SDL_AppQuit(void *state, SDL_AppResult result)
{
    (void)state;
    SDL_DestroyAudioStream(tone);
    SDL_DestroyCursor(hand);
    SDL_DestroyTexture(texture);
    SDL_DestroyRenderer(renderer);
    SDL_DestroyWindow(window);
    printf("%s\n", result == SDL_APP_SUCCESS ? "PASS" : "FAIL");
    fflush(stdout);
}
