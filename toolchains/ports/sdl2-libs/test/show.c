/* show: SDL's helper libraries on the desktop (the browser test tests/e2e/sdl.spec.ts; in the image
   as /bin/posix/sdl2-show). Opens a 160 by 80 window titled "SDL helpers" through SDL's ossys
   video driver (a pixel surface) and draws, with the software renderer, on navy:
     a 24 by 24 PNG loaded by SDL2_image at 8,8 (quarters red, green, blue, yellow),
     "OSSys" in DejaVu Sans at 24 points by SDL2_ttf, white, at 44,8,
     a green filled circle by SDL2_gfx, radius 10, at 130,56.
   The font and the picture are compiled in (test/data.py). Prints "text 44,8 WxH" and "ready",
   then waits for the window to be closed and ends "PASS". */
#include <stdio.h>
#include "SDL.h"
#include "SDL_image.h"
#include "SDL_ttf.h"
#include "SDL2_gfxPrimitives.h"
#include "show-data.h"

int main(void)
{
    SDL_Window *win;
    SDL_Renderer *r;
    SDL_Surface *picture, *text;
    SDL_Texture *pt, *tt;
    TTF_Font *font;
    SDL_Event e;

    if (SDL_Init(SDL_INIT_VIDEO) != 0 || TTF_Init() != 0) {
        printf("FAIL init: %s\n", SDL_GetError());
        return 1;
    }
    win = SDL_CreateWindow("SDL helpers", SDL_WINDOWPOS_UNDEFINED, SDL_WINDOWPOS_UNDEFINED, 160, 80, 0);
    r = win ? SDL_CreateRenderer(win, -1, SDL_RENDERER_SOFTWARE) : NULL;
    picture = IMG_Load_RW(SDL_RWFromConstMem(picture_png, sizeof picture_png), 1);
    font = TTF_OpenFontRW(SDL_RWFromConstMem(font_ttf, sizeof font_ttf), 1, 24);
    text = font ? TTF_RenderUTF8_Blended(font, "OSSys", (SDL_Color){ 255, 255, 255, 255 }) : NULL;
    if (!r || !picture || !text) {
        printf("FAIL %s\n", SDL_GetError());
        return 1;
    }
    pt = SDL_CreateTextureFromSurface(r, picture);
    tt = SDL_CreateTextureFromSurface(r, text);
    printf("video %s\ntext 44,8 %dx%d\n", SDL_GetCurrentVideoDriver(), text->w, text->h);
    for (;;) {
        SDL_SetRenderDrawColor(r, 0, 0, 128, 255);
        SDL_RenderClear(r);
        SDL_RenderCopy(r, pt, NULL, &(SDL_Rect){ 8, 8, picture->w, picture->h });
        SDL_RenderCopy(r, tt, NULL, &(SDL_Rect){ 44, 8, text->w, text->h });
        filledCircleRGBA(r, 130, 56, 10, 0, 200, 0, 255);
        SDL_RenderPresent(r);
        printf("ready\n");
        fflush(stdout);
        if (!SDL_WaitEvent(&e)) break;
        while (e.type != SDL_QUIT && e.type != SDL_WINDOWEVENT && SDL_WaitEvent(&e)) {}
        if (e.type == SDL_QUIT) break;
    }
    SDL_DestroyTexture(pt);
    SDL_DestroyTexture(tt);
    SDL_FreeSurface(picture);
    SDL_FreeSurface(text);
    TTF_CloseFont(font);
    TTF_Quit();
    SDL_DestroyRenderer(r);
    SDL_DestroyWindow(win);
    SDL_Quit();
    printf("PASS\n");
    return 0;
}
