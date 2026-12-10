#!/bin/python
"""!Chars: every character, to click on.

A click on a character types it into whatever you were last typing in: a text window, a
field in a box, or a terminal. Useful for letters and signs the keyboard does not have.
"""

from ossys import wimp

ACROSS, CELL = 16, 26
# Latin-1, then signs that are often wanted: punctuation, currency, arrows, mathematics, Greek.
CHARS = ([chr(c) for c in range(0x21, 0x7F)] + [chr(c) for c in range(0xA1, 0x100) if c != 0xAD]
         + list("–—‘’“”…•€™←↑→↓≠≤≥≈∞√∑∏πΩαβγδλμσ"))
ROWS = -(-len(CHARS) // ACROSS)


def draw(win, lit=-1):
    p = wimp.Picture().clear("white").font(16, "sans-serif")
    for i, ch in enumerate(CHARS):
        r, c = divmod(i, ACROSS)
        if i == lit:
            p.colour("#ffffbb").rect(c * CELL, r * CELL, CELL, CELL)
        p.colour("#cccccc").box(c * CELL, r * CELL, CELL, CELL)
        p.colour("black").text(c * CELL + 7, r * CELL + 19, ch)
    p.draw_on(win)


def main():
    win = wimp.create_canvas("Chars", ACROSS * CELL, ROWS * CELL)
    win.set_fixed(True)
    win.set_help("This is Chars. Click a character to type it where you were last typing.")
    draw(win)
    while True:
        event = wimp.poll()
        if event["kind"] == "window-closed":
            return
        if event["kind"] == "pointer-down" and event["button"] == 1:
            i = (event["y"] // CELL) * ACROSS + event["x"] // CELL
            if 0 <= event["x"] < ACROSS * CELL and 0 <= i < len(CHARS):
                wimp.type_text(CHARS[i])
                draw(win, i)


if __name__ == "__main__":
    main()
