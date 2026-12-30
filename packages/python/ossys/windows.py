"""ossys.windows: the window list, for a task list or a pager.

    from ossys import wimp, windows

    windows.watch()                       # windows-changed and workspace-changed events
    for w in windows.list():              # dicts: id, title, task, kind, sprite, workspace,
        print(w["title"], w["task"])      # iconised, focused, group, front, x, y, width, height, z
    windows.raise_window(w["id"])

Acting on other programs' windows is a privilege: a program may use this only if it has been
granted the interface ossys:desktop/windows. An application in /apps asks for it in its !Boot:

    filer grant ossys:desktop/windows@0.1

and the user may grant it to any program by typing `*grant <path> ossys:desktop/windows@0.1` at the
Supervisor's prompt (F12, or the `supervisor` program in a Terminal window).
Without it, the first call raises PermissionError.

Events arrive with the program's others, from wimp.poll(): "windows-changed" (target is the
window, text what changed: "opened", "closed", "title", "focus", "iconised", "restored",
"workspace", "group" or "moved") and "workspace-changed" (index is the workspace shown, x how
many there are).
"""

import ossys

__all__ = ["list", "watch", "present_iconised", "raise_window", "iconise", "restore", "close", "move_to_workspace",
           "place", "room", "workspace", "workspace_count", "switch_workspace"]

INTERFACE = "ossys:desktop/windows@0.1"
_service = None


def _windows():
    global _service
    if _service is None:
        try:
            _service = ossys.lookup(INTERFACE)
        except LookupError as e:
            if "denied" in str(e):
                raise PermissionError(f"this program has not been granted {INTERFACE}: an application asks for it in its !Boot "
                                      f"(filer grant {INTERFACE}), or the user grants it with *grant <program> {INTERFACE}") from None
            raise
    return _service


def list():  # noqa: A001 (the interface's own name)
    """The windows on the desktop: applications' windows, not dialogue boxes or the pinboard."""
    return _windows().list()


def watch():
    """Starts windows-changed and workspace-changed events. Keep the handle: closing it stops them."""
    return _windows().watch()


def present_iconised():
    """Says that this program shows iconised windows (a task list does), so that windows can be
    iconised to it rather than to the pinboard (when the option windows.iconise-to says so).
    Keep the handle; when it is closed, or the program ends, they go to the pinboard again."""
    return _windows().present_iconised()


def raise_window(window_id):
    """Brings a window to the front with the keyboard: restored, and its workspace shown."""
    return getattr(_windows(), "raise")(window_id)  # ("raise" is a word Python keeps)


def iconise(window_id):
    """Iconises a window's frame, as its iconise tool does."""
    return _windows().iconise(window_id)


def restore(window_id):
    """Puts an iconised window back on the screen (with the keyboard)."""
    return _windows().restore(window_id)


def close(window_id):
    """Closes a window as its close tool does: a program that asks before closing is asked."""
    # (A handle's own close() closes the handle: the interface's close is reached by name.)
    return _windows().__getattr__("close")(window_id)


def move_to_workspace(window_id, workspace):
    """Moves a window's frame, with its tabs, to a workspace (from 0; -1: every workspace)."""
    return _windows().move_to_workspace(window_id, workspace)


def place(window_id, x, y, width, height):
    """Gives a window's frame a place and size, above the others, without the keyboard (0.2)."""
    return _windows().place(window_id, x, y, width, height)


def room():
    """The room windows have, as the page has it now: a dict of width, height, phone (each window fills it) and seen
    (the page is in view) (0.2)."""
    return _windows().room()


def workspace():
    """The workspace shown, from 0."""
    return _windows().workspace()


def workspace_count():
    """How many workspaces there are (the option desktop.workspaces)."""
    return _windows().workspace_count()


def switch_workspace(n):
    """Shows workspace n (from 0)."""
    return _windows().switch_workspace(n)
