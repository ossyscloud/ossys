/* video: the ossys video driver on its null hop (an off-screen buffer). SDL's software renderer
   draws into a window and what reaches the off-screen buffer is checked pixel by pixel; a
   window surface is updated in part; hiding and showing a window; events as the screen would
   send them (keys by their DOM codes, text, the pointer, the wheel, resizing, closing) become
   SDL's; a wait for events is woken by an event pushed from another thread; the clipboard;
   relative mouse mode is refused. Ends "PASS". */
#include <stdio.h>
#include <string.h>
#include "SDL.h"
#include "SDL_ossyshop.h"

static int failures;
#define CHECK(cond, ...) do { if (!(cond)) { printf("FAIL %s: ", #cond); printf(__VA_ARGS__); printf("\n"); failures++; } } while (0)

/* A pixel of a surface as the off-screen buffer has it: 0xRRGGBB. */
static Uint32 pixel(Uint32 surface, int x, int y)
{
    int w, h;
    const Uint8 *p = OSSYS_NullPixels(surface, &w, &h);
    if (!p || x >= w || y >= h) return 0xdeadbeef;
    p += ((size_t)y * w + x) * 4;
    return ((Uint32)p[0] << 16) | ((Uint32)p[1] << 8) | p[2];
}

static void inject(OSSYS_HopEventKind kind, Uint32 surface, const char *code, const char *key, Uint8 mods)
{
    OSSYS_HopEvent e;
    SDL_zero(e);
    e.kind = kind;
    e.surface = surface;
    SDL_strlcpy(e.code, code ? code : "", sizeof(e.code));
    SDL_strlcpy(e.key, key ? key : "", sizeof(e.key));
    if (kind == OSSYS_HOP_TEXT) SDL_strlcpy(e.text, key, sizeof(e.text));
    e.mods = mods;
    OSSYS_NullInject(&e);
}

static void inject_at(OSSYS_HopEventKind kind, Uint32 surface, int x, int y, int button, int clicks)
{
    OSSYS_HopEvent e;
    SDL_zero(e);
    e.kind = kind;
    e.surface = surface;
    e.x = x;
    e.y = y;
    e.button = button;
    e.clicks = clicks;
    if (kind == OSSYS_HOP_WHEEL) { e.dx = (float)x; e.dy = (float)y; }
    OSSYS_NullInject(&e);
}

/* The SDL events waiting, described one to a line; window events other than resizing and closing are left out. */
static const char *events(void)
{
    static char log[2048];
    SDL_Event e;
    size_t n = 0;
    log[0] = '\0';
    SDL_PumpEvents();
    /* (SDL_PeepEvents, not SDL_PollEvent: a poll loop also stops at the end of a poll cycle that an earlier wait began.) */
    while (SDL_PeepEvents(&e, 1, SDL_GETEVENT, SDL_FIRSTEVENT, SDL_LASTEVENT) > 0) {
        char line[128] = "";
        switch (e.type) {
        case SDL_KEYDOWN:
        case SDL_KEYUP:
            SDL_snprintf(line, sizeof(line), "%s %s %s%s%s", e.type == SDL_KEYDOWN ? "down" : "up", SDL_GetScancodeName(e.key.keysym.scancode),
                         SDL_GetKeyName(e.key.keysym.sym), (e.key.keysym.mod & KMOD_SHIFT) ? " +shift" : "", (e.key.keysym.mod & KMOD_CTRL) ? " +ctrl" : "");
            break;
        case SDL_TEXTINPUT: SDL_snprintf(line, sizeof(line), "text %s", e.text.text); break;
        case SDL_MOUSEMOTION: SDL_snprintf(line, sizeof(line), "motion %d,%d", e.motion.x, e.motion.y); break;
        case SDL_MOUSEBUTTONDOWN:
        case SDL_MOUSEBUTTONUP:
            SDL_snprintf(line, sizeof(line), "%s %d x%d %d,%d", e.type == SDL_MOUSEBUTTONDOWN ? "press" : "release", e.button.button, e.button.clicks, e.button.x, e.button.y);
            break;
        case SDL_MOUSEWHEEL: SDL_snprintf(line, sizeof(line), "wheel %d,%d", e.wheel.x, e.wheel.y); break;
        case SDL_WINDOWEVENT:
            if (e.window.event == SDL_WINDOWEVENT_RESIZED) SDL_snprintf(line, sizeof(line), "resized %dx%d", e.window.data1, e.window.data2);
            else if (e.window.event == SDL_WINDOWEVENT_CLOSE) SDL_snprintf(line, sizeof(line), "close %u", e.window.windowID);
            break;
        case SDL_QUIT: SDL_snprintf(line, sizeof(line), "quit"); break;
        default: break;
        }
        if (line[0] && n + strlen(line) + 2 < sizeof(log)) n += (size_t)SDL_snprintf(log + n, sizeof(log) - n, "%s%s", n ? "; " : "", line);
    }
    return log;
}

#define EXPECT(want) do { const char *got = events(); CHECK(strcmp(got, want) == 0, "events\n  got:    %s\n  wanted: %s", got, want); } while (0)

static int pusher(void *arg)
{
    SDL_Event e;
    (void)arg;
    SDL_Delay(100);
    SDL_zero(e);
    e.type = SDL_USEREVENT;
    e.user.code = 42;
    SDL_PushEvent(&e);
    return 0;
}

int main(void)
{
    SDL_Window *win, *win2;
    SDL_Renderer *r;
    SDL_RendererInfo info;
    SDL_Surface *s;
    SDL_Rect rect = { 8, 8, 16, 8 }, part = { 0, 0, 8, 8 };
    SDL_Event e;
    Uint64 t0;
    char *clip;
    int w, h;

    SDL_SetHint(SDL_HINT_VIDEODRIVER, "ossys_null");
    if (SDL_Init(SDL_INIT_VIDEO) != 0) {
        printf("FAIL SDL_Init: %s\n", SDL_GetError());
        return 1;
    }

    /* The software renderer into a window. */
    win = SDL_CreateWindow("one", SDL_WINDOWPOS_UNDEFINED, SDL_WINDOWPOS_UNDEFINED, 64, 48, SDL_WINDOW_RESIZABLE);
    CHECK(win != NULL, "%s", SDL_GetError());
    r = SDL_CreateRenderer(win, -1, SDL_RENDERER_SOFTWARE);
    CHECK(r != NULL, "%s", SDL_GetError());
    SDL_GetRendererInfo(r, &info);
    CHECK(strcmp(info.name, "software") == 0, "renderer %s", info.name);
    SDL_SetRenderDrawColor(r, 0, 0, 255, 255);
    SDL_RenderClear(r);
    SDL_SetRenderDrawColor(r, 255, 0, 0, 255);
    SDL_RenderFillRect(r, &rect);
    SDL_SetRenderDrawColor(r, 0, 255, 0, 255);
    SDL_RenderDrawLine(r, 0, 40, 63, 40);
    SDL_RenderPresent(r);
    CHECK(OSSYS_NullPixels(1, &w, &h) && w == 64 && h == 48, "surface 1 is %dx%d", w, h);
    CHECK(pixel(1, 0, 0) == 0x0000ff, "%06x", pixel(1, 0, 0));
    CHECK(pixel(1, 10, 10) == 0xff0000 && pixel(1, 23, 15) == 0xff0000 && pixel(1, 24, 15) == 0x0000ff, "the rectangle");
    CHECK(pixel(1, 30, 40) == 0x00ff00 && pixel(1, 30, 41) == 0x0000ff, "the line");
    printf("software renderer ok\n");

    /* A window surface, made hidden, shown, and updated in part. */
    win2 = SDL_CreateWindow("two", 0, 0, 32, 32, SDL_WINDOW_HIDDEN);
    s = SDL_GetWindowSurface(win2);
    CHECK(s && s->format->format == SDL_PIXELFORMAT_XBGR8888, "surface format");
    SDL_FillRect(s, NULL, SDL_MapRGB(s->format, 255, 0, 0));
    CHECK(SDL_UpdateWindowSurface(win2) == 0, "%s", SDL_GetError());
    CHECK(OSSYS_NullPixels(2, &w, &h) == NULL, "a hidden window has no surface");
    SDL_ShowWindow(win2);
    CHECK(pixel(2, 5, 5) == 0xff0000, "shown whole: %06x", pixel(2, 5, 5));
    SDL_FillRect(s, NULL, SDL_MapRGB(s->format, 0, 255, 0));
    CHECK(SDL_UpdateWindowSurfaceRects(win2, &part, 1) == 0, "%s", SDL_GetError());
    CHECK(pixel(2, 1, 1) == 0x00ff00 && pixel(2, 20, 20) == 0xff0000, "only the rectangle updated: %06x %06x", pixel(2, 1, 1), pixel(2, 20, 20));
    SDL_HideWindow(win2);
    CHECK(OSSYS_NullPixels(2, &w, &h) == NULL, "hidden");
    SDL_ShowWindow(win2);
    CHECK(pixel(3, 20, 20) == 0x00ff00, "shown again, whole: %06x", pixel(3, 20, 20));
    SDL_DestroyWindow(win2);
    printf("window surfaces ok\n");

    /* Events. */
    SDL_PumpEvents();
    SDL_FlushEvents(SDL_FIRSTEVENT, SDL_LASTEVENT);
    inject(OSSYS_HOP_KEY_DOWN, 1, "KeyA", "a", 0);
    inject(OSSYS_HOP_TEXT, 1, "", "a", 0);
    inject(OSSYS_HOP_KEY_UP, 1, "KeyA", "a", 0);
    EXPECT("down A A; text a; up A A");
    inject(OSSYS_HOP_KEY_DOWN, 1, "ShiftLeft", "Shift", OSSYS_HOP_MOD_SHIFT);
    inject(OSSYS_HOP_KEY_DOWN, 1, "KeyB", "B", OSSYS_HOP_MOD_SHIFT);
    inject(OSSYS_HOP_TEXT, 1, "", "B", OSSYS_HOP_MOD_SHIFT);
    inject(OSSYS_HOP_KEY_UP, 1, "KeyB", "B", OSSYS_HOP_MOD_SHIFT);
    inject(OSSYS_HOP_KEY_UP, 1, "ShiftLeft", "Shift", 0);
    EXPECT("down Left Shift Left Shift +shift; down B B +shift; text B; up B B +shift; up Left Shift Left Shift");
    inject(OSSYS_HOP_KEY_DOWN, 1, "ArrowLeft", "ArrowLeft", 0);
    inject(OSSYS_HOP_KEY_DOWN, 1, "ArrowLeft", "ArrowLeft", 0);
    inject(OSSYS_HOP_KEY_UP, 1, "ArrowLeft", "ArrowLeft", 0);
    inject(OSSYS_HOP_KEY_DOWN, 1, "F5", "F5", 0);
    inject(OSSYS_HOP_KEY_UP, 1, "F5", "F5", 0);
    inject(OSSYS_HOP_KEY_DOWN, 1, "NumpadEnter", "Enter", 0);
    inject(OSSYS_HOP_KEY_UP, 1, "NumpadEnter", "Enter", 0);
    EXPECT("down Left Left; down Left Left; up Left Left; down F5 F5; up F5 F5; down Keypad Enter Keypad Enter; up Keypad Enter Keypad Enter");
    /* A layout where the key in Q's place types "a" (AZERTY): the keycode follows the layout. */
    inject(OSSYS_HOP_KEY_DOWN, 1, "KeyQ", "a", 0);
    inject(OSSYS_HOP_KEY_UP, 1, "KeyQ", "a", 0);
    inject(OSSYS_HOP_TEXT, 1, "", "\xc3\xa9", 0); /* é, with no key known */
    inject(OSSYS_HOP_KEY_DOWN, 1, "Unheard", "?", 0);
    EXPECT("down Q A; up Q A; text \xc3\xa9");
    inject_at(OSSYS_HOP_MOTION, 1, 10, 12, 0, 0);
    inject_at(OSSYS_HOP_BUTTON_DOWN, 1, 10, 12, 1, 1);
    inject_at(OSSYS_HOP_BUTTON_UP, 1, 10, 12, 1, 1);
    inject_at(OSSYS_HOP_BUTTON_DOWN, 1, 11, 12, 3, 2);
    inject_at(OSSYS_HOP_BUTTON_UP, 1, 11, 12, 3, 2);
    inject_at(OSSYS_HOP_WHEEL, 1, 0, 1, 0, 0);
    /* (A press where the pointer has not been seen to move: SDL is told of the movement first.) */
    EXPECT("motion 10,12; press 1 x1 10,12; release 1 x1 10,12; motion 11,12; press 3 x2 11,12; release 3 x2 11,12; wheel 0,1");
    printf("keys, text, pointer and wheel ok\n");

    /* The user resizes the window: the next present has the new size. */
    inject_at(OSSYS_HOP_RESIZED, 1, 80, 60, 0, 0);
    EXPECT("resized 80x60");
    SDL_SetRenderDrawColor(r, 255, 255, 0, 255);
    SDL_RenderClear(r);
    SDL_RenderPresent(r);
    CHECK(OSSYS_NullPixels(1, &w, &h) && w == 80 && h == 60, "after resizing, surface 1 is %dx%d", w, h);
    CHECK(pixel(1, 79, 59) == 0xffff00, "%06x", pixel(1, 79, 59));
    /* And the program resizes it. */
    SDL_SetWindowSize(win, 50, 40);
    SDL_RenderClear(r);
    SDL_RenderPresent(r);
    CHECK(OSSYS_NullPixels(1, &w, &h) && w == 50 && h == 40, "after SDL_SetWindowSize, surface 1 is %dx%d", w, h);
    printf("resizing ok\n");

    /* A wait is woken by an event pushed from another thread, and times out when there is none. */
    SDL_FlushEvents(SDL_FIRSTEVENT, SDL_LASTEVENT);
    t0 = SDL_GetTicks64();
    CHECK(SDL_WaitEventTimeout(&e, 50) == 0, "an event out of nowhere: %u", e.type);
    CHECK(SDL_GetTicks64() - t0 >= 45, "the wait returned early");
    SDL_DetachThread(SDL_CreateThread(pusher, "pusher", NULL));
    t0 = SDL_GetTicks64();
    CHECK(SDL_WaitEventTimeout(&e, 5000) == 1 && e.type == SDL_USEREVENT && e.user.code == 42, "woken");
    printf("info woken after %llu ms\n", (unsigned long long)(SDL_GetTicks64() - t0));
    CHECK(SDL_GetTicks64() - t0 < 2000, "woken late");
    printf("waiting ok\n");

    /* The clipboard, the pointer. */
    CHECK(SDL_SetClipboardText("from SDL") == 0 && SDL_HasClipboardText(), "clipboard");
    clip = SDL_GetClipboardText();
    CHECK(clip && strcmp(clip, "from SDL") == 0, "clipboard %s", clip ? clip : "(null)");
    SDL_free(clip);
    CHECK(SDL_ShowCursor(SDL_DISABLE) >= 0 && SDL_ShowCursor(SDL_QUERY) == SDL_DISABLE, "cursor");
    CHECK(SDL_SetRelativeMouseMode(SDL_TRUE) < 0, "relative mode should be refused");
    printf("info relative mode: %s\n", SDL_GetError());
    printf("clipboard and pointer ok\n");

    /* Closing: the last window's close is also SDL_QUIT; the session ending is SDL_QUIT. */
    inject_at(OSSYS_HOP_CLOSE, 1, 0, 0, 0, 0);
    {
        char want[64];
        SDL_snprintf(want, sizeof(want), "close %u; quit", SDL_GetWindowID(win));
        EXPECT(want);
    }
    inject_at(OSSYS_HOP_QUIT, 0, 0, 0, 0, 0);
    EXPECT("quit");
    printf("closing ok\n");

    SDL_DestroyRenderer(r);
    SDL_DestroyWindow(win);
    SDL_Quit();
    if (failures) return 1;
    printf("PASS\n");
    return 0;
}
