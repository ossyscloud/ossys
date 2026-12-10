#!/bin/python
"""!Help: interactive help.

While Help is running, its window says what is under the pointer and what can be done with
it: window tools, icons, menus, and whatever an application says about its own windows
(window.set_help). Its icon on the icon bar shows and hides the window; the icon's menu has Quit.
"""

from ossys import wimp

WIDTH, HEIGHT, LINE, ACROSS = 380, 112, 18, 46
IDLE = "Move the pointer over something to find out about it."


def wrapped(text, across=ACROSS):
    """The text as lines no longer than `across` characters, broken at spaces."""
    lines, line = [], ""
    for word in text.split():
        if line and len(line) + 1 + len(word) > across:
            lines.append(line)
            line = word
        else:
            line = f"{line} {word}".strip()
    return lines + ([line] if line else [])


def show(win, text):
    p = wimp.Picture().clear("#ffffdd").colour("black").font(14, "sans-serif")
    for i, line in enumerate(wrapped(text or IDLE)[:HEIGHT // LINE]):
        p.text(8, 20 + i * LINE, line)
    p.draw_on(win)


def open_window():
    win = wimp.create_canvas("Help", WIDTH, HEIGHT)
    win.set_fixed(True)
    win.set_help("This is the Help window. It says what the pointer is over.")
    show(win, "")
    return win


def main():
    icon = wimp.create_icon("Help", "!help")
    watch = wimp.watch_help()  # kept for as long as Help runs
    win = open_window()
    while True:
        event = wimp.poll()
        kind = event["kind"]
        if kind == "help" and win is not None:
            show(win, event["text"])
        elif kind == "window-closed" and win is not None and event["target"] == win.id():
            win = None
        elif kind == "icon-click" and event["button"] == 2:
            wimp.show_menu("Help", ["Quit"])
        elif kind == "icon-click":
            if win is None:
                win = open_window()
            else:
                win.close()
                win = None
        elif kind == "menu-choice":
            watch.close()
            return
        elif kind == "quit-request":
            wimp.answer_quit(True)
    del icon


if __name__ == "__main__":
    main()
