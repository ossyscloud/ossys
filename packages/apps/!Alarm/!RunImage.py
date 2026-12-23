#!/bin/python
"""!Alarm: a clock on the icon bar, and alarms.

The icon shows the time. A click on it sets an alarm; its menu lists the alarms set, and has
Quit. When an alarm is due a box shows its message, and a notification says so too (seen while
OSSys's tab is hidden, if the browser is allowed to show them).

It is the example of an application using window templates alone: the "Set
alarm" window is drawn in !WinEd and kept in the file Templates beside this program, made by its
name, and its gadgets are read and its events told by their names.
"""

import os
import time

from ossys import templates, wimp

APP = os.path.dirname(os.path.abspath(__file__))
# The application's windows, read once: each is made by name whenever it is wanted.
TEMPLATES = templates.load(os.path.join(APP, "Templates"))


def now():
    t = time.localtime()
    return f"{t.tm_hour:02d}:{t.tm_min:02d}"


def valid(when):
    return len(when) == 5 and when[2] == ":" and when.replace(":", "").isdigit() and int(when[:2]) < 24 and int(when[3:]) < 60


def main():
    shown = now()
    icon = wimp.create_icon(shown, "!alarm")
    # (Alarm stays for its alarms where applications are not kept resident: watching the option says so.)
    resident = wimp.watch_options(["apps.resident"])  # noqa: F841
    alarms = []          # (time, message), not yet gone off
    form = None          # the "Set alarm" window while it is open
    boxes = []           # kept until answered
    while True:
        event = wimp.poll(1000)
        kind = event["kind"]
        ours = templates.event(event)    # an event of a template window, naming the gadget; else None
        if kind == "icon-click" and event["button"] == 2:
            listing = ["Alarms set"] + ([f"{t}  {m}" for t, m in sorted(alarms)] or ["None"])
            wimp.show_menu("Alarm", [("Alarms", listing), "Set alarm...", "Quit"])
        elif (kind == "icon-click" or (kind == "menu-choice" and event["index"] == 1)) and form is None:
            form = TEMPLATES.create("set", values={"time": now()})
        elif kind == "menu-choice" and event["index"] == 2:
            return
        elif ours and ours.kind == "clicked" and ours.name == "set":
            when = form.get("time").strip()
            if not valid(when):
                boxes.append(wimp.create_box("Message from Alarm", "The time must be given as HH:MM, such as 07:30."))
                continue
            alarms.append((when, form.get("message") or "Alarm"))
            form.close()
            form = None
        elif ours and ours.kind == "clicked" and ours.name == "cancel":
            form.close()
            form = None
        elif ours and ours.kind == "closed":
            form = None
        # The clock, and any alarm that has come due.
        if now() != shown:
            shown = now()
            icon.set_name(shown)
        for alarm in [a for a in alarms if a[0] == shown]:
            alarms.remove(alarm)
            boxes.append(wimp.create_box("Message from Alarm", f"{alarm[0]}  {alarm[1]}"))
            try:
                wimp.notify(f"Alarm {alarm[0]}", alarm[1], 2)
            except Exception:  # (a desktop older than notifications: the box is enough)
                pass


if __name__ == "__main__":
    main()
