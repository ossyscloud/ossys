/*
  OSSys video driver for SDL2: the event pump. The hop's events (SDL_ossyshop.h) become SDL's:
  keys through a table from the DOM's KeyboardEvent.code to SDL's scancodes, text, the pointer,
  the wheel, and what happens to windows.

  This file is part of OSSys's port of SDL (toolchains/ports/sdl2), under SDL's own zlib licence.
*/
#include "../../SDL_internal.h"

#ifdef SDL_VIDEO_DRIVER_OSSYS

#include "../../events/SDL_events_c.h"
#include "../../events/SDL_dropevents_c.h"
#include "../../events/SDL_keyboard_c.h"
#include "../../events/SDL_mouse_c.h"
#include "../../events/SDL_windowevents_c.h"
#include "../SDL_sysvideo.h"
#include "SDL_ossysvideo.h"
#include "SDL_ossys.h"

/* The DOM's names for the physical keys (the UI Events KeyboardEvent code values), with the
   older names some browsers still give ("OSLeft"). */
static const struct
{
    const char *code;
    SDL_Scancode scancode;
} codes[] = {
    { "KeyA", SDL_SCANCODE_A }, { "KeyB", SDL_SCANCODE_B }, { "KeyC", SDL_SCANCODE_C }, { "KeyD", SDL_SCANCODE_D },
    { "KeyE", SDL_SCANCODE_E }, { "KeyF", SDL_SCANCODE_F }, { "KeyG", SDL_SCANCODE_G }, { "KeyH", SDL_SCANCODE_H },
    { "KeyI", SDL_SCANCODE_I }, { "KeyJ", SDL_SCANCODE_J }, { "KeyK", SDL_SCANCODE_K }, { "KeyL", SDL_SCANCODE_L },
    { "KeyM", SDL_SCANCODE_M }, { "KeyN", SDL_SCANCODE_N }, { "KeyO", SDL_SCANCODE_O }, { "KeyP", SDL_SCANCODE_P },
    { "KeyQ", SDL_SCANCODE_Q }, { "KeyR", SDL_SCANCODE_R }, { "KeyS", SDL_SCANCODE_S }, { "KeyT", SDL_SCANCODE_T },
    { "KeyU", SDL_SCANCODE_U }, { "KeyV", SDL_SCANCODE_V }, { "KeyW", SDL_SCANCODE_W }, { "KeyX", SDL_SCANCODE_X },
    { "KeyY", SDL_SCANCODE_Y }, { "KeyZ", SDL_SCANCODE_Z },
    { "Digit1", SDL_SCANCODE_1 }, { "Digit2", SDL_SCANCODE_2 }, { "Digit3", SDL_SCANCODE_3 }, { "Digit4", SDL_SCANCODE_4 },
    { "Digit5", SDL_SCANCODE_5 }, { "Digit6", SDL_SCANCODE_6 }, { "Digit7", SDL_SCANCODE_7 }, { "Digit8", SDL_SCANCODE_8 },
    { "Digit9", SDL_SCANCODE_9 }, { "Digit0", SDL_SCANCODE_0 },
    { "Enter", SDL_SCANCODE_RETURN }, { "Escape", SDL_SCANCODE_ESCAPE }, { "Backspace", SDL_SCANCODE_BACKSPACE },
    { "Tab", SDL_SCANCODE_TAB }, { "Space", SDL_SCANCODE_SPACE },
    { "Minus", SDL_SCANCODE_MINUS }, { "Equal", SDL_SCANCODE_EQUALS }, { "BracketLeft", SDL_SCANCODE_LEFTBRACKET },
    { "BracketRight", SDL_SCANCODE_RIGHTBRACKET }, { "Backslash", SDL_SCANCODE_BACKSLASH },
    { "Semicolon", SDL_SCANCODE_SEMICOLON }, { "Quote", SDL_SCANCODE_APOSTROPHE }, { "Backquote", SDL_SCANCODE_GRAVE },
    { "Comma", SDL_SCANCODE_COMMA }, { "Period", SDL_SCANCODE_PERIOD }, { "Slash", SDL_SCANCODE_SLASH },
    { "IntlBackslash", SDL_SCANCODE_NONUSBACKSLASH }, { "CapsLock", SDL_SCANCODE_CAPSLOCK },
    { "F1", SDL_SCANCODE_F1 }, { "F2", SDL_SCANCODE_F2 }, { "F3", SDL_SCANCODE_F3 }, { "F4", SDL_SCANCODE_F4 },
    { "F5", SDL_SCANCODE_F5 }, { "F6", SDL_SCANCODE_F6 }, { "F7", SDL_SCANCODE_F7 }, { "F8", SDL_SCANCODE_F8 },
    { "F9", SDL_SCANCODE_F9 }, { "F10", SDL_SCANCODE_F10 }, { "F11", SDL_SCANCODE_F11 }, { "F12", SDL_SCANCODE_F12 },
    { "F13", SDL_SCANCODE_F13 }, { "F14", SDL_SCANCODE_F14 }, { "F15", SDL_SCANCODE_F15 }, { "F16", SDL_SCANCODE_F16 },
    { "F17", SDL_SCANCODE_F17 }, { "F18", SDL_SCANCODE_F18 }, { "F19", SDL_SCANCODE_F19 }, { "F20", SDL_SCANCODE_F20 },
    { "F21", SDL_SCANCODE_F21 }, { "F22", SDL_SCANCODE_F22 }, { "F23", SDL_SCANCODE_F23 }, { "F24", SDL_SCANCODE_F24 },
    { "PrintScreen", SDL_SCANCODE_PRINTSCREEN }, { "ScrollLock", SDL_SCANCODE_SCROLLLOCK }, { "Pause", SDL_SCANCODE_PAUSE },
    { "Insert", SDL_SCANCODE_INSERT }, { "Home", SDL_SCANCODE_HOME }, { "PageUp", SDL_SCANCODE_PAGEUP },
    { "Delete", SDL_SCANCODE_DELETE }, { "End", SDL_SCANCODE_END }, { "PageDown", SDL_SCANCODE_PAGEDOWN },
    { "ArrowRight", SDL_SCANCODE_RIGHT }, { "ArrowLeft", SDL_SCANCODE_LEFT }, { "ArrowDown", SDL_SCANCODE_DOWN },
    { "ArrowUp", SDL_SCANCODE_UP },
    { "NumLock", SDL_SCANCODE_NUMLOCKCLEAR }, { "NumpadDivide", SDL_SCANCODE_KP_DIVIDE },
    { "NumpadMultiply", SDL_SCANCODE_KP_MULTIPLY }, { "NumpadSubtract", SDL_SCANCODE_KP_MINUS },
    { "NumpadAdd", SDL_SCANCODE_KP_PLUS }, { "NumpadEnter", SDL_SCANCODE_KP_ENTER },
    { "Numpad1", SDL_SCANCODE_KP_1 }, { "Numpad2", SDL_SCANCODE_KP_2 }, { "Numpad3", SDL_SCANCODE_KP_3 },
    { "Numpad4", SDL_SCANCODE_KP_4 }, { "Numpad5", SDL_SCANCODE_KP_5 }, { "Numpad6", SDL_SCANCODE_KP_6 },
    { "Numpad7", SDL_SCANCODE_KP_7 }, { "Numpad8", SDL_SCANCODE_KP_8 }, { "Numpad9", SDL_SCANCODE_KP_9 },
    { "Numpad0", SDL_SCANCODE_KP_0 }, { "NumpadDecimal", SDL_SCANCODE_KP_PERIOD }, { "NumpadEqual", SDL_SCANCODE_KP_EQUALS },
    { "NumpadComma", SDL_SCANCODE_KP_COMMA }, { "NumpadParenLeft", SDL_SCANCODE_KP_LEFTPAREN },
    { "NumpadParenRight", SDL_SCANCODE_KP_RIGHTPAREN }, { "NumpadBackspace", SDL_SCANCODE_KP_BACKSPACE },
    { "NumpadClear", SDL_SCANCODE_KP_CLEAR }, { "NumpadClearEntry", SDL_SCANCODE_KP_CLEARENTRY },
    { "NumpadMemoryStore", SDL_SCANCODE_KP_MEMSTORE }, { "NumpadMemoryRecall", SDL_SCANCODE_KP_MEMRECALL },
    { "NumpadMemoryClear", SDL_SCANCODE_KP_MEMCLEAR }, { "NumpadMemoryAdd", SDL_SCANCODE_KP_MEMADD },
    { "NumpadMemorySubtract", SDL_SCANCODE_KP_MEMSUBTRACT },
    { "ContextMenu", SDL_SCANCODE_APPLICATION }, { "Power", SDL_SCANCODE_POWER }, { "Help", SDL_SCANCODE_HELP },
    { "Undo", SDL_SCANCODE_UNDO }, { "Cut", SDL_SCANCODE_CUT }, { "Copy", SDL_SCANCODE_COPY }, { "Paste", SDL_SCANCODE_PASTE },
    { "Find", SDL_SCANCODE_FIND }, { "Again", SDL_SCANCODE_AGAIN }, { "Props", SDL_SCANCODE_MENU }, { "Select", SDL_SCANCODE_SELECT },
    { "Open", SDL_SCANCODE_EXECUTE },
    { "AudioVolumeMute", SDL_SCANCODE_MUTE }, { "AudioVolumeUp", SDL_SCANCODE_VOLUMEUP },
    { "AudioVolumeDown", SDL_SCANCODE_VOLUMEDOWN }, { "VolumeMute", SDL_SCANCODE_MUTE }, { "VolumeUp", SDL_SCANCODE_VOLUMEUP },
    { "VolumeDown", SDL_SCANCODE_VOLUMEDOWN },
    { "IntlRo", SDL_SCANCODE_INTERNATIONAL1 }, { "KanaMode", SDL_SCANCODE_INTERNATIONAL2 }, { "IntlYen", SDL_SCANCODE_INTERNATIONAL3 },
    { "Convert", SDL_SCANCODE_INTERNATIONAL4 }, { "NonConvert", SDL_SCANCODE_INTERNATIONAL5 },
    { "Lang1", SDL_SCANCODE_LANG1 }, { "Lang2", SDL_SCANCODE_LANG2 }, { "Lang3", SDL_SCANCODE_LANG3 },
    { "Lang4", SDL_SCANCODE_LANG4 }, { "Lang5", SDL_SCANCODE_LANG5 },
    { "ControlLeft", SDL_SCANCODE_LCTRL }, { "ShiftLeft", SDL_SCANCODE_LSHIFT }, { "AltLeft", SDL_SCANCODE_LALT },
    { "MetaLeft", SDL_SCANCODE_LGUI }, { "OSLeft", SDL_SCANCODE_LGUI },
    { "ControlRight", SDL_SCANCODE_RCTRL }, { "ShiftRight", SDL_SCANCODE_RSHIFT }, { "AltRight", SDL_SCANCODE_RALT },
    { "MetaRight", SDL_SCANCODE_RGUI }, { "OSRight", SDL_SCANCODE_RGUI },
    { "MediaTrackNext", SDL_SCANCODE_AUDIONEXT }, { "MediaTrackPrevious", SDL_SCANCODE_AUDIOPREV },
    { "MediaStop", SDL_SCANCODE_AUDIOSTOP }, { "MediaPlayPause", SDL_SCANCODE_AUDIOPLAY },
    { "MediaSelect", SDL_SCANCODE_MEDIASELECT }, { "LaunchMediaPlayer", SDL_SCANCODE_MEDIASELECT },
    { "MediaRewind", SDL_SCANCODE_AUDIOREWIND }, { "MediaFastForward", SDL_SCANCODE_AUDIOFASTFORWARD },
    { "LaunchMail", SDL_SCANCODE_MAIL }, { "LaunchApp2", SDL_SCANCODE_CALCULATOR }, { "LaunchApp1", SDL_SCANCODE_COMPUTER },
    { "BrowserSearch", SDL_SCANCODE_AC_SEARCH }, { "BrowserHome", SDL_SCANCODE_AC_HOME }, { "BrowserBack", SDL_SCANCODE_AC_BACK },
    { "BrowserForward", SDL_SCANCODE_AC_FORWARD }, { "BrowserStop", SDL_SCANCODE_AC_STOP },
    { "BrowserRefresh", SDL_SCANCODE_AC_REFRESH }, { "BrowserFavorites", SDL_SCANCODE_AC_BOOKMARKS },
    { "BrightnessDown", SDL_SCANCODE_BRIGHTNESSDOWN }, { "BrightnessUp", SDL_SCANCODE_BRIGHTNESSUP },
    { "Eject", SDL_SCANCODE_EJECT }, { "Sleep", SDL_SCANCODE_SLEEP },
};

SDL_Scancode OSSYS_ScancodeFromCode(const char *code)
{
    size_t i;
    if (!code || !code[0]) {
        return SDL_SCANCODE_UNKNOWN;
    }
    for (i = 0; i < SDL_arraysize(codes); i++) {
        if (SDL_strcmp(codes[i].code, code) == 0) {
            return codes[i].scancode;
        }
    }
    return SDL_SCANCODE_UNKNOWN;
}

/* The layout, learnt as keys are pressed: a letter key that types another letter unshifted
   (an AZERTY "KeyQ" types "a") has that letter as its keycode, so that shortcuts named by
   letter work in any layout, as they do on other platforms. Only letters: SDL keeps the
   number row and the rest as the US layout has them. */
static void learn_layout(SDL_Scancode scancode, const OSSYS_HopEvent *e)
{
    SDL_Keycode keycode;
    char ch = e->key[0];
    if (scancode < SDL_SCANCODE_A || scancode > SDL_SCANCODE_Z || e->key[1] != '\0' || (e->mods & (OSSYS_HOP_MOD_SHIFT | OSSYS_HOP_MOD_CTRL | OSSYS_HOP_MOD_ALT | OSSYS_HOP_MOD_META))) {
        return;
    }
    if (ch < 'a' || ch > 'z') {
        return;
    }
    keycode = (SDL_Keycode)ch;
    if (SDL_GetKeyFromScancode(scancode) != keycode) {
        SDL_SetKeymap(scancode, &keycode, 1, SDL_TRUE);
    }
}

static SDL_Window *window_of(_THIS, Uint32 surface)
{
    SDL_Window *window;
    if (surface == 0) {
        return NULL;
    }
    for (window = _this->windows; window; window = window->next) {
        OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
        if (data && data->surface && data->surface_id == surface) {
            return window;
        }
    }
    return NULL;
}

static void handle(_THIS, const OSSYS_HopEvent *e)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    SDL_Window *window = window_of(_this, e->surface);
    SDL_Scancode scancode;

    if (e->kind == OSSYS_HOP_QUIT) {
        SDL_SendQuit();
        return;
    }
    if (e->kind == OSSYS_HOP_MENU_CHOICE) {
        SDL_Event choice;
        SDL_zero(choice);
        choice.type = SDL_OSSYS_MenuEventType();
        choice.user.code = e->button;
        choice.user.data1 = e->data ? SDL_strdup(e->data) : NULL;
        if (choice.type == (Uint32)-1 || SDL_PushEvent(&choice) <= 0) {
            SDL_free(choice.user.data1);
        }
        return;
    }
    if (!window) {
        return;
    }
    switch (e->kind) {
    case OSSYS_HOP_DROP_FILE:
        /* (SDL sends SDL_DROPBEGIN before the first.) */
        SDL_SendDropFile(window, e->data);
        if (e->clicks == 1) {
            SDL_SendDropComplete(window);
        }
        break;
    case OSSYS_HOP_KEY_DOWN:
    case OSSYS_HOP_KEY_UP:
        scancode = OSSYS_ScancodeFromCode(e->code);
        if (scancode == SDL_SCANCODE_UNKNOWN) {
            break;
        }
        if (SDL_GetKeyboardFocus() != window) {
            SDL_SetKeyboardFocus(window);
        }
        if (e->kind == OSSYS_HOP_KEY_DOWN) {
            learn_layout(scancode, e);
        }
        /* (SDL marks a down for a key already down as a repeat itself.) */
        SDL_SendKeyboardKey(e->kind == OSSYS_HOP_KEY_DOWN ? SDL_PRESSED : SDL_RELEASED, scancode);
        break;
    case OSSYS_HOP_TEXT:
        if (e->text[0]) {
            SDL_SendKeyboardText(e->text);
        }
        break;
    case OSSYS_HOP_MOTION:
        if (SDL_GetMouseFocus() != window) {
            SDL_SetMouseFocus(window);
        }
        /* In relative mode the movement itself (the pointer is locked: its position does not change). */
        if (SDL_GetMouse()->relative_mode) {
            SDL_SendMouseMotion(window, 0, 1, (int)e->dx, (int)e->dy);
        } else {
            SDL_SendMouseMotion(window, 0, 0, e->x, e->y);
        }
        break;
    case OSSYS_HOP_BUTTON_DOWN:
    case OSSYS_HOP_BUTTON_UP:
        if (SDL_GetMouseFocus() != window) {
            SDL_SetMouseFocus(window);
        }
        /* The button is where the event says: the page sends movement at most once a frame, so a
           press can come before the movement that led to it, and SDL puts a press at the last
           position it was told. (In relative mode the pointer does not move.) */
        if (!SDL_GetMouse()->relative_mode && (SDL_GetMouse()->x != e->x || SDL_GetMouse()->y != e->y)) {
            SDL_SendMouseMotion(window, 0, 0, e->x, e->y);
        }
        SDL_SendMouseButtonClicks(window, 0, e->kind == OSSYS_HOP_BUTTON_DOWN ? SDL_PRESSED : SDL_RELEASED, (Uint8)e->button, e->clicks > 0 ? e->clicks : 1);
        break;
    case OSSYS_HOP_WHEEL:
        SDL_SendMouseWheel(window, 0, e->dx, e->dy, SDL_MOUSEWHEEL_NORMAL);
        break;
    case OSSYS_HOP_ENTER:
        SDL_SetMouseFocus(window);
        break;
    case OSSYS_HOP_LEAVE:
        if (SDL_GetMouseFocus() == window) {
            SDL_SetMouseFocus(NULL);
        }
        break;
    case OSSYS_HOP_FOCUS_IN:
        SDL_SetKeyboardFocus(window);
        break;
    case OSSYS_HOP_FOCUS_OUT:
        if (SDL_GetKeyboardFocus() == window) {
            SDL_SetKeyboardFocus(NULL);
        }
        break;
    case OSSYS_HOP_RESIZED:
        SDL_SendWindowEvent(window, SDL_WINDOWEVENT_RESIZED, e->x, e->y);
        break;
    case OSSYS_HOP_CLOSE:
        SDL_SendWindowEvent(window, SDL_WINDOWEVENT_CLOSE, 0, 0);
        break;
    case OSSYS_HOP_HIDDEN:
        /* Out of sight (iconised, another workspace, a tab behind another, the browser's tab hidden): minimized, as
           other platforms say it, so a program may stop drawing or pause (fullscreen is left as it is: the device's quirk). */
        SDL_SendWindowEvent(window, SDL_WINDOWEVENT_MINIMIZED, 0, 0);
        break;
    case OSSYS_HOP_SHOWN:
        SDL_SendWindowEvent(window, SDL_WINDOWEVENT_RESTORED, 0, 0);
        break;
    case OSSYS_HOP_FULLSCREEN_ENDED:
        /* The user left full screen (or the desktop would not give it): as if the program had. It hears the resize. */
        SDL_SetWindowFullscreen(window, 0);
        break;
    case OSSYS_HOP_CLOSED: {
        /* The desktop closed it: it is hidden now (showing it again makes another), and the program is asked to close it. */
        OSSYS_WindowData *data = (OSSYS_WindowData *)window->driverdata;
        video->hop->surface_destroy(data->surface);
        data->surface = NULL;
        data->surface_id = 0;
        SDL_SendWindowEvent(window, SDL_WINDOWEVENT_HIDDEN, 0, 0);
        SDL_SendWindowEvent(window, SDL_WINDOWEVENT_CLOSE, 0, 0);
        break;
    }
    default:
        break;
    }
}

void OSSYS_PumpEvents(_THIS)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    OSSYS_HopEvent e;
    while (video->hop->events_poll(&e)) {
        handle(_this, &e);
        SDL_free(e.data);
    }
}

int OSSYS_WaitEventTimeout(_THIS, int timeout)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    int r = video->hop->events_wait(timeout);
    if (r <= 0) {
        return r;
    }
    OSSYS_PumpEvents(_this);
    return 1;
}

void OSSYS_SendWakeupEvent(_THIS, SDL_Window *window)
{
    OSSYS_VideoData *video = (OSSYS_VideoData *)_this->driverdata;
    (void)window;
    video->hop->events_wake();
}

/* SDL_ossys.h: the desktop's menus. */
static Uint32 menu_event_type;

Uint32 SDL_OSSYS_MenuEventType(void)
{
    if (!menu_event_type) {
        menu_event_type = SDL_RegisterEvents(1);
    }
    return menu_event_type;
}

int SDL_OSSYS_ShowMenu(const char *title, const SDL_OSSYS_MenuEntry *entries, int n)
{
    SDL_VideoDevice *video = SDL_GetVideoDevice();
    if (!video || !video->driverdata || ((OSSYS_VideoData *)video->driverdata)->hop != &OSSYS_hop_wimp) {
        return SDL_SetError("ossys: menus need the desktop (the \"ossys\" video driver)");
    }
    SDL_OSSYS_MenuEventType();
    return OSSYS_WimpShowMenu(title, entries, n);
}

#endif /* SDL_VIDEO_DRIVER_OSSYS */
