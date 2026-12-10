#!/bin/python
"""!Patience: Klondike, the card game for one.

Build the four foundations (top right) up from ace to king, a suit on each. The seven piles
below are built downwards in alternating colours; an empty one takes a king. Drag a face-up
card, with whatever lies on it, to another pile. Click the stock (top left) to turn a card
over; click a card without moving it to send it to a foundation. The menu has New game, Undo
and Auto finish. PATIENCE_SEED (or an argument) fixes the deal.
"""

import os
import random
import sys

from ossys import wimp

STOCK, WASTE, FOUND, TABLEAU, PILES = 0, 1, 2, 6, 13
RANKS = " A 2 3 4 5 6 7 8 9 10 J Q K".split(" ")
SUITS = "♠♥♦♣"   # a card is (rank, suit): rank 1 (ace) to 13 (king); suits 1 and 2 are red


class Game:
    """The cards and the rules. piles[STOCK] and [WASTE], four foundations, seven tableau
    piles (the last card of each list is the top one); down[p] counts p's face-down cards."""

    def __init__(self, rng):
        deck = [(r, s) for s in range(4) for r in range(1, 14)]
        rng.shuffle(deck)
        self.piles = [[] for _ in range(PILES)]
        self.down = [0] * PILES
        for i in range(7):
            self.piles[TABLEAU + i] = [deck.pop() for _ in range(i + 1)]
            self.down[TABLEAU + i] = i
        self.piles[STOCK] = deck
        self.moves, self.history = 0, []

    def _remember(self):
        self.history.append(([p[:] for p in self.piles], self.down[:], self.moves))
        self.moves += 1

    def undo(self):
        if self.history:
            self.piles, self.down, self.moves = self.history.pop()

    def won(self):
        return sum(len(p) for p in self.piles[FOUND:TABLEAU]) == 52

    def all_up(self):
        return not any(self.down)

    def movable(self, src, i):
        """Whether the cards of pile `src` from index i up can be picked up."""
        pile = self.piles[src]
        if src == STOCK or not 0 <= i < len(pile):
            return False
        return i >= self.down[src] if src >= TABLEAU else i == len(pile) - 1

    def fits(self, cards, dest):
        """Whether `cards` (the first is the lowest in the heap) may be put on pile `dest`."""
        (rank, suit), top = cards[0], (self.piles[dest] or [None])[-1]
        if FOUND <= dest < TABLEAU:
            return len(cards) == 1 and (rank == 1 if top is None else (top[0] + 1, top[1]) == (rank, suit))
        if dest >= TABLEAU:
            return rank == 13 if top is None else top[0] == rank + 1 and (top[1] in (1, 2)) != (suit in (1, 2))
        return False

    def move(self, src, i, dest):
        """Moves the cards of `src` from index i up to `dest`, if the rules allow."""
        if src == dest or not self.movable(src, i) or not self.fits(self.piles[src][i:], dest):
            return False
        self._remember()
        self.piles[dest] += self.piles[src][i:]
        del self.piles[src][i:]
        if src >= TABLEAU and self.down[src] == len(self.piles[src]) > 0:
            self.down[src] -= 1   # the card uncovered is turned over
        return True

    def deal(self):
        """Turns a card from the stock onto the waste; an empty stock takes the waste back."""
        stock, waste = self.piles[STOCK], self.piles[WASTE]
        if not stock and not waste:
            return False
        self._remember()
        if stock:
            waste.append(stock.pop())
        else:
            stock[:] = reversed(waste)
            waste.clear()
        return True

    def home(self, src):
        """Sends the top card of `src` to a foundation, if one will have it."""
        i = len(self.piles[src]) - 1
        return src != STOCK and i >= 0 and any(self.move(src, i, d) for d in range(FOUND, TABLEAU))

    def finish_step(self):
        """One step of finishing off: a card home, or else a card from the stock."""
        return any(self.home(s) for s in [WASTE, *range(TABLEAU, PILES)]) or self.deal()


# The table: a fixed size, big enough for the longest pile there can be.
CW, CH, GAP, TOP, FAN_DOWN, FAN_UP = 56, 78, 10, 10, 8, 20
TAB = TOP + CH + 14
WIDTH, HEIGHT = 7 * CW + 8 * GAP, TAB + 6 * FAN_DOWN + 12 * FAN_UP + CH + GAP
BAIZE, BACK = "#207040", "#2a4d9c"


def spot(pile):
    """Where a pile's first card goes."""
    if pile >= TABLEAU:
        return GAP + (pile - TABLEAU) * (CW + GAP), TAB
    return GAP + (pile if pile < FOUND else pile + 1) * (CW + GAP), TOP


def place(game, pile, i):
    """Where card i of a pile is drawn: only the tableau piles are spread out."""
    x, y = spot(pile)
    if pile >= TABLEAU:
        d = game.down[pile]
        y += min(i, d) * FAN_DOWN + max(0, i - d) * FAN_UP
    return x, y


def hit(game, x, y):
    """The pile and card at a point: (pile, index), (pile, -1) for an empty pile, or None."""
    for pile in range(PILES):
        for i in range(len(game.piles[pile]) - 1, -2, -1):
            px, py = place(game, pile, max(i, 0))
            if px <= x < px + CW and py <= y < py + CH and (i >= 0 or not game.piles[pile]):
                return pile, i
    return None


def pile_under(x, y):
    """The pile a card whose corner is at (x, y) has been dropped on, or None."""
    col = (x + CW // 2 - GAP // 2) // (CW + GAP)
    if not 0 <= col < 7:
        return None
    if y + CH // 2 >= TAB - 7:
        return TABLEAU + col
    return None if col == 2 else col if col < 2 else col - 1


def draw_face(p, x, y, card):
    rank, suit = card
    p.colour("white").rect(x, y, CW, CH).colour("#222222").box(x, y, CW, CH)
    p.colour("#cc0000" if suit in (1, 2) else "black")
    p.font(14).text(x + 4, y + 16, RANKS[rank] + SUITS[suit]).font(30).text(x + CW // 2 - 11, y + CH - 16, SUITS[suit])


def draw_back(p, x, y, whole):
    """A face-down card. Only the top one of a pile shows its whole pattern."""
    p.colour(BACK).rect(x, y, CW, CH).colour("#222222").box(x, y, CW, CH).colour("white").box(x + 3, y + 3, CW - 6, CH - 6)
    if whole:
        p.colour("#8fa8e0")
        for i in range(x + 10, x + CW - 4, 6):
            p.line(i, y + 4, i, y + CH - 3)
        for j in range(y + 10, y + CH - 4, 6):
            p.line(x + 4, j, x + CW - 3, j)


def draw_pile(p, game, pile, hide=0):
    """Draws a pile, leaving out its top `hide` cards (those being dragged)."""
    cards = game.piles[pile][:len(game.piles[pile]) - hide]
    x, y = spot(pile)
    if not cards:
        p.colour("#185530").rect(x, y, CW, CH).colour("#60a078").box(x, y, CW, CH)
        if pile == STOCK:
            p.ring(x + CW // 2, y + CH // 2, 12)
    elif pile == STOCK:
        draw_back(p, x, y, True)
    elif pile < TABLEAU:
        draw_face(p, x, y, cards[-1])
    else:
        for i, card in enumerate(cards):
            x, y = place(game, pile, i)
            if i < game.down[pile]:
                draw_back(p, x, y, i == len(cards) - 1)
            else:
                draw_face(p, x, y, card)


def draw_all(win, game):
    p = wimp.Picture().clear(BAIZE)
    for pile in range(PILES):
        draw_pile(p, game, pile)
    p.draw_on(win)
    win.set_title(f"Patience: {game.moves} move{'' if game.moves == 1 else 's'}" + (", won" if game.won() else ""))


def draw_drag(win, game, src, i, old, new):
    """Moves the dragged cards from `old` to `new`, drawing again only the piles they were over."""
    cards = game.piles[src][i:]
    height = CH + (len(cards) - 1) * FAN_UP
    p = wimp.Picture().colour(BAIZE).rect(old[0] - 1, old[1] - 1, CW + 3, height + 3)
    for pile in range(PILES):
        x, y = spot(pile)
        bottom = place(game, pile, max(len(game.piles[pile]) - 1, 0))[1] + CH
        if x - 3 < old[0] + CW and old[0] < x + CW + 3 and y - 3 < old[1] + height and old[1] < bottom + 3:
            draw_pile(p, game, pile, len(cards) if pile == src else 0)
    for n, card in enumerate(cards):
        draw_face(p, new[0], new[1] + n * FAN_UP, card)
    p.draw_on(win)


def main(argv=None):
    argv = sys.argv if argv is None else argv
    seed = os.environ.get("PATIENCE_SEED") or (argv[1] if len(argv) > 1 else None)
    rng = random.Random(int(seed) if seed and seed.isdigit() else seed)
    win = wimp.create_canvas("Patience", WIDTH, HEIGHT)
    game = Game(rng)
    boxes = []
    drag = None   # while cards are held: [pile, index, grip x, grip y, where they are, moved]
    draw_all(win, game)

    def after_move(was):
        draw_all(win, game)
        if game.won() and game.moves != was:
            boxes.append(wimp.create_box("Patience", f"The game is out, in {game.moves} moves."))

    while True:
        event = wimp.poll()
        kind, x, y = event["kind"], event["x"], event["y"]
        if kind == "window-closed" and event["target"] == win.id():
            return
        if kind == "window-resized":
            draw_all(win, game)
        elif kind == "pointer-down" and event["button"] == 2:
            wimp.show_menu("Patience", [
                "New game",
                {"text": "Undo", "disabled": not game.history},
                {"text": "Auto finish", "disabled": game.won() or not game.all_up(), "separator": True},
                "Misc",
                {"text": "Info", "parent": 3, "info": ["About this program\t!patience", "Name: Patience", "Purpose: Klondike, the card game for one", "Version: 1.00"]},
            ])
        elif kind == "menu-choice":
            was = game.moves
            if event["index"] == 0:
                game = Game(rng)
            elif event["index"] == 1:
                game.undo()
            elif event["index"] == 2:
                while not game.won() and game.all_up() and game.finish_step():
                    draw_all(win, game)
            drag = None
            after_move(was if event["index"] == 2 else game.moves)
        elif kind == "pointer-down" and event["button"] == 1:
            at = hit(game, x, y)
            if at and at[0] == STOCK:
                game.deal()
                draw_all(win, game)
            elif at and game.movable(*at):
                px, py = place(game, *at)
                drag = [at[0], at[1], x - px, y - py, (px, py), False]
        elif kind == "pointer-move" and drag:
            new = (x - drag[2], y - drag[3])
            if drag[5] or abs(new[0] - drag[4][0]) + abs(new[1] - drag[4][1]) > 3:
                draw_drag(win, game, drag[0], drag[1], drag[4], new)
                drag[4], drag[5] = new, True
        elif kind == "pointer-up" and drag:
            src, i, moved, was = drag[0], drag[1], drag[5], game.moves
            dest = pile_under(*drag[4])
            drag = None
            if not moved:
                if i == len(game.piles[src]) - 1:
                    game.home(src)   # a click: off to a foundation, if it can go
            elif dest is not None:
                game.move(src, i, dest)   # a drop the rules do not allow goes back
            after_move(was)


if __name__ == "__main__":
    main()
