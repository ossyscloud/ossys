#!/bin/python
"""!Scribble: draw with the mouse. A small program to show a window a program draws in.

Hold select and move to draw. Keys: r, g, b and k pick red, green, blue and black; c clears.
"""

from ossys import wimp

COLOURS = {"r": "#d00000", "g": "#00a000", "b": "#0040d0", "k": "#000000"}


def main():
    icon = wimp.create_icon("Scribble", "!scribble")
    win = wimp.create_canvas("Scribble", 420, 300)
    colour = COLOURS["k"]
    last = None

    def title():
        win.set_title(f"Scribble ({[k for k, v in COLOURS.items() if v == colour][0]})")

    wimp.Picture().clear("white").colour("#666").font(13).text(10, 20, "Hold select and move to draw. r g b k: colour. c: clear.").draw_on(win)
    title()
    while True:
        event = wimp.poll()
        kind = event["kind"]
        if kind == "window-closed":
            return
        if kind == "icon-click" and event["button"] == 2:
            wimp.show_menu("Scribble", ["Quit"])
        elif kind == "menu-choice":
            return
        elif kind == "pointer-down" and event["button"] == 1:
            last = (event["x"], event["y"])
            wimp.Picture().colour(colour).circle(last[0], last[1], 2).draw_on(win)
        elif kind == "pointer-move" and last:
            here = (event["x"], event["y"])
            wimp.Picture().colour(colour).width(4).line(*last, *here).draw_on(win)
            last = here
        elif kind == "pointer-up":
            last = None
        elif kind == "key-press":
            key = event["text"].lower()
            if key in COLOURS:
                colour = COLOURS[key]
                title()
            elif key == "c":
                wimp.Picture().clear("white").draw_on(win)
    del icon


if __name__ == "__main__":
    main()
