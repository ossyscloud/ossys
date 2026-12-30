"""The Scheduled tasks section's pane: the user's crontab, as a list of tasks.

The tasks are the jobs of $HOME/.config/cron/crontab, the file `crontab -e` edits and the cron service (/bin/crond)
runs; this pane reads and writes the same file, so either way works and each sees the other's changes. Its syntax is
programs/system/cron.h's, which this keeps to: five time fields or an @ word, then the command; "#" straight before
a job turns it off; a line "# run-if-missed" before a job that runs at most once a day has it run at the next start
when its time passed while OSSys was not running. Lines this does not understand, comments and variables are kept
as they are.

The list shows each task's time in words where it is a simple one ("Every day at 09:00"), else its fields; its
command; whether it is on; and its last run, from the service's records (/tmp/.cron-runs for this session,
~/.config/cron/state for marked tasks). Add... and Edit... open a window of the task's own; Remove, Run now (the
service runs it, "run <key>" on its socket @ossys-cron), and Turn off / Turn on act at once. After writing the file
the pane tells the service ("reload"), which reads it at once. While the pane is open it claims the pseudo-type
cron-changed, which the service offers whenever it has read a changed crontab or a task has started or ended, so it
shows what `crontab` or an editor did meanwhile.
"""

import os
import re
import socket
import time

from ossys import wimp
from wrapped import wrapped

HOME_OPTION = "system.home"
HOME = os.environ.get("HOME") or "/home"
DIR = os.path.join(HOME, ".config", "cron")
CRONTAB = os.path.join(DIR, "crontab")
STATE = os.path.join(DIR, "state")
RUNS = "/tmp/.cron-runs"
MARK = "# run-if-missed"
CHANGED = "cron-changed"

MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]
DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
SPECIAL = {"@yearly": "0 0 1 1 *", "@annually": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0",
           "@daily": "0 0 * * *", "@midnight": "0 0 * * *", "@hourly": "0 * * * *"}
ENV = re.compile(r"^[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*=")

# The kinds of schedule the task window offers, as (shown, id).
KINDS = [("Every few minutes", "minutes"), ("Every hour", "hour"), ("Every day", "day"), ("On days of the week", "week"),
         ("Every month", "month"), ("At the start", "start"), ("Custom", "custom")]


def key_of(text):
    """A job's key: the FNV-1a hash of its text, as the service has it."""
    h = 2166136261
    for b in text.encode():
        h = ((h ^ b) * 16777619) & 0xFFFFFFFF
    return f"{h:08x}"


def _value(s, i, names, base):
    if i < len(s) and s[i].isdigit():
        j = i
        while j < len(s) and s[j].isdigit():
            j += 1
        return int(s[i:j]), j
    if names and s[i:i + 3].isalpha() and len(s[i:i + 3]) == 3 and not s[i + 3:i + 4].isalpha():
        low = s[i:i + 3].lower()
        if low in names:
            return names.index(low) + base, i + 3
    raise ValueError("a value is not a number or a name")


def field(text, lo, hi, names=None, base=0):
    """One field's values, as a set; ValueError says why it is not one."""
    out, i = set(), 0
    while True:
        rng = True
        if text[i:i + 1] == "*":
            a, b, i = lo, hi, i + 1
        else:
            rng = False
            a, i = _value(text, i, names, base)
            b = a
            if text[i:i + 1] == "-":
                b, i = _value(text, i + 1, names, base)
                rng = True
        step = 1
        if text[i:i + 1] == "/":
            if not text[i + 1:i + 2].isdigit():
                raise ValueError("a step is not a number above 0")
            step, i = _value(text, i + 1, None, 0)
            if step <= 0:
                raise ValueError("a step is not a number above 0")
            if not rng:
                b = hi
        if a < lo or b > hi or a > b:
            raise ValueError("a value is out of range")
        out.update(range(a, b + 1, step))
        if text[i:i + 1] == ",":
            i += 1
            continue
        if i < len(text):
            raise ValueError("a field has something cron does not read")
        return out


def parse(text):
    """A job's text: (schedule as written, its fields or None for @reboot, command). ValueError if it is not one."""
    words = text.strip(" \t").split(None, 1) if text.strip(" \t") else []
    if words and words[0].startswith("@"):
        word = words[0].lower()
        if len(words) < 2 or not words[1].strip():
            raise ValueError("there is no command")
        if word == "@reboot":
            return words[0], None, words[1]
        if word not in SPECIAL:
            raise ValueError("an @ word cron does not know")
        return words[0], fields(SPECIAL[word]), words[1]
    parts = re.split(r"[ \t]+", text.strip(" \t"), maxsplit=5)
    if len(parts) < 6 or not parts[5].strip():
        raise ValueError("there is no command" if len(parts) == 5 else "fewer than five time fields")
    return " ".join(parts[:5]), fields(" ".join(parts[:5])), parts[5]


def fields(schedule):
    """Five fields' values: (minutes, hours, days, months, weekdays, day field '*', weekday field '*')."""
    f = schedule.split()
    if len(f) != 5:
        raise ValueError("five time fields, please")
    dow = field(f[4], 0, 7, DAYS, 0)
    if 7 in dow:
        dow = (dow - {7}) | {0}
    return (field(f[0], 0, 59), field(f[1], 0, 23), field(f[2], 1, 31), field(f[3], 1, 12, MONTHS, 1), dow, f[2] == "*", f[4] == "*")


def check_schedule(schedule):
    """Why a schedule (five fields or an @ word) is not one, or ""."""
    try:
        parse(schedule + " x")
        return ""
    except ValueError as e:
        return str(e)


def daily(f):
    """Whether fields run at most once a day (one minute and one hour)."""
    return f is not None and len(f[0]) == 1 and len(f[1]) == 1


class Crontab:
    """The file as lines, with the jobs found in it: each a dict of line, mark (the line of its "# run-if-missed"
    or None), on, text (its schedule and command, as written), schedule, fields, command, key."""

    def __init__(self, text):
        self.lines = text.split("\n")
        if self.lines and self.lines[-1] == "":
            self.lines.pop()
        self.jobs, self.unread = [], []
        mark = None
        for i, raw in enumerate(self.lines):
            line = raw[:-1] if raw.endswith("\r") else raw
            p = line.lstrip(" \t")
            if p.startswith("#") and p[1:].strip(" \t") == MARK[1:].strip():
                mark = i
                continue
            if not p:
                mark = None
                continue
            on = not p.startswith("#")
            body = p if on else p[1:]
            if not on and (not body or body[0] in " \t"):
                mark = None
                continue
            if on and ENV.match(p):
                mark = None
                continue
            try:
                schedule, f, command = parse(body)
            except ValueError as e:
                if on:
                    self.unread.append((i + 1, str(e), line))
                mark = None
                continue
            self.jobs.append({"line": i, "mark": mark, "on": on, "text": body, "schedule": schedule, "fields": f,
                              "command": command, "key": key_of(body), "missed": mark is not None and daily(f)})
            mark = None

    def text(self):
        return "".join(line + "\n" for line in self.lines)

    def put(self, job, schedule, command, on, missed):
        """A job changed in its place (job None: a new one at the end), its mark with it."""
        line = ("" if on else "#") + f"{schedule} {command}"
        if job is None:
            self.lines += ([MARK] if missed else []) + [line]
            return
        self.lines[job["line"]] = line
        if missed and job["mark"] is None:
            self.lines.insert(job["line"], MARK)
        elif not missed and job["mark"] is not None:
            del self.lines[job["mark"]]

    def remove(self, job):
        for i in sorted([job["line"]] + ([job["mark"]] if job["mark"] is not None else []), reverse=True):
            del self.lines[i]

    def toggle(self, job):
        self.lines[job["line"]] = ("#" if job["on"] else "") + job["text"]


def read():
    try:
        with open(CRONTAB, encoding="utf-8", errors="replace") as f:
            return Crontab(f.read())
    except OSError:
        return Crontab("")


def write(tab):
    os.makedirs(DIR, exist_ok=True)
    new = CRONTAB + ".new"
    with open(new, "w", encoding="utf-8") as f:
        f.write(tab.text())
    os.replace(new, CRONTAB)
    tell("reload")


def tell(line):
    """One line to the cron service; its answer, or None if it is not running."""
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(3)
            s.connect("\0ossys-cron")
            s.sendall((line + "\n").encode())
            reply = b""
            while not reply.endswith(b"\n") and (piece := s.recv(256)):
                reply += piece
        return reply.decode(errors="replace").strip()
    except OSError:
        return None


def runs():
    """What is known of each key's last run: key -> (start, status)."""
    out = {}
    for path, layout in ((STATE, "state"), (RUNS, "runs")):
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                for line in f:
                    if line.startswith("#"):
                        continue
                    if layout == "runs":
                        words = line.rstrip("\n").split("\t")
                        if len(words) >= 3 and words[1].isdigit():
                            out[words[0]] = (int(words[1]), words[2])
                    else:
                        words = line.split()
                        if len(words) >= 2 and words[1].isdigit() and int(words[1]) and words[0] not in out:
                            out[words[0]] = (int(words[1]), "")
        except OSError:
            pass
    return out


# --- Times in words ---------------------------------------------------------------------------------------------

def hhmm(h, m):
    return f"{h:02d}:{m:02d}"


def days_in_words(days):
    days = sorted(days)
    if days == [1, 2, 3, 4, 5]:
        return "Weekdays"
    if days == [0, 6]:
        return "Weekends"
    names = [DAY_NAMES[d] + "s" for d in days]
    return names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]


def simple(schedule):
    """A schedule as one of the task window's kinds: (kind, values), or ("custom", {"fields": schedule})."""
    word = schedule.lower()
    if word == "@reboot":
        return "start", {}
    f = SPECIAL.get(word, schedule).split()
    num = lambda s: s.isdigit()
    if len(f) == 5:
        m, h, d, mo, w = f
        if (d, mo, w) == ("*", "*", "*") and h == "*":
            if m == "*":
                return "minutes", {"every": "1"}
            if re.fullmatch(r"\*/\d+", m) and 0 < int(m[2:]) < 60:
                return "minutes", {"every": m[2:]}
            if num(m) and int(m) < 60:
                return "hour", {"minute": str(int(m))}
        if num(m) and num(h) and int(m) < 60 and int(h) < 24:
            time_ = hhmm(int(h), int(m))
            if (d, mo, w) == ("*", "*", "*"):
                return "day", {"time": time_}
            if d == "*" and mo == "*":
                try:
                    days = fields(schedule if not word.startswith("@") else SPECIAL[word])[4]
                    return "week", {"time": time_, "days": days}
                except ValueError:
                    pass
            if num(d) and 1 <= int(d) <= 31 and (mo, w) == ("*", "*"):
                return "month", {"time": time_, "day": str(int(d))}
    return "custom", {"fields": schedule}


def in_words(schedule):
    kind, v = simple(schedule)
    if kind == "start":
        return "At the start"
    if kind == "minutes":
        return "Every minute" if v["every"] == "1" else f"Every {v['every']} minutes"
    if kind == "hour":
        return f"Every hour at minute {v['minute']}" if v["minute"] != "0" else "Every hour"
    if kind == "day":
        return f"Every day at {v['time']}"
    if kind == "week":
        return f"{days_in_words(v['days'])} at {v['time']}"
    if kind == "month":
        return f"On day {v['day']} of every month at {v['time']}"
    return f"At {schedule}"


def when(t):
    lt = time.localtime(t)
    return time.strftime("%d %b %H:%M", lt).lstrip("0")


# --- The task window --------------------------------------------------------------------------------------------

class Editor:
    """A task's window, to add one (job None) or change one. `done(schedule, command, on, missed)` is given it."""

    def __init__(self, job, done):
        self.job, self.done = job, done
        self.problem = ""
        if job:
            self.kind, values = simple(job["schedule"])
            self.initial = (self.kind, dict(values))
        else:
            self.kind, values = "day", {"time": "09:00"}
            self.initial = None
        self.values = {"every": "15", "minute": "0", "time": "09:00", "day": "1", "days": {1}, "fields": "* * * * *",
                       "command": job["command"] if job else "", "on": job["on"] if job else True,
                       "missed": job["missed"] if job else False}
        self.values.update(values)
        self.win = wimp.create_form("Change task" if job else "New task", self.controls())

    def id(self):
        return self.win.id()

    def controls(self):
        v = self.values
        out = [{"kind": "choice", "name": "kind", "label": "Runs", "value": dict((k, s) for s, k in KINDS)[self.kind], "options": [s for s, _ in KINDS]}]
        if self.kind == "minutes":
            out.append({"kind": "field", "name": "every", "label": "Every how many minutes", "value": v["every"]})
        elif self.kind == "hour":
            out.append({"kind": "field", "name": "minute", "label": "At minute (0 to 59)", "value": v["minute"]})
        elif self.kind == "week":
            out += [{"kind": "tick", "name": f"day-{d}", "label": DAY_NAMES[d], "value": "on" if d in v["days"] else "off"} for d in (1, 2, 3, 4, 5, 6, 0)]
        elif self.kind == "month":
            out.append({"kind": "field", "name": "day", "label": "On day (1 to 31)", "value": v["day"]})
        elif self.kind == "custom":
            out.append({"kind": "field", "name": "fields", "label": "Minute hour day month weekday", "value": v["fields"]})
            out.append({"kind": "label", "name": "fields-about", "label": "As cron has them: 30 8 * * 1-5 is 08:30 on weekdays; */10 is every tenth; @daily, @weekly, @reboot..."})
        if self.kind in ("day", "week", "month"):
            out.append({"kind": "field", "name": "time", "label": "At (HH:MM)", "value": v["time"]})
        if self.kind == "start":
            out.append({"kind": "label", "name": "start-about", "label": "When the cron service first reads the tasks in a session."})
        out.append({"kind": "field", "name": "command", "label": "Command", "value": v["command"]})
        if self.kind in ("day", "week", "month", "custom"):
            out.append({"kind": "tick", "name": "missed", "label": "Run if missed (at the next start, if OSSys was not running at its time)", "value": "on" if v["missed"] else "off"})
        out.append({"kind": "tick", "name": "on", "label": "On", "value": "on" if v["on"] else "off"})
        if self.problem:
            out.append({"kind": "label", "name": "problem", "label": f"Not done: {self.problem}."})
        out.append({"kind": "button", "name": "cancel", "label": "Cancel"})
        out.append({"kind": "button", "name": "ok", "label": "OK"})
        return wrapped(out)

    def take(self):
        """What the window holds now, into self.values."""
        got = dict(self.win.get_values())
        for name in ("every", "minute", "day", "time", "fields", "command"):
            if name in got:
                self.values[name] = got[name].strip()
        for name in ("missed", "on"):
            if name in got:
                self.values[name] = got[name] == "on"
        if self.kind == "week":
            self.values["days"] = {d for d in range(7) if got.get(f"day-{d}") == "on"}

    def schedule(self):
        """The schedule as written, or ValueError saying why it cannot be."""
        v = self.values
        if self.initial and self.initial[0] == self.kind and all(v.get(k) == x for k, x in self.initial[1].items()):
            return self.job["schedule"]
        def number(name, lo, hi, what):
            if not v[name].isdigit() or not lo <= int(v[name]) <= hi:
                raise ValueError(f"{what} from {lo} to {hi}, please")
            return int(v[name])
        def at():
            m = re.fullmatch(r"(\d{1,2}):(\d{2})", v["time"])
            if not m or int(m[1]) > 23 or int(m[2]) > 59:
                raise ValueError("a time such as 09:30, please")
            return int(m[1]), int(m[2])
        if self.kind == "minutes":
            n = number("every", 1, 59, "minutes")
            return "* * * * *" if n == 1 else f"*/{n} * * * *"
        if self.kind == "hour":
            return f"{number('minute', 0, 59, 'a minute')} * * * *"
        if self.kind == "day":
            h, m = at()
            return f"{m} {h} * * *"
        if self.kind == "week":
            if not v["days"]:
                raise ValueError("at least one day, please")
            h, m = at()
            return f"{m} {h} * * {','.join(str(d) for d in sorted(v['days']))}"
        if self.kind == "month":
            d = number("day", 1, 31, "a day")
            h, m = at()
            return f"{m} {h} {d} * *"
        if self.kind == "start":
            return "@reboot"
        why = check_schedule(v["fields"])
        if why:
            raise ValueError(why)
        return " ".join(v["fields"].split())

    def ok(self):
        self.take()
        try:
            schedule = self.schedule()
        except ValueError as e:
            return str(e)
        command = self.values["command"]
        if not command:
            return "a command, please"
        if "\n" in command:
            return "a command of one line, please"
        missed = self.values["missed"] and self.kind != "minutes" and self.kind != "hour" and self.kind != "start"
        if missed and not daily(parse(schedule + " x")[1]):
            return "Run if missed is only for a task that runs at most once a day"
        self.done(schedule, command, self.values["on"], missed)
        return ""

    def handle(self, event):
        """Takes what is for this window: True if it did, "closed" when it is to close."""
        kind, target = event["kind"], event["target"]
        if target != self.id():
            return False
        if kind == "form-changed" and event["text"] == "kind":
            self.take()
            shown = dict(self.win.get_values()).get("kind", "")
            self.kind = next((k for s, k in KINDS if s == shown), self.kind)
            self.problem = ""
            wimp.set_controls(self.win, self.controls())
        elif kind == "form-button" and event["text"] == "ok":
            self.problem = self.ok()
            if not self.problem:
                return "closed"
            self.take()
            wimp.set_controls(self.win, self.controls())
        elif kind == "form-button" and event["text"] == "cancel":
            return "closed"
        return True

    def close(self):
        try:
            self.win.close()
        except Exception:
            pass


# --- The pane ---------------------------------------------------------------------------------------------------

class Form:
    """The pane: `controls()`, `attach(pane)`, `handle(event)` (True if it took it), `refresh()`, `close()`."""

    def __init__(self):
        self.pane = None
        self.shown = []
        self.editor = None
        self.selected = None      # the key of the task chosen in the list
        self.tab = read()
        self.claim = wimp.claim_files([CHANGED])
        self.watch = wimp.watch_options([HOME_OPTION])

    def entry(self, i, job):
        return f"{i + 1}. {in_words(job['schedule'])}: {job['command'][:40]}"

    def described(self, job, known):
        start, status = known.get(job["key"], (0, ""))
        last = f"Last run {when(start)}" + (f": {status}" if status else "") if start else "Not run yet"
        off = "" if job["on"] else "Off. "
        missed = " Run if missed." if job["missed"] else ""
        return f"{off}{in_words(job['schedule'])}: {job['command']}  ({last}.{missed})"

    def made(self):
        tab, known = self.tab, runs()
        memory = wimp.get_option(HOME_OPTION).split()[:1] in ([], ["memory"])
        where = ("/home is in memory now: the tasks are lost when the page is reloaded."
                 if memory else "/home is kept, and the tasks with it.")
        out = [
            {"kind": "heading", "name": "tasks-heading", "label": "Tasks"},
            {"kind": "label", "name": "about", "label": f"Kept in ~/.config/cron/crontab, the file crontab -e edits. {where}"},
            {"kind": "label", "name": "missed-about", "label": "A task whose time comes while OSSys is not running is not run later, "
             "unless it runs at most once a day and is marked Run if missed: it then runs at the next start."},
        ]
        if not tab.jobs:
            out.append({"kind": "label", "name": "none", "label": "None yet. Add... makes one; so does crontab -e in a terminal."})
        for i, job in enumerate(tab.jobs):
            out.append({"kind": "label", "name": f"task-{i}", "label": self.described(job, known)})
        for number, why, line in tab.unread[:5]:
            out.append({"kind": "label", "name": f"unread-{number}", "label": f"Line {number} is not a task cron can read ({why}): {line[:60]}"})
        if tab.jobs:
            keys = [j["key"] for j in tab.jobs]
            if self.selected not in keys:
                self.selected = keys[0]
            chosen = tab.jobs[keys.index(self.selected)]
            out.append({"kind": "choice", "name": "task", "label": "Task", "value": self.entry(keys.index(self.selected), chosen),
                        "options": [self.entry(i, j) for i, j in enumerate(tab.jobs)]})
            out.append({"kind": "button", "name": "remove", "label": "Remove"})
            out.append({"kind": "button", "name": "toggle", "label": "Turn off" if chosen["on"] else "Turn on"})
            out.append({"kind": "button", "name": "run", "label": "Run now"})
            out.append({"kind": "button", "name": "edit", "label": "Edit..."})
        out.append({"kind": "button", "name": "add", "label": "Add..."})
        return wrapped(out)

    def controls(self):
        self.shown = self.made()
        return self.shown

    def attach(self, pane):
        self.pane = pane

    def refresh(self, again=True):
        if self.pane is None:
            return
        if again:
            self.tab = read()
        made = self.made()
        if [(c["kind"], c.get("name"), c.get("options")) for c in made] == [(c["kind"], c.get("name"), c.get("options")) for c in self.shown]:
            changed = [c for c, was in zip(made, self.shown) if c != was]
            if changed:
                self.pane.update_controls([wimp._control(c) for c in changed])
        else:
            wimp.set_controls(self.pane, made)
        self.shown = made

    def chosen(self):
        return next((j for j in self.tab.jobs if j["key"] == self.selected), None)

    def change(self, how):
        """Reads the file afresh, changes the chosen task in it (`how(tab, job)`), and writes it."""
        key = self.selected
        tab = read()
        job = next((j for j in tab.jobs if j["key"] == key), None)
        if job is None and key is not None:
            return
        how(tab, job)
        try:
            write(tab)
        except OSError as e:
            wimp.create_box("Message from Configure", f"The tasks could not be written: {e}")
        self.tab = read()

    def act(self, what):
        job = self.chosen()
        if what == "add" or (what == "edit" and job):
            if self.editor is not None:
                self.editor.close()
            key = job["key"] if what == "edit" else None

            def done(schedule, command, on, missed):
                tab = read()
                old = next((j for j in tab.jobs if j["key"] == key), None) if key else None
                tab.put(old, schedule, command, on, missed)
                try:
                    write(tab)
                except OSError as e:
                    wimp.create_box("Message from Configure", f"The tasks could not be written: {e}")
                self.selected = key_of(f"{schedule} {command}")
            self.editor = Editor(job if what == "edit" else None, done)
        elif what == "remove" and job:
            self.change(lambda tab, j: tab.remove(j))
        elif what == "toggle" and job:
            self.change(lambda tab, j: tab.toggle(j))
        elif what == "run" and job:
            said = tell(f"run {job['key']}")
            if said is None:
                wimp.create_box("Message from Configure", "The cron service is not running: the task cannot be run now.")
            elif not said.startswith("ok"):
                wimp.create_box("Message from Configure", f"The task was not run: {said.removeprefix('error ')}.")

    def handle(self, event):
        kind, target = event["kind"], event["target"]
        if self.editor is not None:
            if kind == "window-closed" and target == self.editor.id():
                self.editor = None
                return True
            said = self.editor.handle(event)
            if said == "closed":
                self.editor.close()
                self.editor = None
                self.refresh()
            if said:
                return True
        if kind == "file-offered" and event["text"].startswith(CHANGED + ":"):
            self.refresh()
            return True
        if kind == "option-changed" and event["text"] == HOME_OPTION:
            self.refresh()
            return True
        if self.pane is None or target != self.pane.id():
            return False
        if kind == "form-changed" and event["text"] == "task":
            shown = dict(self.pane.get_values()).get("task", "")
            for i, j in enumerate(self.tab.jobs):
                if self.entry(i, j) == shown:
                    self.selected = j["key"]
            self.refresh(again=False)
            return True
        if kind == "form-button":
            self.act(event["text"])
            self.refresh()
            return True
        return False

    def close(self):
        if self.editor is not None:
            self.editor.close()
            self.editor = None
        for held in (self.claim, self.watch):
            try:
                held.close()
            except Exception:
                pass
        self.pane = None
