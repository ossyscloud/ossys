/*
  OSSys video driver for SDL3: what lets the last hop (SDL_ossyshop.h, SDL_ossyshop_wimp.c and
  SDL_ossyshop_null.c, which are toolchains/ports/sdl2's and are shared with it, copied here as they
  are when SDL is built) compile against SDL 3. The recipe includes this before those two .c files and
  nothing else: the rest of the driver is written for SDL 3.

  SDL 3's own SDL_oldnames.h (SDL_ENABLE_OLD_NAMES, which the recipe defines for them) gives the
  names that only changed. What is here changed its meaning: SDL 3's calls return true for success,
  and the hop's return 0 for it and -1 for failure.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl3), under SDL's own zlib licence.
*/
#ifndef SDL_ossyscompat_h_
#define SDL_ossyscompat_h_

#include "../../SDL_internal.h"

#ifndef SDL_ENABLE_OLD_NAMES
#error "compile the shared hop with SDL_ENABLE_OLD_NAMES"
#endif

/* (`return SDL_SetError(...)` is how the hop says -1.) */
static inline int OSSYS_Failed(bool no)
{
    (void)no;
    return -1;
}
#define SDL_SetError(...) OSSYS_Failed(SDL_SetError(__VA_ARGS__))
#define SDL_OutOfMemory() OSSYS_Failed(SDL_OutOfMemory())

/* (SDL 2's clock: 32 bits of milliseconds, whose differences are right when it wraps.) */
#define SDL_GetTicks() ((Uint32)SDL_GetTicks())

/* SDL 2's semaphores say how a wait ended with a number. */
#undef SDL_SemWait
#undef SDL_SemWaitTimeout
#define SDL_MUTEX_TIMEDOUT 1
#define SDL_SemWait(sem) (SDL_WaitSemaphore(sem), 0)
#define SDL_SemWaitTimeout(sem, ms) (SDL_WaitSemaphoreTimeout(sem, (Sint32)(ms)) ? 0 : SDL_MUTEX_TIMEDOUT)

#endif /* SDL_ossyscompat_h_ */
