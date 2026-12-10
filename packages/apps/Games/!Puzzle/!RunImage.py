#!/bin/python
"""!Puzzle: the fifteen puzzle. Click a tile beside the gap to slide it; put them in order."""

import random

from ossys import wimp

N, TILE = 4, 60
SOLVED = list(range(1, N * N)) + [0]


def neighbours(i):
    r, c = divmod(i, N)
    return [j for j, ok in ((i - N, r > 0), (i + N, r < N - 1), (i - 1, c > 0), (i + 1, c < N - 1)) if ok]


def shuffled():
    """A mixed-up board that can be solved: made by sliding tiles at random from the solved one."""
    tiles = SOLVED[:]
    gap = tiles.index(0)
    for _ in range(200):
        other = random.choice(neighbours(gap))
        tiles[gap], tiles[other] = tiles[other], tiles[gap]
        gap = other
    return tiles


def draw(win, tiles):
    p = wimp.Picture().clear("#888888").font(24)
    for i, n in enumerate(tiles):
        if n:
            r, c = divmod(i, N)
            p.button(c * TILE + 2, r * TILE + 2, TILE - 4, TILE - 4, n)
    p.draw_on(win)
    win.set_title("Puzzle (solved)" if tiles == SOLVED else "Puzzle")


def main():
    win = wimp.create_canvas("Puzzle", N * TILE, N * TILE)
    win.set_fixed(True)
    tiles = shuffled()
    draw(win, tiles)
    while True:
        event = wimp.poll()
        if event["kind"] == "window-closed":
            return
        if event["kind"] == "key-press" and event["text"].lower() == "n":
            tiles = shuffled()
            draw(win, tiles)
        if event["kind"] == "pointer-down" and event["button"] == 1:
            i = (event["y"] // TILE) * N + event["x"] // TILE
            gap = tiles.index(0)
            if 0 <= i < N * N and i in neighbours(gap):
                tiles[gap], tiles[i] = tiles[i], 0
                draw(win, tiles)


if __name__ == "__main__":
    main()
