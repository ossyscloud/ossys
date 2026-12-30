"""The plan of a request that takes several actions (ADR 0175): a short list the model gives first, ticked off as it goes on.

A plan is words to look at. It allows nothing: an action in it is looked at, and asked about, as any other is. Its ticks are
not the model's to give either: it says which step it is at, and a step is shown as done only if what was last done in it worked.
"""

STEPS_MOST = 12         # in a plan
IN_ALL = 20             # with those of an earlier one, where a plan is changed on the way
MARKS = {"todo": "\u25cb", "now": "\u25b8", "done": "\u2713", "not": "\u2717"}


class Plan:
    """`steps`: a dictionary for each, {"text", "state", "why"}, `state` one of MARKS. `tried`: for each, what came of its
    actions, in turn: "" or why not."""

    def __init__(self):
        self.steps, self.tried = [], []

    def make(self, texts):
        """A plan, or another in place of the steps not yet begun. Where each step begun is now, by where it was. Raises Refused."""
        import actions as x     # (here, as it takes in this one itself)
        import anguslib as a
        if not isinstance(texts, list) or not 2 <= len(texts) <= STEPS_MOST or not all(isinstance(t, str) and a.one_line(x.clean(t)) for t in texts):
            raise x.Refused(f"A plan is a list of 2 to {STEPS_MOST} steps, each in a few words.")
        begun = [i for i, s in enumerate(self.steps) if s["state"] != "todo"]
        if len(begun) + len(texts) > IN_ALL:
            raise x.Refused("The plan has been changed too often. Go on with the one there is.")
        self.tried = [self.tried[i] for i in begun] + [[] for _ in texts]
        now = {was: i for i, was in enumerate(begun)}
        self.steps = [self.steps[i] for i in begun] + [{"text": a.one_line(x.clean(t), 160), "state": "todo", "why": ""} for t in texts]
        return now

    def at(self):
        return next((i for i, s in enumerate(self.steps) if s["state"] == "now"), None)

    def mark(self, number, state):
        """What the model says of a step (counted from 1). What it is told. Raises Refused."""
        import actions as x
        if type(number) is not int or not 1 <= number <= len(self.steps) or state not in ("now", "done", "not_done"):
            raise x.Refused("There is no such step, or it cannot be marked so.")
        i, now = number - 1, self.at()
        if state != "now":
            if self.steps[i]["state"] in ("todo", "now"):
                self.settle(i, state == "done")
        elif now != i:
            if now is not None:
                self.settle(now, True)
            self.steps[i].update(state="now", why="")
            self.tried[i] = []
        s = self.steps[i]
        words = {"now": "the one being done", "done": "done", "not": "not done"}[s["state"]]
        return f"Step {number} is shown as {words}{': ' + s['why'].rstrip('.') if s['why'] else ''}."

    def settle(self, i, done):
        """A step is over: done if the model says so and what was last tried in it worked."""
        tried, s = self.tried[i], self.steps[i]
        bad = [why for why in tried if why]
        if tried and tried[-1]:
            s.update(state="not", why=tried[-1])
        elif not done:
            s.update(state="not", why="")
        else:
            s.update(state="done", why="no action was needed" if not tried else f"{len(bad)} of {len(tried)} actions in it did not work" if bad else "")

    def acted(self, why):
        """An action was done (""), or was not. The step it was in, or None."""
        if (i := self.at()) is None:
            i = next((n for n, s in enumerate(self.steps) if s["state"] == "todo"), None)
            if i is None:
                return None
            self.steps[i]["state"] = "now"
        self.tried[i].append(why)
        return i

    def ended(self, end):
        """The plan as the conversation keeps it, once the answer has ended as `end` says (converse's)."""
        for i, s in enumerate(self.steps):
            if s["state"] == "now" and end == "stop":
                self.settle(i, True)
            elif s["state"] == "now":
                s.update(state="not", why="stopped here")
            elif s["state"] == "todo":
                s["why"] = "Angus did not say that it was done" if end == "stop" else "not begun"
        return [dict(s) for s in self.steps]


def sound(steps):
    """Whether what a conversation's file says is a plan, is one."""
    return isinstance(steps, list) and all(isinstance(s, dict) and isinstance(s.get("text"), str) and isinstance(s.get("why"), str) and s.get("state") in MARKS for s in steps)


def count(steps):
    return f"{sum(s['state'] == 'done' for s in steps)} of {len(steps)} steps done"


def account(steps):
    """What came of a plan, in one line, as the model is told of it with the user's next message."""
    said = {"todo": "not done", "now": "not done", "done": "done", "not": "not done"}
    return "; ".join(f"{i}. {s['text']}: {said[s['state']]}{f' ({s["why"]})' if s['why'] else ''}" for i, s in enumerate(steps, 1))
