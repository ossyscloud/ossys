"""What the user can do with an answer (ADR 0189): open what it names, save it, and put it back where a text came from.

An answer's words are a model's, and so may be a stranger's. So nothing here is done by itself, and a thing to press is never a label of the
answer's: Angus finds what is named, looks at it, and says itself what a press does, by the action that will be done. The press goes through the
same checks as an action a model asks for (`Pressed`), asked about where that is, and can do nothing but open.
"""

import json
import os
import re
import stat
import time

import actions
import anguslib as a
import plan
import within

THINGS_MOST = 6
NAMED = re.compile(r"(?<![\w/])!([A-Z][A-Za-z0-9]{1,30})\b|\*\*([A-Z][A-Za-z0-9 ]{1,30})\*\*")
SECTION = re.compile(r"\bConfigure\W{1,8}(?:▸|▶|>|→|›)\W{0,8}(\w[\w ]{1,40})")
# What a block of code is saved as, by the word above it. Any other is "text.txt". (A name to begin with: the user writes the one they want.)
KINDS = {"python": "py", "py": "py", "bash": "sh", "sh": "sh", "shell": "sh", "javascript": "js", "js": "js", "typescript": "ts", "ts": "ts", "html": "html", "css": "css",
         "json": "json", "c": "c", "csv": "csv", "markdown": "md", "md": "md", "xml": "xml", "yaml": "yaml", "sql": "sql", "basic": "bas", "lua": "lua"}


class Pressed(actions.Actions):
    """What the user does by pressing a thing in an answer: opening, and no more, whatever is asked for."""

    MAY = ("open_document", "show_folder", "open_application", "open_section")

    def open_section(self, args):
        """Configure at one of its sections (`file`, one of the image's own). By the rule for opening Configure."""
        self.only(args, "title", "file")
        step = self.open_application({"name": "Configure"})
        step.line, step.perform = f"Opened Configure at {args['title']}", lambda said: self.section(args["file"])
        return step

    section = staticmethod(lambda file: None)


class Thing:
    """Something an answer names that is there: what a press does (`does`), as an action and its arguments. Nothing of a file is read for this, only that it is
    there: a file in cloud storage would be fetched because an answer named it. Its contents are looked at when it is pressed."""

    def __init__(self, pressed, name, args, types):
        self.name, self.args = name, args
        if name == "open_document":
            self.document(pressed, args["path"], types)
            return
        step = getattr(pressed, name)(args)
        self.was, self.asks = (step.kind, step.details), pressed.when(step.row) != "never"
        self.does = (f"Open Configure at {args['title']}" if name == "open_section" else f"Show the folder {args['path']}" if name == "show_folder" else f"Open the application {step.details['name']}")

    def document(self, pressed, path, types):
        actions.plain(path)
        if not stat.S_ISREG(os.lstat(path).st_mode):
            raise actions.Refused("It is not an ordinary file.")
        ext = os.path.splitext(path)[1][1:].lower()
        action = types.get("txt" if ext in ("log", "csv") else ext)
        self.was = actions.clean(action or types.get("txt") or "")
        if not self.was:
            raise actions.Refused("Nothing here opens that type of file.")
        app = re.fullmatch(r"/apps/(?:\w+/)?!(\w+)/!Run", self.was)
        # (An application by its name; any other program as the Filer's table has it, whole.)
        self.does = f"Open {path} with {app[1] if app else self.was}{'' if action else ', if it is text'}"
        self.asks = pressed.when("ask-open-documents" if ext in actions.DOCUMENTS else "ask-open-files") != "never"

    def press(self, pressed):
        """Does it, if it still is what was said: "" or why not."""
        try:
            step = getattr(pressed, self.name)(self.args)
        except actions.Refused as e:
            return str(e)
        if (step.details["program"] if self.name == "open_document" else (step.kind, step.details)) != self.was:
            return "What this opens has changed since the answer was shown."
        said, refused = pressed.do(self.name, json.dumps(self.args))
        return said if refused else ""


def things(pressed, text, did, sections):
    """The Things of an answer, THINGS_MOST at most: the files and folders its actions had to do with, then those it names by their whole paths, OSSys's applications
    named as !Edit or **Edit**, and Configure's sections. What is not there, or may never be opened, is not among them. `sections`: [(title, file, labels)]."""
    paths = [d["path"] for d in did if isinstance(d.get("path"), str)]
    paths += actions.typed_paths(text)
    apps, found = pressed.applications(), []
    byname = {name.casefold(): name for name in apps}
    wanted = [("application" if os.path.basename(p).startswith("!") else "path", p) for p in dict.fromkeys(paths[:40])]
    wanted += [("named", m[1] or m[2]) for m in NAMED.finditer(text)] + [("section", m[1]) for m in SECTION.finditer(text)]
    seen, types = set(), pressed.desk.types() if wanted else {}
    for kind, what in wanted[:80]:
        if len(found) >= THINGS_MOST:
            break
        try:
            if kind == "path":
                name, args = "show_folder" if os.path.isdir(what) else "open_document", {"path": what}
            elif kind == "section":
                it = next(((title, file) for title, file, _ in sections if what.casefold() == title.casefold() or what.casefold().startswith(title.casefold() + " ")), None)
                if it is None:
                    continue
                name, args = "open_section", {"title": it[0], "file": it[1]}
            else:
                # (An application in the user's own files is not among them: a press would run it.)
                app = byname.get(what.casefold()) if kind == "named" else next((n for n, d in apps.items() if d == what), None)
                if app is None:
                    continue
                name, args = "open_application", {"name": app}
            thing = Thing(pressed, name, args, types)
        except (actions.Refused, OSError, ValueError):
            continue
        if thing.does not in seen:
            seen.add(thing.does)
            found.append(thing)
    return found


def save_name(language=None):
    """The name a save box begins with, for an answer (None) or a block of code."""
    if language is None:
        return "answer.md"
    kind = KINDS.get(language.casefold())
    return f"{'text' if kind is None else 'code'}.{kind or 'txt'}"


def save(path, text, over=False):
    """Writes what the user saves at the place they chose. False if there is something of that name, unless it is to go. Raises OSError."""
    try:
        with open(path, "w" if over else "x", encoding="utf-8", errors="replace") as f:
            f.write(plain(text))
    except FileExistsError:
        return False
    return True


def plain(text):
    """An answer, or a block of it, as text to save or to put in a document: what is seen of it, and a line end at the end."""
    text = a.show(text)
    return text if text.endswith("\n") else text + "\n"


def export_name(title):
    """The name a save box begins with, for a whole conversation."""
    name = re.sub(r"[^\w \-]+", "", a.one_line(title, 60)).strip()
    return f"{name or 'conversation'}.md"


def export(talk):
    """A conversation as Markdown: who wrote what and when, and below it what was shown and done, a line each as the window has them. Of the files read and
    what the tools said, only those lines: their contents are not in it."""
    when = lambda at: time.strftime("%d %b %Y, %H:%M", time.localtime(at))
    out = [f"# {a.one_line(talk.title, 200) or 'Conversation'}", f"*A conversation with Angus, the assistant of OSSys. Exported {when(time.time())}.*"]
    for m in talk.messages:
        user = m["role"] == "user"
        out.append(f"## {'You' if user else 'Angus'}, {when(m['at'])}" + (f" ({a.one_line(m['model'], 80)}{', asked again' if m.get('again') else ''})" if not user and m.get("model") else ""))
        steps = m.get("plan") or ()
        lines = [f"Shown: {actions.file_words(f)}" for f in m.get("files") or ()] + [n for n in m.get("notes") or () if isinstance(n, str)]
        lines += [f"{plan.MARKS[s['state']]} {i}. {s['text']}" + (f" ({s['why']})" if s["why"] else "") for i, s in enumerate(steps, 1)] + [d["line"] for d in m.get("did") or ()]
        if m.get("nothing"):
            lines.append(within.NO_FILE if m["nothing"] == "files" else within.NOTHING)
        if lines and not user:
            out.append("\n".join(f"- {a.one_line(x, 1000)}" for x in lines))
        # (What a program that was tried printed, which the window shows too.)
        out += ["\n".join("    " + line for line in a.show(d["printed"]).split("\n")) for d in m.get("did") or () if isinstance(d.get("printed"), str) and d["printed"]]
        if m["text"].strip():
            out.append(m["text"].strip("\n"))
        if not user and (cost := a.cost_words(m.get("cost"))):
            out.append(f"*{cost}*")
        if lines and user:
            out.append("\n".join(f"- {a.one_line(x, 1000)}" for x in lines))
    return "\n\n".join(out)
