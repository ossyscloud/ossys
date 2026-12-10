/* ver: SDL initialises in OSSys, every subsystem, with the null video driver (no desktop in
   these tests) and whatever audio there is, and answers the questions programs ask first.
   Lines starting "info" vary between machines; the rest are checked. Ends "PASS". */
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include "SDL.h"

static int failures;
#define CHECK(cond, ...) do { if (!(cond)) { printf("FAIL %s: ", #cond); printf(__VA_ARGS__); printf("\n"); failures++; } } while (0)

int main(void)
{
    SDL_version compiled, linked;
    SDL_DisplayMode mode;
    SDL_Rect bounds;
    char *base, *pref;
    struct stat st;
    int i, secs, pct;

    SDL_VERSION(&compiled);
    SDL_GetVersion(&linked);
    printf("SDL %d.%d.%d (headers %d.%d.%d)\n", linked.major, linked.minor, linked.patch, compiled.major, compiled.minor, compiled.patch);
    CHECK(linked.major == 2 && linked.minor == 32 && linked.patch == 10, "linked %d.%d.%d", linked.major, linked.minor, linked.patch);
    printf("platform %s\n", SDL_GetPlatform());

    printf("video drivers:");
    for (i = 0; i < SDL_GetNumVideoDrivers(); i++) printf(" %s", SDL_GetVideoDriver(i));
    printf("\naudio drivers:");
    for (i = 0; i < SDL_GetNumAudioDrivers(); i++) printf(" %s", SDL_GetAudioDriver(i));
    printf("\n");

    SDL_SetHint(SDL_HINT_VIDEODRIVER, "ossys_null");
    if (SDL_Init(SDL_INIT_EVERYTHING) != 0) {
        printf("FAIL SDL_Init: %s\n", SDL_GetError());
        return 1;
    }
    printf("video %s, audio %s\n", SDL_GetCurrentVideoDriver(), SDL_GetCurrentAudioDriver() ? SDL_GetCurrentAudioDriver() : "(none)");
    CHECK(strcmp(SDL_GetCurrentVideoDriver(), "ossys_null") == 0, "%s", SDL_GetCurrentVideoDriver());

    CHECK(SDL_GetNumVideoDisplays() == 1, "%d displays", SDL_GetNumVideoDisplays());
    CHECK(SDL_GetDesktopDisplayMode(0, &mode) == 0, "%s", SDL_GetError());
    printf("display %dx%d %d Hz %s, %d modes\n", mode.w, mode.h, mode.refresh_rate, SDL_GetPixelFormatName(mode.format), SDL_GetNumDisplayModes(0));
    CHECK(mode.w == 1024 && mode.h == 768 && mode.format == SDL_PIXELFORMAT_XBGR8888, "mode");
    CHECK(SDL_GetDisplayBounds(0, &bounds) == 0 && bounds.w == 1024 && bounds.h == 768, "bounds");

    printf("joysticks %d, haptics %d, sensors %d\n", SDL_NumJoysticks(), SDL_NumHaptics(), SDL_NumSensors());
    CHECK(SDL_NumJoysticks() == 0 && SDL_NumHaptics() == 0 && SDL_NumSensors() == 0, "devices");

    printf("info cpus %d, ram %d MB, cache line %d\n", SDL_GetCPUCount(), SDL_GetSystemRAM(), SDL_GetCPUCacheLineSize());
    CHECK(SDL_GetCPUCount() >= 1, "cpus");
    CHECK(SDL_GetSystemRAM() > 0, "ram");

    printf("power %d\n", (int)SDL_GetPowerInfo(&secs, &pct));
    CHECK(SDL_GetPowerInfo(NULL, NULL) == SDL_POWERSTATE_UNKNOWN, "power");

    base = SDL_GetBasePath();
    printf("base path %s\n", base ? base : SDL_GetError());
    CHECK(base && strcmp(base, "/bin/") == 0, "base path");
    pref = SDL_GetPrefPath("OSSys Test", "ver");
    printf("pref path %s\n", pref ? pref : SDL_GetError());
    CHECK(pref && stat(pref, &st) == 0 && S_ISDIR(st.st_mode), "pref path made");
    SDL_free(base);
    SDL_free(pref);

    {
        char *locale = NULL;
        SDL_Locale *l = SDL_GetPreferredLocales();
        if (l) locale = l[0].language ? (char *)l[0].language : NULL;
        printf("info locale %s\n", locale ? locale : "(none)");
        SDL_free(l);
    }

    SDL_Quit();
    CHECK(SDL_WasInit(0) == 0, "quit");
    if (failures) return 1;
    printf("PASS\n");
    return 0;
}
