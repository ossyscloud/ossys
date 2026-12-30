"""ossys.mpl: matplotlib's figures in desktop windows, for the scientific Python (/bin/python-sci).

    import matplotlib.pyplot as plt          # sci-install matplotlib makes this the default backend
    plt.plot([1, 4, 9])
    plt.show()                               # a window; returns when every figure's window is closed

or, by name, matplotlib.use("module://ossys.mpl"), or MPLBACKEND=module://ossys.mpl.

Each figure is a canvas window of its own showing Agg's pixels through a pixel surface
(wimp.Surface, RGBX), with raw input so that matplotlib hears the pointer, the wheel and the keys
(mpl_connect handlers, picking, widgets, the standard keys: h, p, o, s, g, l, q...). The window's
toolbar is matplotlib's own (Home, Back, Forward, Pan, Zoom, Subplots, Save, with matplotlib's
pictures), its status line the pointer's coordinates; Save asks by a save box (drag its icon to a
directory, or type a whole path: the extension chooses png, svg, pdf...). A window resized by the
user resizes its figure and draws it again.

On a dense screen (wimp.screen_density() above 1) the window is drawn finer: its surface has that
many pixels to each of the desktop's and Agg draws the figure at its dpi times as many (matplotlib's
own device pixel ratio, as its Qt and Tk backends have it), so the window is the figure's size on
the desktop and sharp. Its events are in those pixels, as matplotlib's backends give them, and
fig.dpi says the dpi drawn at, as theirs do; savefig uses the dpi the figure was made with, as on
any other screen. The density is read when the window is made.

plt.show() blocks until the windows close (Ctrl-C stops it); plt.show(block=False), plt.pause(t),
plt.ion() and fig.canvas.flush_events() draw without blocking, and timers (animation.FuncAnimation)
run while matplotlib's loop does. At the interactive prompt, the windows are kept alive between
lines (the prompt's input hook), so plt.ion() then plt.plot(...) shows and updates the figure.

Where there is no desktop (?shell, the `ossys` command) figures are not shown, with a warning, and
savefig works as ever.
"""

import os
import sys
import time

import matplotlib as mpl
from matplotlib import _api, cbook
from matplotlib._pylab_helpers import Gcf
from matplotlib.backend_bases import (
    CloseEvent, FigureManagerBase, KeyEvent, LocationEvent, MouseButton, MouseEvent,
    NavigationToolbar2, ResizeEvent, TimerBase, _Backend)
from matplotlib.backend_tools import Cursors
from matplotlib.backends.backend_agg import FigureCanvasAgg

import ossys
from ossys import wimp

__all__ = ["FigureCanvasOSSys", "FigureManagerOSSys", "NavigationToolbar2OSSys", "TimerOSSys"]

backend_version = "1.1"

_windows = {}       # window id -> manager
_saves = {}         # save box id -> (box, canvas)
_timers = []        # running TimerOSSys
_state = {"pumping": False, "windowless": None, "sprites": None, "hook": None}

_KEYS = {
    "Enter": "enter", "Escape": "escape", "Backspace": "backspace", "Tab": "tab", "Delete": "delete",
    "Insert": "insert", "Home": "home", "End": "end", "PageUp": "pageup", "PageDown": "pagedown",
    "ArrowLeft": "left", "ArrowRight": "right", "ArrowUp": "up", "ArrowDown": "down",
    "Control": "control", "Shift": "shift", "Alt": "alt", "AltGraph": "alt", "Meta": "super",
    "CapsLock": "caps_lock", "NumLock": "num_lock", "ScrollLock": "scroll_lock", "Pause": "pause",
    "Clear": "clear",
}
# (Modifiers' bits in raw input, in the order matplotlib writes them: "ctrl+alt+super+shift+x".)
_MODS = ((2, "ctrl", "control"), (4, "alt", "alt"), (8, "super", "super"), (1, "shift", "shift"))
_BUTTONS = {1: MouseButton.LEFT, 2: MouseButton.MIDDLE, 3: MouseButton.RIGHT, 4: MouseButton.BACK, 5: MouseButton.FORWARD}
_CURSORS = {
    Cursors.POINTER: "", Cursors.HAND: "pointer", Cursors.SELECT_REGION: "crosshair",
    Cursors.MOVE: "move", Cursors.WAIT: "wait", Cursors.RESIZE_HORIZONTAL: "ew-resize",
    Cursors.RESIZE_VERTICAL: "ns-resize",
}
# matplotlib's toolbar pictures (mpl-data/images), pooled as sprites "mpl_<name>".
_PICTURES = ("home", "back", "forward", "move", "zoom_to_rect", "subplots", "filesave")


def _key_name(e):
    """The key of a raw key event as matplotlib names it ("a", "A", "ctrl+s", "shift+left", "f1"), or None."""
    k = e.get("key", "")
    if k in _KEYS:
        name, printable = _KEYS[k], False
    elif len(k) == 1:
        name, printable = k, True
    elif len(k) > 1 and k[0] == "F" and k[1:].isdigit():
        name, printable = k.lower(), False
    else:
        return None
    mods = e.get("modifiers", 0)
    held = [m for bit, m, alone in _MODS if mods & bit and alone != name and not (printable and m == "shift")]
    return "+".join(held + [name])


def _modifiers(e):
    mods = e.get("modifiers", 0)
    return frozenset(m for bit, m, _ in _MODS if mods & bit)


def _no_desktop():
    """True (with one warning) when figures cannot be shown here."""
    if _state["windowless"] is None:
        try:
            wimp._wimp()
            _state["windowless"] = False
        except (LookupError, OSError, ossys.Error):
            _state["windowless"] = True
    if _state["windowless"] and _state["windowless"] != "said":
        _api.warn_external("There is no desktop here: figures are not shown (savefig still works).")
        _state["windowless"] = "said"
    return bool(_state["windowless"])


def _sprites():
    """Pools matplotlib's toolbar pictures as sprites once a process; whether it could."""
    if _state["sprites"] is None:
        _state["sprites"] = False
        try:
            source = cbook._get_data_path("images")
            # (In /run, which no confined program reaches: in /tmp one could put sprites of its own among them.)
            where = f"/run/mpl-{os.urandom(8).hex()}"
            os.mkdir(where, 0o700)
            for name in _PICTURES:
                with open(os.path.join(source, name + ".svg"), "rb") as f:
                    data = f.read()
                with open(os.path.join(where, f"mpl_{name}.svg"), "xb") as f:
                    f.write(data)
            with open(os.devnull, "w") as null:
                _state["sprites"] = ossys.lookup("ossys:kernel/modules@0.2").run_command(
                    f"iconsprites {where}", ossys.handle_of(null)) == 0
            for name in _PICTURES:
                os.unlink(os.path.join(where, f"mpl_{name}.svg"))
            os.rmdir(where)
        except (OSError, LookupError, ossys.Error):
            pass
    return _state["sprites"]


def _install_hook():
    """At the interactive prompt (3.14's own, _pyrepl), keeps the windows alive between lines: the
    prompt runs its input hook about ten times a second while it waits for a key. (In Python, as
    the prompt's own hook is: a C hook made by ctypes would be called back from outside a call.)"""
    if _state["hook"] is not None or not hasattr(sys, "ps1"):
        return
    _state["hook"] = False
    console = sys.modules.get("_pyrepl.unix_console")
    if console is None or not hasattr(console, "UnixConsole"):
        return

    def hook():
        try:
            _pump(0)
        except Exception:
            pass

    console.UnixConsole.input_hook = property(lambda self: hook)
    _state["hook"] = True


def _due():
    """Milliseconds until the next timer is due (-1: none running)."""
    if not _timers:
        return -1
    return max(0, int((min(t._next for t in _timers) - time.monotonic()) * 1000))


def _run_timers():
    now = time.monotonic()
    for t in [t for t in _timers if t._next <= now]:
        if t not in _timers:
            continue
        if t._single:
            _timers.remove(t)
        else:
            t._next = now + t._interval / 1000
        t._on_timer()


def _draw_stale():
    for m in list(_windows.values()):
        if m.canvas._dirty:
            m.canvas.draw()


def _pump(timeout_ms):
    """Draws what waits to be drawn, then waits up to timeout_ms (-1: as long as it takes) for
    events and hands them to their figures, and runs the timers that are due."""
    if _state["pumping"] or not _windows and not _saves:
        return
    _state["pumping"] = True
    try:
        _draw_stale()
        events = wimp.poll_input(timeout_ms, 64)
        resized = {}
        for e in events:
            target = e.get("target")
            if target in _saves:
                _saved(target, e)
            elif e["kind"] == "window-resized" and target in _windows:
                resized[target] = (e["x"], e["y"])
            elif target in _windows:
                _windows[target]._event(e)
        for target, size in resized.items():
            if target in _windows:
                _windows[target]._resized(*size)
        _run_timers()
        _draw_stale()
    finally:
        _state["pumping"] = False


def _saved(target, e):
    box, canvas = _saves[target]
    if e["kind"] in ("item-sent", "save-typed"):
        path = e.get("text", "")
        if not path.startswith("/"):
            wimp.create_box("Message from Python", "To save, drag the icon to a directory window, or type a whole path such as /home/figure.png.")
            return
        _saves.pop(target)
        box.close()
        try:
            canvas.figure.savefig(path)
        except Exception as exc:
            wimp.create_box("Message from Python", f"The figure was not saved: {exc}")
    elif e["kind"] == "window-closed":
        _saves.pop(target)


class TimerOSSys(TimerBase):
    """A timer run by this backend's loop (plt.show, plt.pause, the prompt's hook)."""

    def __init__(self, *args, **kwargs):
        self._next = 0.0
        super().__init__(*args, **kwargs)

    def _timer_start(self):
        self._next = time.monotonic() + self._interval / 1000
        if self not in _timers:
            _timers.append(self)

    def _timer_stop(self):
        if self in _timers:
            _timers.remove(self)


class FigureCanvasOSSys(FigureCanvasAgg):
    manager_class = _api.classproperty(lambda cls: FigureManagerOSSys)
    _timer_cls = TimerOSSys

    def __init__(self, figure=None):
        self._dirty = False
        self._rubberband = None
        super().__init__(figure)

    def _surface(self):
        m = getattr(self, "manager", None)
        return m.surface if m is not None and getattr(m, "surface", None) is not None else None

    def draw(self):
        self._dirty = False
        super().draw()
        self._show()

    def draw_idle(self, *args, **kwargs):
        # (Drawn when the loop next runs: plt.show, plt.pause, flush_events, the prompt's hook.)
        if self._surface() is not None:
            self._dirty = True

    def _show(self, box=None):
        """Copies Agg's pixels (all, or the box (x0, y0, x1, y1) in pixels from the top) to the window."""
        s = self._surface()
        if s is None or not hasattr(self, "renderer"):
            return
        w, h = self.get_width_height(physical=True)
        if (s.width, s.height) != (w, h):
            s.resize(w, h)
            box = None
        pixels = memoryview(self.buffer_rgba()).cast("B")
        if len(pixels) != len(s.pixels):
            return
        if box is None or self._rubberband:
            s.pixels[:] = pixels
            if self._rubberband:
                self._outline(s, *self._rubberband)
            s.present()
        else:
            x0, y0, x1, y1 = box
            stride = s.stride
            for row in range(y0, y1):
                at = row * stride + x0 * 4
                s.pixels[at:at + (x1 - x0) * 4] = pixels[at:at + (x1 - x0) * 4]
            s.present((x0, y0, x1 - x0, y1 - y0))

    def blit(self, bbox=None):
        if bbox is None:
            return self._show()
        w, h = self.get_width_height(physical=True)
        x0, y0, x1, y1 = (int(v) for v in bbox.extents)
        box = (max(0, x0), max(0, h - y1), min(w, x1 + 1), min(h, h - y0 + 1))
        if box[2] > box[0] and box[3] > box[1]:
            self._show(box)

    @staticmethod
    def _outline(s, x0, y0, x1, y1):
        w, h = s.width, s.height
        x0, x1 = sorted((max(0, min(w - 1, x0)), max(0, min(w - 1, x1))))
        y0, y1 = sorted((max(0, min(h - 1, y0)), max(0, min(h - 1, y1))))
        line = b"\0\0\0\0" * (x1 - x0 + 1)
        for y in (y0, y1):
            at = (y * w + x0) * 4
            s.pixels[at:at + len(line)] = line
        for y in range(y0, y1 + 1):
            for x in (x0, x1):
                at = (y * w + x) * 4
                s.pixels[at:at + 4] = b"\0\0\0\0"

    def set_cursor(self, cursor):
        m = getattr(self, "manager", None)
        if m is not None and m.window is not None:
            try:
                m.window.set_pointer(_CURSORS.get(cursor, ""))
            except ossys.Error:
                pass

    def flush_events(self):
        _pump(0)

    def start_event_loop(self, timeout=0):
        deadline = time.monotonic() + timeout if timeout > 0 else None
        self._looping = True
        while self._looping and self in [m.canvas for m in _windows.values()]:
            left = -1 if deadline is None else int((deadline - time.monotonic()) * 1000)
            if deadline is not None and left <= 0:
                break
            due = _due()
            _pump(left if due < 0 else due if left < 0 else min(left, due))
        if deadline is not None and not _windows:
            left = deadline - time.monotonic()
            if left > 0:
                time.sleep(left)

    def stop_event_loop(self):
        self._looping = False


class NavigationToolbar2OSSys(NavigationToolbar2):
    """matplotlib's toolbar as the window's toolbar, and its messages on the window's status line."""

    def __init__(self, canvas):
        self._pressed = None
        self._history = None
        self._message = None
        super().__init__(canvas)
        self._set_bar()

    def _window(self):
        m = getattr(self.canvas, "manager", None)
        return m.window if m is not None else None

    def _set_bar(self):
        win = self._window()
        if win is None:
            return
        pictures = _sprites()
        mode = self.mode.name
        back, forward = self._history or (False, False)
        controls = []
        for text, tip, image, method in self.toolitems:
            if text is None:
                continue
            on = (method == "pan" and mode == "PAN") or (method == "zoom" and mode == "ZOOM")
            disabled = (method == "back" and not back) or (method == "forward" and not forward)
            label = tip.split("\n")[0] if pictures else (f"[{text}]" if on else text)
            controls.append({"kind": "button", "name": method, "label": label,
                             "value": "disabled" if disabled else "",
                             "options": [f"mpl_{image}", "on" if on else "off"] if pictures else []})
        try:
            wimp.set_toolbar(win, controls)
        except ossys.Error:
            pass

    def _clicked(self, name):
        if name in {item[3] for item in self.toolitems if item[3]}:
            getattr(self, name)()

    def pan(self, *args):
        super().pan(*args)
        self._set_bar()

    def zoom(self, *args):
        super().zoom(*args)
        self._set_bar()

    def set_history_buttons(self):
        stack = self._nav_stack
        now = (stack._pos > 0, stack._pos < len(stack) - 1)
        if now != self._history:
            self._history = now
            if getattr(self, "mode", None) is not None:
                self._set_bar()

    def set_message(self, s):
        win = self._window()
        s = s.replace("\n", "  ")
        if win is not None and s != self._message:
            self._message = s
            try:
                win.set_status(s)
            except ossys.Error:
                pass

    def draw_rubberband(self, event, x0, y0, x1, y1):
        h = self.canvas.get_width_height(physical=True)[1]
        self.canvas._rubberband = (int(x0), int(h - y0), int(x1), int(h - y1))
        self.canvas._show()

    def remove_rubberband(self):
        if self.canvas._rubberband:
            self.canvas._rubberband = None
            self.canvas._show()

    def save_figure(self, *args):
        name = self.canvas.get_default_filename()
        ext = os.path.splitext(name)[1].lstrip(".")
        box = wimp.create_save("Save figure", name, "file_svg" if ext == "svg" else "file_xxx")
        _saves[box.id()] = (box, self.canvas)
        return None


class FigureManagerOSSys(FigureManagerBase):
    _toolbar2_class = NavigationToolbar2OSSys

    def __init__(self, canvas, num):
        self.window = self.surface = None
        self._closed = False
        if not _no_desktop():
            w, h = canvas.get_width_height(physical=True)
            try:
                self.window = wimp.create_canvas(f"Figure {num}", w, h)
                self.window.set_input(True, False)
                self.surface = wimp.Surface(self.window, w, h, "RGBX", density=wimp.screen_density())
                # (Drawn finer: the figure is drawn at its dpi times the density, which savefig leaves out.)
                if self.surface.density != 1:
                    canvas._set_device_pixel_ratio(self.surface.density)
            except (OSError, ossys.Error) as e:
                if self.window is not None:
                    self.window.close()
                self.window = self.surface = None
                _state["windowless"] = True
                _no_desktop()
                _api.warn_external(f"The figure cannot be shown here ({e}).")
        super().__init__(canvas, num)
        if self.window is not None:
            _windows[self.window.id()] = self
            _install_hook()

    def show(self):
        if self.window is None:
            return
        self.canvas.draw()
        try:
            getattr(self.window, "raise")()
        except ossys.Error:
            pass

    def destroy(self, *args):
        if self._closed:
            return
        self._closed = True
        CloseEvent("close_event", self.canvas)._process()
        if self.window is not None:
            _windows.pop(self.window.id(), None)
            self.surface.close()
            try:
                self.window.close()
            except ossys.Error:
                pass
            self.surface = None

    def set_window_title(self, title):
        self._window_title = title
        if getattr(self, "window", None) is not None:
            try:
                self.window.set_title(title)
            except ossys.Error:
                pass

    def get_window_title(self):
        return self._window_title

    def resize(self, w, h):
        if self.window is not None:
            self.window.set_size(int(w), int(h))

    @classmethod
    def start_main_loop(cls):
        """plt.show(): runs until every figure's window is closed."""
        while _windows:
            _pump(_due())

    # -- events from the window --

    def _resized(self, w, h):
        if w <= 0 or h <= 0:
            return
        fig = self.canvas.figure
        fig.set_size_inches(w / fig.dpi, h / fig.dpi, forward=False)
        ResizeEvent("resize_event", self.canvas)._process()
        self.canvas.draw()

    def _event(self, e):
        kind, canvas = e["kind"], self.canvas
        h = canvas.get_width_height(physical=True)[1]
        x, y = e.get("x", 0), h - e.get("y", 0)
        if kind in ("pointer-down", "pointer-up"):
            button = _BUTTONS.get(e.get("button", 1), e.get("button", 1))
            if kind == "pointer-down":
                MouseEvent("button_press_event", canvas, x, y, button, dblclick=e.get("index", 1) >= 2,
                           guiEvent=e, modifiers=_modifiers(e))._process()
            else:
                MouseEvent("button_release_event", canvas, x, y, button, guiEvent=e, modifiers=_modifiers(e))._process()
        elif kind == "pointer-move":
            held = e.get("buttons", 0)
            buttons = [b for n, b in _BUTTONS.items() if held & (1 << (n - 1))]
            MouseEvent("motion_notify_event", canvas, x, y, buttons=buttons, guiEvent=e, modifiers=_modifiers(e))._process()
            self._at = (x, y)
        elif kind == "wheel":
            step = -e.get("dy", 0) or -e.get("dx", 0)
            if step:
                MouseEvent("scroll_event", canvas, x, y, step=step, guiEvent=e, modifiers=_modifiers(e))._process()
        elif kind in ("key-down", "key-up"):
            key = _key_name(e)
            if key is not None:
                at = getattr(self, "_at", (None, None))
                name = "key_press_event" if kind == "key-down" else "key_release_event"
                KeyEvent(name, canvas, key, *at, guiEvent=e)._process()
        elif kind == "pointer-enter":
            LocationEvent("figure_enter_event", canvas, x, y, guiEvent=e)._process()
        elif kind == "pointer-leave":
            LocationEvent("figure_leave_event", canvas, x, y, guiEvent=e)._process()
            self._at = (None, None)
        elif kind == "form-button" and self.toolbar is not None:
            self.toolbar._clicked(e.get("text", ""))
        elif kind == "window-closed":
            self.window_gone()

    def window_gone(self):
        """The user closed the window: the figure goes, as plt.close would."""
        if self.window is not None:
            _windows.pop(self.window.id(), None)
        Gcf.destroy(self)


@_Backend.export
class _BackendOSSys(_Backend):
    backend_version = backend_version
    FigureCanvas = FigureCanvasOSSys
    FigureManager = FigureManagerOSSys
    mainloop = FigureManagerOSSys.start_main_loop
