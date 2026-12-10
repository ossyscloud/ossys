#!/bin/python
"""!SciCalc: a scientific calculator.

Click the keys or type a sum; Return or = gives the answer, Escape clears, Backspace rubs out.
The display holds the sum as it is written, so brackets and precedence are what they look like:
2+3*4 is 14, and 2^10 is 1024. Trig keys work in degrees or radians (the Deg/Rad key).
M+ and M- add the answer to the memory or take it away; MR writes the memory into the sum.
Typed: s, c, t for sin, cos, tan; l for ln; q for sqrt; p for pi; ^ for a power.
"""

import math
import re

from ossys import wimp

# The keys, a row at a time: what each shows. What it adds to the sum is in WRITES if not itself.
KEYS = [
    ["Deg", "MC", "MR", "M+", "M-", "Del", "C"],
    ["sin", "cos", "tan", "7", "8", "9", "÷"],
    ["asin", "acos", "atan", "4", "5", "6", "×"],
    ["ln", "log", "exp", "1", "2", "3", "−"],
    ["x²", "xʸ", "√", "0", ".", "EE", "+"],
    ["π", "e", "1/x", "(", ")", "±", "="],
]
FUNCTIONS = ["asin", "acos", "atan", "sin", "cos", "tan", "ln", "log", "exp", "sqrt"]
WRITES = {"÷": "/", "×": "*", "−": "-", "x²": "^2", "xʸ": "^", "√": "sqrt(", "π": "pi", "EE": "E",
          **{f: f + "(" for f in FUNCTIONS}}
TYPED = {"Enter": "=", "Escape": "C", "Backspace": "Del", "*": "×", "/": "÷", "-": "−", "s": "sin", "c": "cos", "t": "tan",
         "l": "ln", "q": "√", "p": "π", "E": "EE"}
W, H, TOP, PAD = 52, 34, 50, 6
WIDTH, HEIGHT = len(KEYS[0]) * W + PAD, TOP + len(KEYS) * H + PAD
# A sum is made of these and nothing else: numbers, names we know, operators and brackets.
TOKEN = re.compile(r"\s*(\d+\.?\d*(?:E[+-]?\d+)?|\.\d+(?:E[+-]?\d+)?|[a-z]+|[-+*/^()])")
MOST = 12  # significant figures shown


def evaluate(sum_text, degrees=True):
    """The value of a sum as a number, or None if it is not one."""
    words, at = [], 0
    names = FUNCTIONS + ["pi", "e"]
    while at < len(sum_text):
        m = TOKEN.match(sum_text, at)
        if not m or (m.group(1).isalpha() and m.group(1) not in names):
            return None
        words.append("**" if m.group(1) == "^" else m.group(1))
        at = m.end()
    to_rad = math.radians if degrees else (lambda x: x)
    from_rad = math.degrees if degrees else (lambda x: x)
    scope = {
        "sin": lambda x: math.sin(to_rad(x)), "cos": lambda x: math.cos(to_rad(x)), "tan": lambda x: math.tan(to_rad(x)),
        "asin": lambda x: from_rad(math.asin(x)), "acos": lambda x: from_rad(math.acos(x)), "atan": lambda x: from_rad(math.atan(x)),
        "ln": math.log, "log": math.log10, "exp": math.exp, "sqrt": math.sqrt, "pi": math.pi, "e": math.e,
    }
    try:
        value = eval(" ".join(words), {"__builtins__": {}}, scope)
    except Exception:
        return None
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) else None


def show(value):
    """A number as the display writes it: whole numbers plainly, the rest to twelve figures."""
    if value is None:
        return "Error"
    if isinstance(value, int) or (value.is_integer() and abs(value) < 1e15):
        return str(int(value))
    text = f"{value:.{MOST}g}"
    return text.replace("e+", "E").replace("e-", "E-")


class Calc:
    def __init__(self):
        self.sum = ""          # what the display shows
        self.memory = 0.0
        self.degrees = True
        self.answered = False  # the display holds an answer: a digit starts a new sum, an operator carries on from it
        self.down = None       # the key being pressed, as (row, column)

    def press(self, key):
        if key == "Deg":
            self.degrees = not self.degrees
        elif key == "C":
            self.sum, self.answered = "", False
        elif key == "Del":
            # Rub out the last thing written: a whole name with its bracket, or one character.
            m = re.search(r"([a-z]+\(?|.)$", self.sum)
            self.sum = "" if self.answered or self.sum == "Error" else self.sum[: m.start()] if m else ""
            self.answered = False
        elif key == "=":
            self.sum, self.answered = show(evaluate(self.sum, self.degrees)), True
        elif key in ("M+", "M-"):
            value = evaluate(self.sum, self.degrees)
            if value is None:
                self.sum = "Error"
            else:
                self.memory += value if key == "M+" else -value
                self.sum = show(value)
            self.answered = True
        elif key == "MC":
            self.memory = 0.0
        elif key in ("1/x", "±"):
            if self.sum and self.sum != "Error":
                self.sum, self.answered = ("1/(" if key == "1/x" else "-(") + self.sum + ")", False
        else:
            adds = show(self.memory) if key == "MR" else WRITES.get(key, key)
            # After an answer, an operator carries on from it; anything else starts afresh.
            if self.sum == "Error" or (self.answered and adds[0] not in "+-*/^"):
                self.sum = ""
            self.sum, self.answered = self.sum + adds, False

    def draw(self, win):
        p = wimp.Picture().clear("#dddddd").field(PAD, PAD, WIDTH - 2 * PAD, TOP - 2 * PAD)
        p.colour("#666666").font(11).text(PAD + 6, PAD + 14, ("Deg" if self.degrees else "Rad") + ("   M" if self.memory else ""))
        # The end of a long sum is what is being written, so that is the end shown.
        text, size = self.sum or "0", 20
        while wimp.measure_text(text, size, "monospace") > WIDTH - 2 * PAD - 12 and len(text) > 1:
            text = text[1:]
        p.colour("black").font(size, "monospace").align("right").text(WIDTH - PAD - 6, TOP - PAD - 8, text).align("left").font(14)
        for r, row in enumerate(KEYS):
            for c, key in enumerate(row):
                label = ("Deg" if self.degrees else "Rad") if key == "Deg" else key
                p.button(PAD // 2 + c * W + 2, TOP + r * H + 2, W - 4, H - 4, label, down=self.down == (r, c))
        p.draw_on(win)
        win.set_title(f"SciCalc {self.sum}" if self.sum else "SciCalc")

    def key_at(self, x, y):
        r, c = (y - TOP) // H, (x - PAD // 2) // W
        return (r, c) if 0 <= r < len(KEYS) and 0 <= c < len(KEYS[0]) else None


def main():
    win = wimp.create_canvas("SciCalc", WIDTH, HEIGHT)
    win.set_fixed(True)
    win.set_help("This is the calculator. Click the keys or type a sum; Return gives the answer and Escape clears it.")
    calc = Calc()
    calc.draw(win)
    while True:
        event = wimp.poll()
        kind = event["kind"]
        if kind == "window-closed":
            return
        if kind == "pointer-down" and event["button"] == 1:
            calc.down = calc.key_at(event["x"], event["y"])
            calc.draw(win)
        elif kind == "pointer-up" and calc.down:
            # A key is pressed if the button comes up on the key it went down on.
            (r, c), calc.down = calc.down, None
            if calc.key_at(event["x"], event["y"]) == (r, c):
                calc.press(KEYS[r][c])
            calc.draw(win)
        elif kind == "key-press":
            typed = event["text"]
            key = TYPED.get(typed, typed if len(typed) == 1 and typed in "0123456789.+^()=e" else None)
            if key:
                calc.press(key)
                calc.draw(win)


if __name__ == "__main__":
    main()
