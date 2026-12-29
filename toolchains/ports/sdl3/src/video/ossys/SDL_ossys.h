/*
  OSSys's own additions to SDL 3, for programs that want the desktop's menus or its scaling. Installed
  beside SDL's headers (<SDL3/SDL_ossys.h>); `SDL_OSSYS` says they are there. They are SDL 2's
  (toolchains/ports/sdl2), with SDL 3's way of answering: true, or false with SDL_GetError.

  A program's windows on the desktop have no menu of their own: the menu button (the right, or
  the middle) reaches the program as a mouse button. A program that wants a menu shows one in
  answer, with SDL_OSSYS_ShowMenu; it opens where the menu button was last pressed. When the user
  chooses an entry, an event of type SDL_OSSYS_MenuEventType() arrives: `user.code` is the entry's
  index in the list given, and `user.data1` what was typed in it (an entry with a field), or NULL;
  the program SDL_free's data1. Nothing arrives if the menu is dismissed.

  Files dropped on a window (from a Filer viewer) arrive as SDL's own SDL_EVENT_DROP_FILE events, one a
  file, then SDL_EVENT_DROP_COMPLETE.

  A picture smaller than its window: SDL_OSSYS_PresentPicture shows `pixels` (`w` by `h`, in
  SDL_PIXELFORMAT_XBGR8888, ABGR8888, XRGB8888 or ARGB8888; alpha is not used) in the window in place
  of its surface, scaled by the desktop and not by the program: as the picture standing in the
  rectangle `where` of the window, in the window's points (NULL: all of it), so in that rectangle's
  shape whatever the pixels' own (320 by 200 in 800 by 600 is shown 4 to 3), `smooth` or with sharp
  pixels. The desktop's window is then the user's to size (the picture is scaled in it, with bars
  where its shape differs), a picture of a new size does not resize it, and SDL's window keeps the
  size the program gave it: mouse positions arrive in its points, as if the picture stood in `where`.
  false where it cannot be done (not on the desktop, an older desktop, an OpenGL ES window, or
  SDL_OSSYS_PICTURE=0 in the environment or as a hint): the program then scales for itself, as it
  would elsewhere. Drawing to the window by SDL's own calls afterwards ends it.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl3), under SDL's own zlib licence.
*/
#ifndef SDL_ossys_h_
#define SDL_ossys_h_

#include <SDL3/SDL_stdinc.h>
#include <SDL3/SDL_rect.h>
#include <SDL3/SDL_video.h>

#include <SDL3/SDL_begin_code.h>

#define SDL_OSSYS 1

#ifdef __cplusplus
extern "C" {
#endif

typedef struct SDL_OSSYS_MenuEntry
{
    const char *text;
    int parent;          /* -1 at the top; else the index of the entry this is in the submenu of */
    const char *field;   /* NULL; or the entry is a field to type in, holding this text at first (Return chooses) */
    bool disabled;       /* greyed: cannot be chosen */
    bool ticked;
    bool separator;      /* a line under it */
} SDL_OSSYS_MenuEntry;

/* false with SDL_GetError if there is no desktop, or the video subsystem is not up. */
extern SDL_DECLSPEC bool SDLCALL SDL_OSSYS_ShowMenu(const char *title, const SDL_OSSYS_MenuEntry *entries, int n);

/* The event type a choice comes as (registered the first time it is asked for). */
extern SDL_DECLSPEC Uint32 SDLCALL SDL_OSSYS_MenuEventType(void);

/* false with SDL_GetError: the caller then draws to the window as it would elsewhere. */
extern SDL_DECLSPEC bool SDLCALL SDL_OSSYS_PresentPicture(SDL_Window *window, const void *pixels, int w, int h, int pitch, SDL_PixelFormat format, const SDL_Rect *where, bool smooth);

#ifdef __cplusplus
}
#endif

#include <SDL3/SDL_close_code.h>

#endif /* SDL_ossys_h_ */
