"""ossys.wimp: windows, icons and menus for desktop programs.

    from ossys import wimp

    win = wimp.create_text("Notes")
    win.set_text("hello")
    while True:
        event = wimp.poll()                 # waits for something to happen
        if event["kind"] == "window-closed":
            break

The desktop never waits for a program. It moves, resizes and closes windows itself, and a
program hears about what happened when it next calls poll(). An event is a dict:

    kind     "icon-click", "window-closed", "close-request", "window-focus", "window-changed",
             "item-click", "item-open", "window-menu", "menu-choice", "item-drop", "item-sent",
             "box-choice", "file-offered", "quit-request", "save-typed", "pointer-down",
             "pointer-up", "pointer-move", "key-press", "window-resized", "form-button", "form-changed",
             "help", "document-link", "frame-state", "option-changed", "windows-changed",
             "workspace-changed", "file-chosen", "handed", or "none"
    target   the id of the window or icon it is about (win.id())
    button   1 select, 2 menu (there are two mouse buttons: no adjust)
    index    which item or menu entry, or -1
    text     for item-drop and item-sent, what was dropped or where it went; for box-choice,
             what was typed; for file-offered, the file to open; for help, what is under
             the pointer; for document-link, where the link leads; for frame-state,
             "loaded" or "refused"; for option-changed, the option's name
    shift    whether Shift was held, for clicks and pointer events (for those, text is
             "ctrl" if Ctrl was held, and a pointer-down's index is 2 on a double-click)
    x, y     where, for pointer events; the new size, for window-resized

Windows and icons are handles: their methods are those of the interface
ossys:desktop/wimp (set_title, set_text, get_text, set_items, close, ...).
"""

import _ossys

import ossys

__all__ = ["create_applet", "watch_options", "theme", "create_document", "open_url", "set_bottom_bar", "set_toolbar", "create_text", "create_icons", "create_save", "choose_file", "ask_file", "create_terminal", "create_console", "create_box", "create_form", "set_controls", "get_option", "set_option", "supply", "supply_theme", "create_table", "create_canvas", "Picture", "Surface", "screen_density", "poll_input", "answer_quit", "create_icon", "take_icons", "show_menu", "claim_files", "offer_file", "hand", "receive_handed", "take_handed", "takes_reply", "hand_back", "send_saves", "save_through", "watch_help", "type_text", "notify", "measure_text", "rasterise", "get_clipboard", "set_clipboard", "poll", "show"]

# Events also include "hotkey" (a key kept for the system) for the system's own task.
_NOTHING = {"kind": "none", "target": 0, "button": 0, "index": -1, "text": "", "shift": False, "x": 0, "y": 0}
_service = None
# (A call carries at most a mebibyte: files are handed over in pieces of this size.)
_PIECE = 512 * 1024


def _wimp():
    global _service
    if _service is None:
        _service = ossys.lookup("ossys:desktop/wimp@0.12")
    return _service


def create_text(title):
    """Opens a window holding text the user can edit."""
    return _wimp().create_text(title)


def create_document(title):
    """Opens a window that shows a document. win.set_document(html, base, at) shows HTML,
    which the desktop cleans to a plain subset (text, headings, lists, links, tables, code,
    pictures given as data: URLs) and shows where nothing in it can run; `base` is what its
    links are made whole against (a URL, or a path), and `at` is "" (the top), "#anchor" or
    a number of pixels down. win.frame_url(url) shows a website itself, framed, where the
    browser and the site allow (a frame-state event says whether it did).

    A followed link arrives as "document-link" with where it leads in text; the menu button
    as "window-menu" (text is the link under the pointer, if any). The window also has
    find_text(text, match_case, backwards) -> bool, scroll_position(), selected_text(), and
    set_style(font, size, invert). Any window can have set_toolbar(controls), a row of form
    controls above its contents (buttons and Return in a field send form-button), and
    set_status(text), a line along its bottom.

    get_option("document.framing") says what this browser can frame: "any" (Chromium, with
    credentialless frames: any site that allows framing) or "isolated" (only sites that send
    cross-origin isolation headers themselves: Firefox)."""
    return _wimp().create_document(title)


def open_url(url):
    """Opens an http: or https: address in a new tab of the browser OSSys runs in: at once
    just after the user clicked or typed in this program, otherwise once the user agrees in
    a box that shows the address. Raises ossys.Error ("invalid") for other addresses."""
    _wimp().open_url(url)


def create_icons(title):
    """Opens a window showing a grid of icons; give it items with set_items()."""
    return _wimp().create_icons(title)


def create_save(title, name, sprite="text"):
    """Opens a save box. The user drags its icon to a directory; item-sent then carries the path."""
    return _wimp().create_save(title, name, sprite)


def choose_file(title="", start="", types=(), several=False, directory=False):
    """Asks the user for a file of OSSys's own (or several, or a directory) in the system's chooser: title says what
    for, start the directory it opens at (home if ""), types the extensions shown ("ssd", "dsd"; none: every file).
    The answer is one file-chosen event whose target is the handle's id(): its text the paths, one to a line, its index
    how many (0: cancelled). The request is open while the handle is: close it once the answer has come (closing it
    sooner withdraws it). Raises ossys.Error ("invalid") if there is no chooser or one is open for this program."""
    return _wimp().choose_file({"title": title, "start": start, "types": list(types), "several": bool(several), "directory": bool(directory)})


def ask_file(kind="open", title="", start="", name="", filters=(), filter=0, questions=(), buttons=(), more="", replace=True, hidden=False):
    """As choose_file, with all a program's own file dialog has (ADR 0164). kind: "open", "open-several", "directory" or
    "save" (a place to save as `name`, which need not be there; the user is asked before a file that is there is
    given, unless replace is False). filters: the types to pull down, each (name, [patterns]) ("*.png"; "text/plain" for
    files that read as text; no patterns: every file). questions: (label, options, value) each, shown beside the file: a
    tick ("on" or "off") if options is empty. buttons: further buttons that choose; more: one that ends it with nothing
    chosen. After the file-chosen event, answer() on the handle gives what the user left them at: button (0 Open or
    Save, from 1 those of buttons, -1 more), filter, values (of the questions, in their order) and hidden."""
    return _wimp().ask_file({
        "title": title, "start": start, "kind": kind, "name": name, "filters": [{"name": n, "patterns": list(p)} for n, p in filters],
        "filter": filter, "questions": [{"label": q, "options": list(o), "value": v} for q, o, v in questions],
        "buttons": list(buttons), "more": more, "replace": bool(replace), "hidden": bool(hidden)})


def create_terminal(title, cols=80, rows=24):
    """Opens a window holding a terminal; terminal() on it gives the terminal as a file.

    A terminal window also has selected_text() (what the user has selected with the mouse),
    paste(text) (typed in, as a paste), select_all(True), clear_scrollback(), and
    set_terminal_style({"font_size": 14, "foreground": "#e5e5e5", "background": "#000000",
    "palette": [], "scrollback": 5000, "cursor": "block", "blink": True, "bell": False})
    (cursor is "block", "underline" or "bar"; palette is up to sixteen colours, black first).
    The menu button in it arrives as "window-menu"; Ctrl-Shift with +, - or 0 as "key-press"
    ("Ctrl+Shift++"). Ctrl-Shift-C, Ctrl-Shift-V and Shift-Insert copy and paste by themselves.
    """
    return _wimp().create_terminal(title, cols, rows)


def create_console(title, cols=80, rows=24):
    """A terminal window that appears only when something is written to it."""
    return _wimp().create_console(title, cols, rows)


def create_box(title, message, field=None, buttons=("OK",)):
    """Opens a box with a message, an optional field to type in, and buttons. Pressing a
    button closes it; box-choice then carries the button's index and the field's text."""
    return _wimp().create_box(title, message, field, list(buttons))


def create_icon(name, sprite="application", side="right"):
    """Puts an icon on the icon bar: on the "right", where running tasks go, or on the "left",
    with the things that are always there. (The far right is the system's.)"""
    return _wimp().create_icon(name, sprite, side)


def take_icons():
    """The icons the system has handed this program: a program declared as a
    service with an icon (in its manifest's provides, "icon:<side>:<sprite>:<name>") is started
    when its icon is first used, and calls this first; the event that started it is then waiting
    for poll(). When the program ends, the icon goes back to the system, to start it again."""
    return _wimp().take_icons()


def create_placed_icon(name, sprite, entry):
    """Puts an icon on the icon bar for an entry of the bar's layout (the option
    "iconbar.layout"): it is seen where the layout lists `entry` (an
    application's directory), and not at all while the layout does not."""
    return _wimp().create_placed_icon(name, sprite, entry)


def edit_bar():
    """Lets the user edit the icon bar on the bar itself for as long as the handle returned is
    kept: each change asked for there arrives as a "bar-edit" event whose text is the layout
    wanted, for this program to check and set as the option "iconbar.layout"."""
    return _wimp().edit_bar()


def create_applet(name, width=0, side="left"):
    """Puts an applet on the icon bar: a small area to draw in, as high as the bar and `width`
    pixels wide (16 to 1024), or with 0, as wide as the room the bar has left. On the "left" it
    sits after the icons that are always there; on the "right", before the running tasks'.

    applet.draw(picture) shows a drawing (see Picture; it replaces what was there, over the
    bar's own background), applet.set_width(w) changes its width. Its owner hears
    "pointer-down", "pointer-up" and "pointer-move" (with a button held) at x, y in it, with
    the applet's id as target, and "window-resized" with its size (x, y) at the start and
    whenever that changes. A menu shown for a pointer-down with button 2 opens above the bar.
    For colours that suit the theme, see theme()."""
    return _wimp().create_applet(name, width, side)


# What theme() gives when the desktop has not said (Node tests, or no screen): Classic's.
_THEME = {"bar-height": "64", "bar-icon-size": "34", "bar-bg": "rgb(198, 198, 198)", "bar-text": "rgb(0, 0, 0)",
          "bar-light": "rgb(246, 246, 246)", "edge": "rgb(0, 0, 0)", "highlight-bg": "rgb(0, 0, 0)",
          "highlight-text": "rgb(255, 255, 255)", "button-bg": "rgb(216, 216, 216)", "button-pressed-bg": "rgb(196, 196, 196)",
          "disabled": "rgb(138, 138, 138)", "focus": "rgb(255, 255, 187)", "font": "system-ui, sans-serif", "font-size": "12",
          "desktop-width": "1280", "desktop-height": "656"}


def theme(name):
    """One of the theme's values, for an applet to look right in any theme: "bar-height",
    "bar-icon-size", "font-size", "desktop-width" and "desktop-height" are pixels (as text);
    "bar-bg", "bar-text", "bar-light", "edge", "highlight-bg", "highlight-text", "button-bg",
    "button-pressed-bg", "disabled" and "focus" are colours ("rgb(0, 0, 0)"); "font" is a
    font family. watch_options(["theme."]) says when they change."""
    return _wimp().get_option("theme." + name) or _THEME.get(name, "")


def watch_options(names):
    """Asks to be told, as "option-changed" events (text is the option's name), when any of
    these options is set. A name ending in "." stands for every option starting so; "theme."
    covers the theme's values. Lasts until the handle returned is closed or the program ends."""
    return _wimp().watch_options(list(names))


def create_canvas(title, width=400, height=300):
    """Opens a window to draw in. Draw with win.draw(picture): see Picture; or show pixels of
    the program's own in it: see Surface (and poll_input for raw keys and pointer)."""
    return _wimp().create_canvas(title, width, height)


_FORMATS = {"RGBX": 0, "BGRX": 1}


class Surface:
    """A pixel surface shown in a canvas window: the program draws its own pixels.

        win = wimp.create_canvas("Plasma", 320, 200)
        s = wimp.Surface(win, 320, 200)          # shown in win from now on
        while True:
            s.pixels[0:4] = bytes((255, 0, 0, 0))    # pixel (0, 0) red
            s.present()                              # or s.present((x, y, w, h), ...) for parts
            s.wait()                                 # until the screen has taken it (a frame)

    `pixels` is a writable memoryview of width * height * 4 bytes, rows from the top, four bytes
    to a pixel in the surface's format: "RGBX" (red, green, blue, unused; as words from
    pixels.cast("I"), 0x00BBGGRR) or "BGRX" (blue first: 0x00RRGGBB words). It is the program's
    own memory; present() copies the rectangles given (all of it when none are) to the screen's
    side, making every pixel opaque, and never waits. wait() waits until the screen has taken the
    last present, which paces a program to the display; frames are merged, never queued. A window
    out of sight takes its presents at once (`shown` says whether it is seen).

    When the user resizes the window its owner hears "window-resized" with the new size (x, y):
    resize(x, y) then makes a surface of that size in the window (its pixels start black).
    Drawing commands still work in the window, painted over at the next present. A surface
    belongs to the thread that made it. There is a surface only where there is a screen:
    otherwise OSError (ENODEV, or ENOSYS).

    On a dense screen (more than one of its pixels to each of the desktop's: screen_density()),
    a surface drawn one pixel to the desktop's is stretched, and fuzzy. To be sharp, ask for more:

        s = wimp.Surface(win, 320, 200, density=wimp.screen_density())

    Then width and height are still the window's size on the desktop, as create_canvas took
    them, but the surface has round(width * density) by round(height * density) pixels (its
    `width` and `height` say so, and `density` how many it has to each of the desktop's), and from
    then on everything the window says is in the surface's pixels: window-resized (so resize(x, y)
    takes its size as it comes), pointer positions and raw input. The window keeps its size and
    place on the desktop. `density` is 1 (as without it) where the window cannot be drawn finer:
    a window with a work area, or a desktop too old to know how. The density is read once: a
    later change of screen leaves the window as it was made."""

    def __init__(self, window, width, height, format="RGBX", density=1):
        if format not in _FORMATS:
            raise ValueError("format is 'RGBX' or 'BGRX'")
        self.window, self.format, self.token, self.last, self.density = window, format, 0, 0, 1
        if density != 1:
            try:
                if window.set_density(float(density)):
                    self.density = float(density)
            except (AttributeError, LookupError, ossys.Error):
                pass
        if self.density != 1:
            width, height = round(width * self.density), round(height * self.density)
        self.resize(width, height)

    def resize(self, width, height):
        """Shows a new surface of this size in the window in place of the old one (the old is let go)."""
        token = _ossys.surface_create(width, height, _FORMATS[self.format])
        try:
            self.window.attach_surface(token)
        except BaseException:
            _ossys.surface_free(token)
            raise
        if self.token:
            _ossys.surface_free(self.token)
        self.token, self.width, self.height, self.last = token, width, height, 0
        self.stride = width * 4
        self.pixels = memoryview(bytearray(width * height * 4))

    def present(self, *rects):
        """Shows the rectangles (x, y, width, height) of `pixels` given (clipped to the surface), or
        all of it; the present's number, for wait()."""
        clipped = []
        for x, y, w, h in rects or ((0, 0, self.width, self.height),):
            x0, y0, x1, y1 = max(0, x), max(0, y), min(self.width, x + w), min(self.height, y + h)
            if x1 > x0 and y1 > y0:
                clipped.append((x0, y0, x1 - x0, y1 - y0))
        if clipped:
            self.last = _ossys.surface_present(self.token, self.pixels, self.stride, clipped)
        return self.last

    def wait(self, timeout_ms=100, number=None):
        """Waits until the screen has taken present `number` (the last, by default): True, or
        False if timeout_ms (-1: no limit) ran out first, as it does before the window is shown or
        in a browser tab out of sight. Signals are not heard meanwhile: keep a timeout."""
        return _ossys.surface_wait(self.token, self.last if number is None else number, timeout_ms)

    def fill(self, colour, x=0, y=0, w=None, h=None):
        """Fills a rectangle (all of the surface by default) with a colour: (red, green, blue)."""
        x0, y0 = max(0, x), max(0, y)
        x1 = min(self.width, x + (self.width if w is None else w))
        y1 = min(self.height, y + (self.height if h is None else h))
        if x1 <= x0 or y1 <= y0:
            return
        r, g, b = colour
        run = bytes((b, g, r, 0) if self.format == "BGRX" else (r, g, b, 0)) * (x1 - x0)
        for row in range(y0, y1):
            at = row * self.stride + x0 * 4
            self.pixels[at:at + len(run)] = run

    @property
    def attached(self):
        """Whether the surface is shown in a window."""
        return bool(_ossys.surface_state(self.token) & 1)

    @property
    def shown(self):
        """Whether the window is in sight now (not iconised, not a tab behind another, on this workspace)."""
        return bool(_ossys.surface_state(self.token) & 2)

    @property
    def frames(self):
        """How many frames the screen has taken from the surface (a count that only goes up)."""
        return _ossys.surface_frames(self.token)

    def close(self):
        """Lets the surface go here (the window keeps its last picture). Safe to call twice."""
        if self.token:
            _ossys.surface_free(self.token)
            self.token = 0

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()


def screen_density():
    """How many of the screen's pixels there are to each of the desktop's, across and down (1.0,
    1.5, 2.0...): the browser's device pixel ratio times the desktop's Zoom. A program drawing its
    own pixels may draw that many finer to be sharp (Surface's `density`). 1.0 where the desktop
    does not say, and never under 1."""
    try:
        return max(1.0, float(_wimp().get_option("display.density") or 1))
    except (ValueError, LookupError, ossys.Error):
        return 1.0


def poll_input(timeout_ms=-1, most=64):
    """Up to `most` events at once, each with its raw input details, waiting up to timeout_ms for
    the first (-1: as long as it takes); [] if the time ran out or a signal arrived. For a program
    whose canvas has raw input: win.set_input(True, text) turns it on (with `text` True, typed text
    arrives too, composed by the desktop), and then poll_input() takes the place of poll().

    Each event is poll()'s dict with more keys: code (the physical key, as the DOM names it:
    "KeyA", "ShiftLeft"), key (what it means in the layout: "a", "Enter"), location (0 standard,
    1 left, 2 right, 3 keypad), modifiers (Shift 1, Ctrl 2, Alt 4, Meta 8, Caps Lock 16, Num Lock
    32, AltGr 64), buttons (held: bit n-1 for button n), repeat, time (ms) and dx, dy (wheel
    notches; movement while the pointer is locked). With raw input the kinds include "key-down",
    "key-up", "text-input", "wheel", "pointer-enter", "pointer-leave", "focus-out" and
    "pointer-lock"; pointer-down and -up carry the real button (1 left, 2 middle, 3 right, 4 back,
    5 forward) and pointer-move comes with no button held too, once a frame at most. The window
    also has set_pointer(shape) (a CSS cursor name, "" the desktop's, "none"), lock_pointer(on)
    and set_pointer_image({"width", "height", "data"}, hot_x, hot_y)."""
    try:
        wimp = _wimp()
        # (Made again after a freeze for what is left of its time: the timeout is 8 bytes from the end.)
        _ossys.timed(8)
        batch = wimp.poll_input(timeout_ms, most)
    except ossys.Error as e:
        if e.code == "interrupted":
            return []
        raise
    out = []
    for e in batch:
        event = dict(e["event"])
        event.update((k, v) for k, v in e.items() if k != "event")
        out.append(event)
    return out


def answer_quit(agree):
    """Answers a quit-request event: True to let the session end, False to object."""
    _wimp().answer_quit(agree)


class Picture:
    """Drawing commands for a canvas window, built up and then drawn in one go:

        p = wimp.Picture()
        p.clear("white").colour("navy").rect(10, 10, 80, 40).text(12, 70, "hello")
        p.draw_on(win)

    The desktop keeps what was drawn, so there is no need to draw again unless it changes.
    """

    def __init__(self):
        self.lines = []

    def _add(self, *words):
        self.lines.append(" ".join(str(w) for w in words))
        return self

    def clear(self, colour="white"): return self._add("clear", colour)
    def colour(self, colour): return self._add("colour", colour)
    def width(self, n): return self._add("width", n)
    def font(self, px, family="sans-serif"): return self._add("font", px, family)
    def rect(self, x, y, w, h): return self._add("rect", x, y, w, h)
    def box(self, x, y, w, h): return self._add("box", x, y, w, h)
    def circle(self, x, y, r): return self._add("circle", x, y, r)
    def ring(self, x, y, r): return self._add("ring", x, y, r)
    def line(self, x1, y1, x2, y2): return self._add("line", x1, y1, x2, y2)
    def poly(self, *points): return self._add("poly", *points)
    def text(self, x, y, text): return self._add("text", x, y, str(text).replace("\n", " "))
    def align(self, where="left"): return self._add("align", where)  # "left", "centre" or "right"
    def button(self, x, y, w, h, label="", down=False):
        """An action button as the desktop draws them, with its label centred."""
        return self._add("button", x, y, w, h, "down" if down else "up", str(label).replace("\n", " "))
    def field(self, x, y, w, h): return self._add("field", x, y, w, h)  # a writable field's sunk white well
    def sprite(self, name, x, y, w=34, h=34): return self._add("sprite", name, x, y, w, h)
    def clip(self, x, y, w, h): return self._add("clip", x, y, w, h)  # draw only in here, until unclip()
    def unclip(self): return self._add("unclip")

    def draw_on(self, window):
        """Draws the commands so far in a canvas window."""
        window.draw(str(self))
        return self

    def __str__(self):
        return "\n".join(self.lines)


def create_form(title, controls):
    """Opens a form of controls. Each is a dict with kind ("heading", "label", "tick", "radio",
    "number", "choice", "field" or "button"), name, and any of label, value and options.
    A button press arrives as form-button with the button's name in text; win.get_values()
    then gives each control's value. A "sprite" (the sprite's name as its value) with options
    ["drag", <a field's name>] is an icon to drag to a directory viewer: item-sent then carries
    the path that what the field holds has there."""
    return _wimp().create_form(title, [_control(c) for c in controls])


def _control(c):
    return {"kind": c["kind"], "name": c.get("name", ""), "label": c.get("label", ""),
            "value": str(c.get("value", "")), "options": [str(o) for o in c.get("options", [])]}


def set_controls(window, controls):
    """Replaces a form's controls (to put its values back to their defaults, say)."""
    window.set_controls([_control(c) for c in controls])


def set_toolbar(window, controls):
    """Gives any window a row of controls above its contents, as dicts like create_form's (an
    empty list takes it away). A button whose value is "disabled" is greyed."""
    window.set_toolbar([_control(c) for c in controls])


def set_bottom_bar(window, controls):
    """The same along the window's bottom, above its status line. On either, a field with "lines" among its options is of
    several lines (Return sends form-button, Shift-Return begins a line; the button after it stands beside it), and one
    with "keep" keeps what the user has written in it when the row is given again."""
    window.set_bottom_bar([_control(c) for c in controls])


def get_option(name, default=""):
    """One of the desktop's stored options, or `default` if it has never been set."""
    return _wimp().get_option(name) or default


def set_option(name, value):
    """Sets a stored option. It is kept between sessions."""
    _wimp().set_option(name, str(value))


def supply(what, files):
    """Hands the screen files it cannot read for itself (it reads only the system image):
    `files` is a list of (path, bytes), the set `what` "theme" (paths within the theme),
    "iconset" (the sprites of one directory, by their whole paths) or "backdrop" (one picture,
    by its whole path). The screen sets the limits and cleans what it takes."""
    pieces = [(path, data[at:at + _PIECE]) for path, data in files for at in range(0, max(len(data), 1), _PIECE)]
    for n, (path, piece) in enumerate(pieces):
        _wimp().supply(what, path, piece, n + 1 < len(pieces))


def supply_theme(directory):
    """Hands over the theme in a directory of the user's (theme.json, theme.css, pictures/,
    !Sprites/, or sprites/ as it once was) and chooses it: "desktop.theme" becomes its path. Call it
    again after changing the files. The screen keeps the theme for the next session, until another is chosen."""
    import os
    files = []
    for sub in ("", "pictures", "!Sprites", "sprites"):
        try:
            names = sorted(os.listdir(os.path.join(directory, sub)))
        except OSError:
            continue
        for name in names:
            path = os.path.join(directory, sub, name)
            if os.path.isfile(path) and (sub or name in ("theme.json", "theme.css")):
                with open(path, "rb") as f:
                    files.append((f"{sub}/{name}" if sub else name, f.read()))
    if not any(path == "theme.json" for path, _ in files):
        raise FileNotFoundError(f"{directory}: no theme.json")
    supply("theme", files)
    set_option("desktop.theme", os.path.abspath(directory))


def supply_iconset(directory):
    """Hands over an icon set in a directory of the user's (its SVG and PNG files, named as the
    sprites: a !Sprites directory) and chooses it: "desktop.iconset" becomes its path, and its
    sprites are laid over the theme's own. Call it again after changing the
    files. The screen keeps the set for the next session, until another is chosen."""
    import os
    directory = os.path.abspath(directory)
    files = []
    for name in sorted(os.listdir(directory)):
        path = os.path.join(directory, name)
        if os.path.isfile(path) and name.lower().endswith((".svg", ".png")):
            with open(path, "rb") as f:
                files.append((path, f.read()))
    if not files:
        raise FileNotFoundError(f"{directory}: no sprites (SVG or PNG files)")
    supply("iconset", files)
    set_option("desktop.iconset", directory)


def tabs_on():
    """Whether windows can be tabs of one frame (as the user set it; never set, as the
    theme's style has it: Modern on, Classic off). A program offers "New tab" only then."""
    return _wimp().get_option("windows.tabs") == "on"


def group_with(window, other):
    """Puts `window` (the caller's own) into the frame of window `other` (an id) as a new tab,
    in front. Does nothing, and gives False, without tabs or for a window that cannot be a tab."""
    return window.group_with(other)


def create_table(title):
    """Opens a window of rows; give it rows with set_rows(). A row is a dict: label, value,
    bar (0 to 100, or -1 for none), heading (True for a heading) and extra (a short second
    value shown in a narrow column before the value, or "")."""
    return _wimp().create_table(title)


def claim_files(types):
    """Asks for files of these types (extensions, or "*") to be offered to this program as
    file-offered events. Lasts until the handle returned is closed or the program ends."""
    return _wimp().claim_files(list(types))


def watch_help():
    """Asks to be told what is under the pointer, as help events (their text says what it is).
    Lasts until the handle returned is closed or the program ends."""
    return _wimp().watch_help()


def type_text(text):
    """Types text into whatever the user was last typing in, as if at the keyboard."""
    _wimp().type_text(text)


def notify(summary, body="", urgency=1, timeout=0):
    """A notification: summary and body as plain text, urgency 0 (low), 1 or 2 (critical), shown
    for timeout milliseconds (0: as the desktop decides). A small box in a corner of the desktop,
    or the browser's notification while OSSys's tab is hidden, if the user has allowed them."""
    _wimp().notify(str(summary), str(body), max(0, min(2, int(urgency))), max(0, int(timeout)))


def measure_text(text, size=14, family="sans-serif"):
    """How wide text is in a canvas window, in pixels, in a font of that size."""
    return _wimp().measure_text(str(text), size, family)


def rasterise(data, media_type="image/svg+xml", width=0, height=0):
    """A picture file's bytes (SVG, PNG, JPEG, GIF, WebP) as pixels, as the screen draws it:
    a dict with width, height and data (four bytes to a pixel: red, green, blue, alpha; rows
    from the top). With no size given it is drawn at its own. Raises ossys.Error if it is
    not a picture."""
    return _wimp().rasterise(bytes(data), media_type, width, height)


def get_clipboard():
    """The text last cut or copied, in any program."""
    return _wimp().get_clipboard()


def set_clipboard(text):
    """Puts text on the clipboard that every program shares."""
    _wimp().set_clipboard(str(text))


def offer_file(path, file_type):
    """Offers a file to whichever running program claimed its type. False if none has."""
    return _wimp().offer_file(path, file_type)


def hand(to, about, name, data):
    """Gives something to the program that receives `to` ("angus"), just after the user pressed something of this program's: `about` is
    "selection", "document", "output", "screen" or "files" (paths, each ended by a NUL), `name` what it is of, `data` text or bytes.
    False if no program receives it yet: it waits half a minute for one, which the caller starts."""
    return _wimp().hand(to, about, name, data.encode("utf-8", "replace") if isinstance(data, str) else data)


def receive_handed(types):
    """Takes what is handed to these names, and what is dropped here from a save box, as handed events (their index is what
    take_handed takes). Lasts until the handle returned is closed or the program ends."""
    return _wimp().receive_handed(list(types))


def take_handed(number):
    """What a handed event told of, once: a dict of task, personality, confined, system (the giver, by the kernel's account), dropped,
    about, name and data (bytes)."""
    return _wimp().take_handed(number)


def takes_reply(number):
    """Whether what was taken as this number may be answered: its giver would have something back."""
    return _wimp().takes_reply(number)


def hand_back(number, data):
    """Gives text or bytes back to the program that gave this number, just after the user pressed something of this program's. Raises
    ossys.Error if it has ended."""
    return _wimp().hand_back(number, data.encode("utf-8", "replace") if isinstance(data, str) else data)


def send_saves():
    """Says that this program hands a save over through a pipe to a program that takes one: item-sent's index is then above 0, and
    save_through takes it. Lasts until the handle returned is closed or the program ends."""
    return _wimp().use_transfers(True, False)


def save_through(number, data):
    """The bytes (65536 at most, so that nothing waits) into the transfer of this number. False if it is not to be had."""
    if number <= 0 or len(data) > 65536:
        return False
    try:
        pipe = _wimp().take_transfer(number)
        at = 0
        while at < len(data):
            at += pipe.write(data[at:])
        pipe.close()
        return True
    except (ossys.Error, ossys.CallError):
        return False


def show_menu(title, entries):
    """Shows a menu where the menu button was last pressed. The choice arrives as menu-choice.
    An entry is its text; or (text, [lines]) for one that leads to an info box (its title,
    then rows written "Label: value"); or a
    dict with any of text, info, parent (the index of the entry it sits under, for a submenu),
    disabled, field (text to start a typing field with), ticked, keys (a shortcut to show,
    such as "F3" or "^C") and separator (a dividing line after it)."""
    full = []
    for e in entries:
        if isinstance(e, str):
            e = {"text": e}
        elif not isinstance(e, dict):
            e = {"text": e[0], "info": list(e[1])}
        full.append({"text": e.get("text", ""), "info": list(e.get("info", [])), "parent": e.get("parent", -1),
                     "disabled": bool(e.get("disabled", False)), "field": e.get("field"), "ticked": bool(e.get("ticked", False)),
                     "keys": e.get("keys", ""), "separator": bool(e.get("separator", False))})
    _wimp().show_menu(title, full)


def show(desktop=True):
    """Shows the desktop, or (False) the system console."""
    _wimp().show(desktop)


def poll(timeout_ms=-1):
    """The next event, waiting up to timeout_ms for one (-1: as long as it takes).
    Its kind is "none" if the time ran out or a signal arrived first."""
    try:
        wimp = _wimp()
        # (Made again after a freeze for what is left of its time: the timeout is its last word.)
        _ossys.timed(4)
        return wimp.poll(timeout_ms)
    except ossys.Error as e:
        if e.code == "interrupted":
            return dict(_NOTHING)
        raise
