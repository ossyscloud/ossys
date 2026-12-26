/* wimp: the ossys video driver on the desktop (the Wimp hop), with the Wimp module and a
   stand-in screen in Node (test/run.ts drives it). Draws with the software renderer into a
   40 by 30 window (saying "made" and pumping events for a moment first: its desktop window opens only
   with the first frame), says "ready", then reports each event it waits for until the window is
   closed; on a resize it draws again at the new size. Ends "PASS". */
#include <stdio.h>
#include <string.h>
#include "SDL.h"

static void draw(SDL_Renderer *r, int w, int h)
{
    SDL_Rect rect = { 5, 5, 10, 10 };
    SDL_SetRenderDrawColor(r, 0, 0, 128, 255);
    SDL_RenderClear(r);
    SDL_SetRenderDrawColor(r, 255, 128, 0, 255);
    SDL_RenderFillRect(r, &rect);
    SDL_RenderPresent(r);
    printf("drawn %dx%d\n", w, h);
    fflush(stdout);
}

int main(void)
{
    SDL_Window *win;
    SDL_Renderer *r;
    SDL_Event e;
    int done = 0;

    if (SDL_Init(SDL_INIT_VIDEO) != 0) {
        printf("FAIL SDL_Init: %s\n", SDL_GetError());
        return 1;
    }
    printf("video %s\n", SDL_GetCurrentVideoDriver());
    /* (The window takes the desktop's keys: the test checks that the desktop was told.) */
    SDL_SetHint("SDL_OSSYS_CAPTURE_KEYS", "1");
    win = SDL_CreateWindow("SDL on the Wimp", SDL_WINDOWPOS_UNDEFINED, SDL_WINDOWPOS_UNDEFINED, 40, 30, SDL_WINDOW_RESIZABLE);
    r = win ? SDL_CreateRenderer(win, -1, SDL_RENDERER_SOFTWARE) : NULL;
    if (!r) {
        printf("FAIL %s\n", SDL_GetError());
        return 1;
    }
    printf("made\n");
    fflush(stdout);
    for (int i = 0; i < 60; i++) {
        SDL_PumpEvents();
        SDL_Delay(10);
    }
    draw(r, 40, 30);
    printf("ready\n");
    fflush(stdout);
    while (!done) {
        if (!SDL_WaitEventTimeout(&e, 20000)) {
            printf("FAIL no event\n");
            return 1;
        }
        switch (e.type) {
        case SDL_KEYDOWN:
        case SDL_KEYUP:
            printf("%s %s%s\n", e.type == SDL_KEYDOWN ? "down" : "up", SDL_GetKeyName(e.key.keysym.sym), (e.key.keysym.mod & KMOD_CTRL) ? " +ctrl" : (e.key.keysym.mod & KMOD_SHIFT) ? " +shift" : "");
            /* R turns relative mode (the pointer locked) on and off. */
            if (e.type == SDL_KEYDOWN && e.key.keysym.sym == SDLK_r && !e.key.repeat) {
                SDL_bool on = !SDL_GetRelativeMouseMode();
                printf("relative %s %d\n", on ? "on" : "off", SDL_SetRelativeMouseMode(on));
            }
            break;
        case SDL_TEXTINPUT: printf("text %s\n", e.text.text); break;
        case SDL_MOUSEWHEEL: printf("wheel %d,%d\n", e.wheel.x, e.wheel.y); break;
        case SDL_MOUSEMOTION:
            if (SDL_GetRelativeMouseMode()) {
                printf("moved %d,%d\n", e.motion.xrel, e.motion.yrel);
            } else {
                printf("motion %d,%d\n", e.motion.x, e.motion.y);
            }
            break;
        case SDL_MOUSEBUTTONDOWN:
        case SDL_MOUSEBUTTONUP:
            printf("%s %d x%d\n", e.type == SDL_MOUSEBUTTONDOWN ? "press" : "release", e.button.button, e.button.clicks);
            break;
        case SDL_WINDOWEVENT:
            if (e.window.event == SDL_WINDOWEVENT_RESIZED) {
                printf("resized %dx%d\n", e.window.data1, e.window.data2);
                draw(r, e.window.data1, e.window.data2);
            } else if (e.window.event == SDL_WINDOWEVENT_CLOSE) {
                printf("close\n");
            } else if (e.window.event == SDL_WINDOWEVENT_MINIMIZED || e.window.event == SDL_WINDOWEVENT_RESTORED) {
                printf("%s\n", e.window.event == SDL_WINDOWEVENT_MINIMIZED ? "minimized" : "restored");
            }
            break;
        case SDL_QUIT:
            printf("quit\n");
            done = 1;
            break;
        default:
            break;
        }
        fflush(stdout);
    }
    SDL_DestroyRenderer(r);
    SDL_DestroyWindow(win);
    SDL_Quit();
    printf("PASS\n");
    return 0;
}
