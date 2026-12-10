/*
  OSSys's own additions to SDL 2, for programs that want the desktop's menus. Installed beside
  SDL's headers (include/SDL2/SDL_ossys.h); `SDL_OSSYS` says they are there.

  A program's windows on the desktop have no menu of their own: the menu button (the right, or
  the middle) reaches the program as a mouse button. A program that wants a menu shows one in
  answer, with SDL_OSSYS_ShowMenu; it opens where the menu button was last pressed. When the user
  chooses an entry, an event of type SDL_OSSYS_MenuEventType() arrives: `user.code` is the entry's
  index in the list given, and `user.data1` what was typed in it (an entry with a field), or NULL;
  the program SDL_free's data1. Nothing arrives if the menu is dismissed.

  Files dropped on a window (from a Filer viewer) arrive as SDL's own SDL_DROPFILE events, one a
  file, then SDL_DROPCOMPLETE.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl2), under SDL's own zlib licence.
*/
#ifndef SDL_ossys_h_
#define SDL_ossys_h_

#include "SDL_stdinc.h"

#define SDL_OSSYS 1

#ifdef __cplusplus
extern "C" {
#endif

typedef struct SDL_OSSYS_MenuEntry
{
    const char *text;
    int parent;          /* -1 at the top; else the index of the entry this is in the submenu of */
    const char *field;   /* NULL; or the entry is a field to type in, holding this text at first (Return chooses) */
    SDL_bool disabled;   /* greyed: cannot be chosen */
    SDL_bool ticked;
    SDL_bool separator;  /* a line under it */
} SDL_OSSYS_MenuEntry;

/* 0, or -1 with SDL_GetError (not on the desktop, or the video subsystem is not up). */
extern DECLSPEC int SDLCALL SDL_OSSYS_ShowMenu(const char *title, const SDL_OSSYS_MenuEntry *entries, int n);

/* The event type a choice comes as (registered the first time it is asked for). */
extern DECLSPEC Uint32 SDLCALL SDL_OSSYS_MenuEventType(void);

#ifdef __cplusplus
}
#endif

#endif /* SDL_ossys_h_ */
