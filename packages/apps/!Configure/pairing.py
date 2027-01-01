"""Pairing this browser with OSSys Helper for one of its jobs, as a part of a pane (ADR 0199, 0201, 0204): asked at a button,
answered in the app's window. The asking waits in a thread, which calls `wake` when there is something to show."""

import threading

import ossys

INTERFACE = "ossys:helper/pairing@0.2"


class Pairing:
    def __init__(self, job, wake):
        self.job, self.wake = job, wake
        self.asking, self.number, self.said, self.turn, self.new = False, "", "", 0, False

    def call(self, what):
        """Does `what` with the interface: its answer, or None where it could not (`said` has why)."""
        try:
            with ossys.lookup(INTERFACE) as h:
                return what(h)
        except LookupError:
            self.said = "It is not there for Configure (the Net module's ossys:helper interface)."
        except (ossys.Error, ossys.CallError) as e:
            self.said = str(getattr(e, "code", None) or e)
        return None

    def paired(self):
        s = self.call(lambda h: h.status_for(self.job))
        return bool(s and s["paired"])

    def words(self):
        """What the pane says of it."""
        if self.asking:
            return [f"OSSys Helper asks about this site, and shows the number {self.number}. If its window shows the same number, press Yes there." if self.number
                    else "Asking OSSys Helper. If the browser asks whether this site may reach this computer (or apps on this device), allow it."]
        s = self.call(lambda h: h.status_for(self.job))
        now = [self.said] if self.said else []
        if s and s["paired"]:
            return [*now, f"Paired with this browser. {s['message']}"]
        return [*now, "Start OSSys Helper on this computer, then press Pair. Each of its jobs is asked by itself: a yes to one is none to another."]

    def ask(self):
        if self.asking:
            return
        self.asking, self.number, self.said, self.turn = True, "", "", self.turn + 1
        threading.Thread(target=self.work, args=(self.turn,), daemon=True).start()

    def work(self, turn):
        def tell(**now):
            if turn == self.turn:
                self.__dict__.update(now)
                self.wake()
        try:
            with ossys.lookup(INTERFACE) as h:
                tell(number=h.pair_for(self.job))
                h.outcome()
            tell(asking=False, number="", said="", new=True)
        except (LookupError, ossys.Error, ossys.CallError) as e:
            tell(asking=False, number="", said=str(getattr(e, "code", None) or e))

    def done(self):
        """Whether it has just been paired: true once."""
        new, self.new = self.new, False
        return new

    def cancel(self):
        self.turn += 1
        self.asking, self.number, self.said = False, "", "It was left off."
        self.call(lambda h: h.cancel())

    def close(self):
        self.turn += 1
        if self.asking:
            self.asking = False
            self.call(lambda h: h.cancel())
