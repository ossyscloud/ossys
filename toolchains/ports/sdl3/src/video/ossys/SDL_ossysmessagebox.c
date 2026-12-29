/*
  OSSys video driver for SDL3: message boxes (SDL_ShowMessageBox, SDL_ShowSimpleMessageBox), as boxes
  of the desktop's. They work with or without the video subsystem, as SDL says they must: a program
  may have nothing else to show why it will not start.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl3), under SDL's own zlib licence.
*/
#include "SDL_ossysvideo.h"

#ifdef SDL_VIDEO_DRIVER_OSSYS

#include "ossys.h"
#include "ossys/abi.h"

/* Shows the box and waits for its button. What else the desktop sends the program meanwhile is let go: a
   message box is modal, and SDL has already let go of the keys, the buttons and the pointer for it. (Were the
   answer awaited elsewhere, another thread would have to read the same queue.) */
bool OSSYS_ShowMessageBox(const SDL_MessageBoxData *data, int *button)
{
    ossys_handle wimp, box;
    ossys_desktop_error_t error;
    ossys_string_option_t field = { false, NULL };
    ossys_string_list_t buttons;
    const char *names[8];
    uint32_t id = 0, i;
    bool waiting = true;

    if (ossys_lookup(OSSYS_DESKTOP_WIMP, &wimp) != 0) {
        return SDL_SetError("ossys: no desktop (%s)", ossys_error());
    }
    buttons.items = names;
    buttons.len = (uint32_t)SDL_min(data->numbuttons, (int)SDL_arraysize(names));
    for (i = 0; i < buttons.len; i++) {
        names[i] = data->buttons[i].text ? data->buttons[i].text : "";
    }
    if (ossys_desktop_wimp_create_box(wimp, data->title ? data->title : "", data->message ? data->message : "", field, buttons, &box, &error) != 0) {
        ossys_drop(wimp);
        return SDL_SetError("ossys: %s", ossys_error());
    }
    ossys_desktop_window_id(box, &id);
    *button = -1; /* (closed without a button) */
    while (waiting) {
        ossys_desktop_input_event_list_t list;
        ossys_release();
        if (ossys_desktop_wimp_poll_input(wimp, -1, 32, &list, NULL) != 0) {
            break;
        }
        for (i = 0; i < list.len; i++) {
            const ossys_desktop_event_t *e = &list.items[i].event;
            if (e->kind == OSSYS_DESKTOP_EVENT_KIND_QUIT_REQUEST) {
                ossys_desktop_wimp_answer_quit(wimp, true);
            } else if (e->target == id && e->kind == OSSYS_DESKTOP_EVENT_KIND_BOX_CHOICE) {
                if (e->index >= 0 && e->index < data->numbuttons) {
                    *button = data->buttons[e->index].buttonID;
                }
                waiting = false;
            } else if (e->target == id && e->kind == OSSYS_DESKTOP_EVENT_KIND_WINDOW_CLOSED) {
                waiting = false;
            }
        }
    }
    ossys_release();
    ossys_drop(box);
    ossys_drop(wimp);
    return true;
}

#endif /* SDL_VIDEO_DRIVER_OSSYS */
