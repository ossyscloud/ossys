#!/bin/python
r"""!Git: git on the desktop, in the manner of git gui and gitk. It runs the real /bin/git.

    gitgui [directory]      (or !Git in Apps, then Repositories)

Git sits on the icon bar while it runs. A click on its icon opens Repositories: recent
repositories, a path, and Init here and Clone. A directory dropped on the icon, or on any Git
window, opens that repository. Each repository has one window:

  - a toolbar: Rescan, Stage all, Commit, Fetch, Pull (fast-forward only), Push, History, and
    the current branch, which switches branch when you choose another;
  - the files that changed: Unstaged, Staged, Untracked (and Conflicts during a merge). Click a
    file to see its diff below, in one column or side by side ([side by side], remembered);
    [stage], [unstage], [stage hunk] and [unstage hunk] do what they say. The menu button on a
    file has more (Edit, Discard changes, Ignore). [resolve] on a file in conflict opens it with
    ours beside theirs, to choose a side for each conflict;
  - a status line: the branch, how far ahead or behind its upstream it is, and what the last
    command said.

History is a window with the commit graph (`git log --graph`); a click on a commit shows its
message, files and diff. The menu button on a commit checks it out, branches or tags it,
cherry-picks, reverts or resets to it, or saves it as a patch. Everything from a repository
(names, messages, diffs) is shown as plain text; a link can only do what Git made it for.
"""

import html
import json
import os
import re
import subprocess
import sys
import tempfile

APP = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP)

import gitlib as g  # noqa: E402
import ossys  # noqa: E402
from ossys import net, wimp  # noqa: E402


def typed(action):
    """Marks a menu action as one that takes what was typed (or where a save box's icon was dropped)."""
    action.typed = True
    return action


esc = g.esc
# Links in a document are whole numbers made whole against this: what comes back is "/gitapp/12", and 12 is a place in a table.
BASE = "/gitapp/doc"
HELP = os.path.join(APP, "Help.html")
MAX_FILES = 300


def first_line(*texts):
    for t in texts:
        for line in g.text(t).splitlines():
            if line.strip():
                return line.strip()
    return ""


def failure_line(*texts):
    """The line of git's complaint that says what went wrong: a fatal or error, else the last line."""
    lines = [l.strip() for t in texts for l in g.text(t).splitlines() if l.strip()]
    return next((l for l in lines if re.match(r"^(fatal|remote: fatal|remote: error|!) ", l)), None) or next((l for l in lines if l.startswith("error:")), None) or (lines[-1] if lines else "")


def relay():
    try:
        return net.status()["transport"] == "relay"
    except (OSError, ossys.Error):
        return False


def relay_note(url):
    """Why a URL cannot be reached, if it needs the network helper and there is none; else ""."""
    if not g.needs_relay(url) or relay():
        return ""
    try:
        why = net.status()["message"]
    except (OSError, ossys.Error):
        why = ""
    return (f"{g.show(url)} is reached over ssh or https, which needs the ossys-netd helper running on your computer "
            f"(Configure > Network, or run netstatus). {why}").strip()


class Menu:
    def __init__(self):
        self.entries, self.actions = [], []

    def add(self, text, action=None, parent=-1, **more):
        self.entries.append({"text": text, "parent": parent, **more})
        self.actions.append(action)
        return len(self.entries) - 1


# ---- Windows ----

class Window:
    """Something on the desktop this app owns, which events are sent to."""

    def __init__(self, app, window):
        self.app, self.window, self.id = app, window, window.id()
        app.windows[self.id] = self

    def button(self, name): pass
    def changed(self, name): pass
    def key(self, key): pass
    def menu(self, link): pass
    def link(self, n): pass

    def closed(self):
        """The window has gone (or is to go): let go of what hangs on it."""
        self.app.windows.pop(self.id, None)

    def close(self):
        self.closed()
        self.window.close()


class Dialog(Window):
    """A form: `handler(name, values, dialog)` is called when a button is pressed, and the form closes
    unless it returns True. The last button is the default."""

    def __init__(self, app, title, controls, handler):
        super().__init__(app, wimp.create_form(title, controls))
        self.handler = handler

    def button(self, name):
        if not self.handler(name, dict(self.window.get_values()), self):
            self.close()


class Document(Window):
    """A document window whose links are a table, with Find."""

    def __init__(self, app, title):
        super().__init__(app, wimp.create_document(title))
        self.window.set_style("sans-serif", 14, False)
        self.links, self.find, self.last_find = {}, None, ""

    def href(self, label, action, menu=None):
        """HTML for a link that runs `action`, whatever the label (which must already be escaped)."""
        n = len(self.links) + 1
        self.links[n] = (action, menu)
        return f'<a href="{n}">{label}</a>'

    def show(self, body, at=""):
        self.window.set_document(body, BASE, at)

    def entry(self, text):
        m = re.fullmatch(r"/gitapp/(\d+)", text)
        return self.links.get(int(m.group(1))) if m else None

    def link(self, text):
        found = self.entry(text)
        if found:
            found[0]()

    def menu(self, text):
        found = self.entry(text)
        if found and found[1]:
            found[1]()
        else:
            self.popup()

    def popup(self): pass

    def key(self, key):
        if key == "F4":
            self.open_find()

    def open_find(self):
        if self.find is None:
            self.find = Dialog(self.app, "Find", [
                {"kind": "field", "name": "text", "label": "Find", "value": self.last_find},
                {"kind": "tick", "name": "case", "label": "Match case", "value": "off"},
                {"kind": "button", "name": "previous", "label": "Previous"}, {"kind": "button", "name": "next", "label": "Next"}],
                self.find_button)

    def find_button(self, name, values, dialog):
        self.last_find = values["text"]
        if values["text"] and not self.window.find_text(values["text"], values["case"] == "on", name == "previous"):
            self.app.say(f"'{values['text']}' was not found.")
        return True

    def closed(self):
        if self.find:
            find, self.find = self.find, None
            find.close()
        super().closed()


class Repo(Document):
    """The window of one repository."""

    def __init__(self, app, path):
        super().__init__(app, f"{os.path.basename(path.rstrip('/')) or path} — Git")
        self.path = path
        self.window.set_help("This is a repository window. Click a file to see what changed; the menu button has more.")
        self.branch, self.entries, self.local, self.remote = {}, [], [], []
        self.sel = None          # (section, path) of the file whose diff is shown
        self.last = ""           # what the last command said
        self.busy = ""           # what is running, if anything
        self.history = self.commit_view = self.message = None
        self.merges = {}         # the windows settling files in conflict, by path
        self.merging = self.scroll_to_diff = False
        # Anything the repository's own configuration would run is switched off, and said.
        ignored = g.guard(path)
        if ignored:
            self.last = f"Ignoring commands the repository's configuration sets ({', '.join(g.show(k) for k in ignored[:4])}{', ...' if len(ignored) > 4 else ''})."
        self.refresh()

    def git(self, *args, data=None):
        return g.run(self.path, list(args), data)

    # -- Showing it --

    def toolbar(self):
        if self.busy:
            controls = [{"kind": "button", "name": "stop", "label": "Stop"}, {"kind": "label", "name": "doing", "label": self.busy}]
        else:
            head = self.branch.get("head", "")
            choices = list(self.local)
            shown = head if head and head != "(detached)" else f"(detached at {self.branch.get('oid', '')[:7]})"
            if shown not in choices:
                choices.insert(0, shown)
            controls = [{"kind": "button", "name": n, "label": label} for n, label in
                        (("rescan", "Rescan"), ("stage-all", "Stage all"), ("commit", "Commit"), ("fetch", "Fetch"), ("pull", "Pull"),
                         ("push", "Push"), ("history", "History"))]
            controls.append({"kind": "choice", "name": "branch", "label": "", "value": shown, "options": choices})
        wimp.set_toolbar(self.window, controls)

    def status_line(self):
        b = self.branch
        head = b.get("head", "")
        where = f"On branch {head}" if head and head != "(detached)" else f"Detached at {b.get('oid', '')[:7]}"
        if b.get("upstream"):
            where += f" (tracking {b['upstream']}: {b['ahead']} ahead, {b['behind']} behind)"
        elif head and head != "(detached)":
            where += " (no upstream)"
        if self.merging:
            where += ", merging"
        text = f"{where}. {self.last}".strip()
        self.window.set_status(text)

    def refresh(self, at=None):
        rc, o, e = self.git("status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all")
        if rc:
            self.entries, self.branch = [], {}
            self.show(f"<h2>{esc(self.path)}</h2><p>git status failed: {esc(g.text(e))}</p>")
            self.last = "git status failed."
            return self.status_line()
        self.branch, self.entries = g.parse_status(o)
        self.entries = [x for x in self.entries if x.kind != "ignored"]
        self.local, self.remote = g.branch_names(self.path)
        merge = g.git_dir_file(self.path, "MERGE_HEAD")
        self.merging = bool(merge and os.path.exists(merge))
        self.render(at)
        self.toolbar()
        self.status_line()

    def sections(self):
        e = self.entries
        return [("conflict", "Conflicts", [x for x in e if x.kind == "unmerged"]),
                ("unstaged", "Unstaged changes", [x for x in e if x.unstaged]),
                ("staged", "Staged changes", [x for x in e if x.staged]),
                ("untracked", "Untracked files", [x for x in e if x.kind == "untracked"])]

    def render(self, at=None):
        if at is None:
            y = self.window.scroll_position()
            at = str(y) if y else ""
        self.links = {}
        sections = self.sections()
        if self.sel and not any(self.sel[1] == x.path for s, _, xs in sections if s == self.sel[0] for x in xs):
            self.sel = None
        parts = [f"<h2>{esc(os.path.basename(self.path.rstrip('/')) or self.path)}</h2>"]
        if self.merging:
            parts.append("<p><b>A merge is in progress.</b> Resolve the conflicts below (Resolve; or Edit, then Mark resolved), then Commit; "
                         f"or {self.href('abort the merge', self.abort_merge)}.</p>")
        if not any(xs for _, _, xs in sections):
            parts.append("<p>Nothing has changed: the working tree is clean.</p>")
        for kind, title, xs in sections:
            if not xs:
                continue
            bulk = ""
            if kind == "unstaged":
                bulk = " " + self.href("[stage all]", self.stage_all)
            elif kind == "untracked":
                bulk = " " + self.href("[stage all]", self.stage_all)
            elif kind == "staged":
                bulk = " " + self.href("[unstage all]", self.unstage_all)
            parts.append(f"<h3>{title} ({len(xs)})</h3><p>{bulk.strip()}</p>" if bulk else f"<h3>{title} ({len(xs)})</h3>")
            parts.append("".join(self.row(kind, x) for x in xs[:MAX_FILES]))
            if len(xs) > MAX_FILES:
                parts.append(f"<p>... and {len(xs) - MAX_FILES} more.</p>")
        if self.sel:
            parts.append(self.diff_section(*self.sel))
            if self.scroll_to_diff:
                at = "#diff"
        self.scroll_to_diff = False
        self.show("".join(parts), at)

    def row(self, kind, x):
        name = esc(x.path)
        if x.kind == "rename":
            name = f"{esc(x.orig)} &rarr; {name}"
        label = f"<strong>{name}</strong>" if self.sel == (kind, x.path) else name
        letter = {"conflict": "U", "untracked": "?"}.get(kind) or (x.x if kind == "staged" else x.y)
        actions = []
        if kind == "unstaged":
            actions.append(self.href("[stage]", lambda x=x: self.stage([x])))
        elif kind == "staged":
            actions.append(self.href("[unstage]", lambda x=x: self.unstage([x])))
        elif kind == "untracked":
            actions += [self.href("[stage]", lambda x=x: self.stage([x])), self.href("[ignore]", lambda x=x: self.ignore(x))]
        else:
            actions += [self.href("[resolve]", lambda x=x: self.resolve(x)), self.href("[edit]", lambda x=x: self.edit(x)),
                        self.href("[mark resolved]", lambda x=x: self.stage([x]))]
        view = self.href(label, lambda kind=kind, x=x: self.select(kind, x), lambda kind=kind, x=x: self.file_menu(kind, x))
        return f"<div><code>{esc(letter)}</code> {view} {' '.join(actions)}</div>"

    def diff_args(self, kind, x):
        more = self.app.context_args()
        if kind == "staged":
            return ["diff", "--cached", "--no-ext-diff", "--no-textconv", "-M", *more, "--", *([x.orig] if x.orig else []), x.path]
        if kind == "untracked":
            return ["diff", "--no-index", "--no-ext-diff", "--no-textconv", *more, "--", "/dev/null", x.path]
        return ["diff", "--no-ext-diff", "--no-textconv", *more, "--", x.path]

    def diff_section(self, kind, path):
        x = next((x for s, _, xs in self.sections() if s == kind for x in xs if x.path == path), None)
        title = f'<h3 id="diff">Diff of {esc(path)} ({"staged" if kind == "staged" else "unstaged" if kind == "unstaged" else kind})</h3>'
        if x is None:
            return title
        title += self.app.view_links(self)
        rc, o, e = self.git(*self.diff_args(kind, x))
        if rc not in (0, 1) or (rc == 1 and kind != "untracked"):
            return title + f"<p>git diff failed: {esc(g.text(e))}</p>"
        if not o.strip():
            return title + "<p>No differences to show (an empty file, or only a mode change).</p>"
        d = g.Diff(o)
        hunk = None
        if kind in ("staged", "unstaged") and d.stageable():
            def hunk(i, d=d, kind=kind):
                return self.href("[unstage hunk]" if kind == "staged" else "[stage hunk]", lambda: self.apply_hunk(d.patch(i), kind == "staged"))
        return title + (g.render_sides(o, hunk) if self.app.side else g.render_diff(o, hunk))

    # -- Choosing --

    def select(self, kind, x):
        self.sel = (kind, x.path)
        self.scroll_to_diff = True
        self.render()

    # -- Changing things: each runs git, says what happened, and looks again --

    def report(self, what, rc, o, e):
        said = first_line(o, e) if rc == 0 else failure_line(e, o)
        if rc:
            self.app.say(f"{what} failed.\n\n{g.text(e or o).strip()[:1500]}")
            self.last = f"{what} failed: {said}"
        else:
            self.last = f"{what}: {said or 'done'}"

    def act(self, what, *args, data=None, scroll=True):
        rc, o, e = self.git(*args, data=data)
        self.report(what, rc, o, e)
        self.refresh(None if scroll else "")
        return rc == 0

    def has_head(self):
        return self.git("rev-parse", "--verify", "-q", "HEAD")[0] == 0

    def stage(self, xs):
        paths = [p for x in xs for p in (x.path,)]
        self.act(f"Staged {len(paths)} file{'s' if len(paths) != 1 else ''}", "add", "--", *paths)

    def stage_all(self):
        self.act("Staged everything", "add", "-A")

    def unstage(self, xs):
        paths = [p for x in xs for p in ([x.orig] if x.orig else []) + [x.path]]
        if self.has_head():
            self.act(f"Unstaged {len(xs)} file{'s' if len(xs) != 1 else ''}", "restore", "--staged", "--", *paths)
        else:
            self.act("Unstaged", "rm", "--cached", "-q", "--", *paths)

    def unstage_all(self):
        self.act("Unstaged everything", "reset", "-q")

    def apply_hunk(self, patch, staged):
        self.act("Unstaged a hunk" if staged else "Staged a hunk", "apply", "--cached", "--recount", *(["--reverse"] if staged else []), "-", data=patch)

    def discard(self, x):
        self.app.confirm(f"Discard changes to {g.show(x.path)}?", f"All changes you have made to {g.show(x.path)} since it was staged or committed will be lost. This cannot be undone.",
                         "Discard", lambda: self.act(f"Discarded changes to {g.show(x.path)}", "restore", "--", x.path))

    def ignore(self, x):
        pattern = "/" + re.sub(r"([\\*?\[\]])", r"\\\1", x.path)
        pattern = re.sub(r"^/([!#])", r"/\\\1", pattern)
        try:
            ignore = os.path.join(self.path, ".gitignore")
            # Not through a link: a repository's .gitignore that is one may point out of the work tree.
            fd = os.open(ignore, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW, 0o644)
            with open(fd, "a", encoding="utf-8", errors="surrogateescape") as f:
                if os.fstat(fd).st_size and not open(ignore, "rb").read().endswith(b"\n"):
                    f.write("\n")
                f.write(pattern + "\n")
            self.last = f"Added {g.show(pattern)} to .gitignore."
        except OSError as e:
            self.app.say(f"Could not write .gitignore: {e.strerror or e}.")
        self.refresh()

    def edit(self, x):
        self.app.edit_file(os.path.join(self.path, x.path))

    def resolve(self, x):
        """Opens a file in conflict with ours beside theirs (or says why it is one for the editor)."""
        data, parts, why = Merge.read(self, x.path)
        merge = self.merges.get(x.path)
        if why:
            if merge:
                merge.close()
            return self.app.say(Merge.refusal(x.path, why))
        if not merge:
            merge = self.merges[x.path] = Merge(self.app, self, x.path)
        merge.load(data, parts)

    def file_menu(self, kind, x):
        m = Menu()
        name = g.show(x.path)
        file = m.add(f"File '{name[-30:]}'" if len(name) <= 30 else f"File '...{name[-27:]}'")
        m.add("View diff", lambda: self.select(kind, x), file)
        if kind in ("unstaged", "untracked"):
            m.add("Stage", lambda: self.stage([x]), file)
        if kind == "staged":
            m.add("Unstage", lambda: self.unstage([x]), file)
        if kind == "conflict":
            m.add("Resolve conflicts...", lambda: self.resolve(x), file)
            m.add("Mark resolved", lambda: self.stage([x]), file)
        m.add("Edit in !Edit", lambda: self.edit(x), file)
        if kind == "unstaged":
            m.add("Discard changes...", lambda: self.discard(x), file, separator=True)
        if kind == "untracked":
            m.add("Ignore", lambda: self.ignore(x), file)
        m.add("Copy path", lambda: wimp.set_clipboard(x.path), file)
        self.app.popup("Git", m)

    # -- The menu --

    def popup(self):
        app, m = self.app, Menu()
        remotes = g.remotes(self.path)
        repo = m.add("Repository")
        m.add("Info", None, repo, info=[f"{os.path.basename(self.path) or self.path}\t!git", f"Path: {g.show(self.path)}", f"Branch: {g.show(self.branch.get('head', ''))}",
                                        f"Upstream: {g.show(self.branch.get('upstream', '')) or '-'}", f"Remotes: {', '.join(g.show(r) for r in remotes) or '-'}"])
        m.add("Rescan", self.refresh, repo, keys="F5")
        m.add("Repositories...", app.chooser, repo, separator=True)
        m.add("Clone...", app.clone_form, repo)
        m.add("Identity...", lambda: app.identity_form(self, None), repo)
        m.add("SSH key...", app.ssh_key, repo)
        self.app.save_entry(m, "Save diff of changes", "changes.diff", lambda path: self.write_to(path, ["diff", "--no-ext-diff", "--no-textconv", "HEAD" if self.has_head() else "--cached"]), repo, separator=True)
        changes = m.add("Changes")
        m.add("Stage all", self.stage_all, changes)
        m.add("Unstage all", self.unstage_all, changes)
        m.add("Commit...", self.start_commit, changes, keys="Ctrl+Return")
        m.add("Amend last commit...", lambda: self.start_commit(amend=True), changes)
        stashes = (g.out(self.path, ["stash", "list"]) or "").strip().splitlines()
        stash = m.add("Stash", None, changes, separator=True)
        m.add("Stash changes", self.stash, stash, disabled=not any(x.kind != "ignored" for x in self.entries if x.kind != "untracked"))
        m.add(f"Pop latest ({len(stashes)})", self.stash_pop, stash, disabled=not stashes)
        branch = m.add("Branch")
        m.add("New branch...", lambda: self.new_branch(None), branch)
        m.add("Rename branch...", self.rename_branch, branch, disabled=self.branch.get("head") in ("", "(detached)", None))
        others = [b for b in self.local if b != self.branch.get("head")]
        for title, action in (("Switch to", self.switch), ("Merge", self.merge), ("Delete", self.delete_branch)):
            sub = m.add(title, None, branch, disabled=not others, separator=title == "Switch to")
            for b in others[:25]:
                m.add(g.show(b), lambda b=b, a=action: a(b), sub)
        m.add("Abort merge", self.abort_merge, branch, disabled=not self.merging, separator=True)
        remote = m.add("Remote")
        m.add("Fetch", self.fetch, remote, keys="F6")
        m.add("Fetch all remotes", lambda: self.fetch(all_=True), remote)
        m.add("Pull (fast-forward only)", self.pull, remote)
        m.add("Pull and merge", lambda: self.pull(merge=True), remote)
        m.add("Push", self.push, remote, separator=True)
        m.add("Force push...", self.force_push, remote)
        m.add("Add remote...", self.add_remote, remote, separator=True)
        gone = m.add("Remove remote", None, remote, disabled=not remotes)
        for name in list(remotes)[:25]:
            m.add(g.show(name), lambda name=name: self.remove_remote(name), gone)
        m.add("History", self.open_history, keys="F7")
        m.add("Side by side", app.toggle_side, ticked=app.side)
        m.add("Find...", self.open_find, keys="F4")
        m.add("Help", app.help)
        app.popup("Git", m)

    def key(self, key):
        if key == "F5":
            self.refresh()
        elif key == "F6":
            self.fetch()
        elif key == "F7":
            self.open_history()
        elif key == "Ctrl+Return":
            self.start_commit()
        else:
            super().key(key)

    def button(self, name):
        action = {"rescan": self.refresh, "stage-all": self.stage_all, "commit": self.start_commit, "fetch": self.fetch,
                  "pull": self.pull, "push": self.push, "history": self.open_history}.get(name)
        if action:
            action()

    def changed(self, name):
        if name == "branch":
            chosen = dict(self.window.get_values()).get("branch", "")
            if chosen in self.local and chosen != self.branch.get("head"):
                self.switch(chosen)
            else:
                self.toolbar()

    # -- Branches --

    def switch(self, name):
        if not name or name.startswith("-"):
            return
        self.act(f"Switched to {g.show(name)}", "switch", name)

    def new_branch(self, start):
        where = f" at {start[:7]}" if start else ""
        self.app.ask(f"New branch{where}", "Name of the new branch (it is switched to):", "", "Create",
                     lambda name: self.valid_name(name) and self.act(f"Created {g.show(name)}", "switch", "-c", name, *([start] if start else [])))

    def valid_name(self, name):
        name = name.strip()
        if not name or name.startswith("-") or self.git("check-ref-format", "--branch", name)[0]:
            self.app.say(f"'{g.show(name)}' is not a name git can use for a branch.")
            return False
        return True

    def rename_branch(self):
        old = self.branch.get("head", "")
        self.app.ask("Rename branch", f"New name for {g.show(old)}:", old, "Rename",
                     lambda name: self.valid_name(name) and self.act(f"Renamed {g.show(old)}", "branch", "-m", old, name.strip()))

    def delete_branch(self, name):
        rc, o, e = self.git("branch", "-d", name)
        if rc and b"not fully merged" in e:
            self.app.confirm(f"Delete {g.show(name)}?", f"{g.show(name)} has commits that are not merged into the current branch or its upstream: "
                             "they would be left with no branch (they stay in the reflog for a while). Delete it anyway?", "Delete anyway",
                             lambda: self.act(f"Deleted {g.show(name)}", "branch", "-D", name))
            return
        self.report(f"Deleted {g.show(name)}", rc, o, e)
        self.refresh()

    def merge(self, name):
        if not self.app.identity(self, lambda: self.merge(name)):
            return
        rc, o, e = self.git("merge", "--no-edit", name)
        self.refresh()
        if rc and any(x.kind == "unmerged" for x in self.entries):
            n = sum(x.kind == "unmerged" for x in self.entries)
            self.last = f"Merge of {g.show(name)} stopped: {n} file{'s' if n != 1 else ''} in conflict. Edit them, mark them resolved, then Commit."
            self.status_line()
        else:
            self.report(f"Merged {g.show(name)}", rc, o, e)
            self.status_line()

    def abort_merge(self):
        self.act("Merge aborted", "merge", "--abort")

    def stash(self):
        if self.app.identity(self, self.stash):
            self.act("Stashed", "stash", "push")

    def stash_pop(self):
        self.act("Popped the stash", "stash", "pop")

    # -- Committing --

    def start_commit(self, amend=False):
        conflicts = sum(x.kind == "unmerged" for x in self.entries)
        if conflicts:
            return self.app.say(f"{conflicts} file{'s are' if conflicts != 1 else ' is'} still in conflict. Edit {'them' if conflicts != 1 else 'it'} and use Mark resolved first.")
        if not amend and not self.merging and not any(x.staged for x in self.entries):
            return self.app.say("Nothing is staged. Stage the files to commit first (Stage all, or [stage] beside a file).")
        if not self.app.identity(self, lambda: self.start_commit(amend)):
            return
        if not self.message:
            self.message = Message(self.app, self, amend)

    def committed(self, text, amend, signoff):
        args = ["commit", "-F", None] + (["--amend"] if amend else []) + (["-s"] if signoff else [])
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir="/tmp", prefix="gitapp-msg-", delete=False) as f:
            f.write(text)
        args[2] = f.name
        try:
            rc, o, e = self.git(*args)
        finally:
            os.unlink(f.name)
        self.report("Committed", rc, o, e)
        self.refresh()
        return rc == 0

    # -- The network: long jobs, which do not hold the desktop up --

    def remote_name(self):
        head = self.branch.get("head", "")
        configured = (g.out(self.path, ["config", "--get", f"branch.{head}.remote"]) or "").strip() if head else ""
        names = list(g.remotes(self.path))
        return configured if configured in names else "origin" if "origin" in names else names[0] if names else ""

    def network(self, what, steps, remote_names):
        """Runs git commands one after the other as background jobs, stopping at the first that fails."""
        remotes = g.remotes(self.path)
        if not remotes:
            return self.app.say("This repository has no remote. Use Remote > Add remote... to add one.")
        for name in remote_names:
            note = relay_note(remotes.get(name, ""))
            if note:
                self.last = f"{what}: needs the helper."
                self.status_line()
                return self.app.say(f"{what}: {note}")
        for args in steps:
            rc, o, e = self.app.job(self, what, args)
            if rc is None:
                self.last = f"{what} stopped."
                break
            self.report(what, rc, o, e)
            if rc:
                if re.search(rb"ossys-netd|helper", e):
                    self.app.say(f"{what} failed.\n\n{g.text(e).strip()[:1500]}\n\nThe network helper is needed for this remote.")
                break
        self.refresh()

    def fetch(self, all_=False):
        name = self.remote_name()
        if not name:
            return self.network("Fetch", [], [])
        if all_:
            self.network("Fetch", [["fetch", "--progress", g.UPLOAD, "--all"]], list(g.remotes(self.path)))
        else:
            self.network(f"Fetch from {g.show(name)}", [["fetch", "--progress", g.UPLOAD, name]], [name])

    def pull(self, merge=False):
        name = self.remote_name()
        head = self.branch.get("head", "")
        if not head or head == "(detached)":
            return self.app.say("Pull needs a branch: you are not on one. Switch to a branch first.")
        if not self.branch.get("upstream") and not name:
            return self.network("Pull", [], [])
        if merge and not self.app.identity(self, lambda: self.pull(True)):
            return
        # Fetch, then bring in the upstream: only if it is a fast-forward, unless merging was asked for.
        into = ["merge", "--no-edit", "@{upstream}"] if merge else ["merge", "--ff-only", "@{upstream}"]
        steps = [["fetch", "--progress", g.UPLOAD, name], into] if self.branch.get("upstream") else [["fetch", "--progress", g.UPLOAD, name]]
        self.network("Pull and merge" if merge else "Pull (fast-forward only)", steps, [name] if name else [])

    def push(self, force=False):
        head = self.branch.get("head", "")
        if not head or head == "(detached)":
            return self.app.say("Push needs a branch: you are not on one. Switch to a branch first.")
        name = self.remote_name()
        args = ["push", "--progress", g.RECEIVE]
        if force:
            args.append("--force-with-lease")
        if not self.branch.get("upstream"):
            if not name:
                return self.network("Push", [], [])
            args += ["--set-upstream", name, head]
        self.network("Force push" if force else "Push", [args], [name] if name else [])

    def force_push(self):
        self.app.confirm("Force push?", "A force push replaces the branch on the remote with yours, discarding any commits there that you do not have "
                         "(it refuses if someone else has pushed since you last fetched). Push with force?", "Force push", lambda: self.push(force=True))

    def add_remote(self):
        def done(button, values, dialog):
            name, url = values["name"].strip(), values["url"].strip()
            if button == "add":
                if not name or not url or name.startswith("-") or url.startswith("-"):
                    self.app.say("A remote needs a name and an address.")
                    return True
                self.act(f"Added remote {g.show(name)}", "remote", "add", name, url)
            return False
        Dialog(self.app, "Add remote", [{"kind": "field", "name": "name", "label": "Name", "value": "origin" if not g.remotes(self.path) else ""},
                                         {"kind": "field", "name": "url", "label": "Address (path, ssh:// or https://)", "value": ""},
                                         {"kind": "button", "name": "cancel", "label": "Cancel"}, {"kind": "button", "name": "add", "label": "Add"}], done)

    def remove_remote(self, name):
        self.app.confirm(f"Remove {g.show(name)}?", f"The remote {g.show(name)} and its remote-tracking branches will be forgotten here. Nothing changes on the remote.",
                         "Remove", lambda: self.act(f"Removed remote {g.show(name)}", "remote", "remove", name))

    def show_commit(self, sha):
        if self.commit_view is None:
            self.commit_view = CommitView(self.app, self)
        self.commit_view.load(sha)


    def commit_action(self, kind, sha):
        short = sha[:7]
        if kind == "checkout":
            self.act(f"Checked out {short}", "switch", "--detach", sha)
        elif kind == "tag":
            self.app.ask(f"Tag {short}", "Name of the tag:", "", "Tag",
                         lambda name: bool(name.strip()) and not name.startswith("-") and self.act(f"Tagged {short}", "tag", name.strip(), sha) or None)
        elif kind in ("pick", "revert"):
            if not self.app.identity(self, lambda: self.commit_action(kind, sha)):
                return
            if kind == "pick":
                self.act(f"Cherry-picked {short}", "cherry-pick", g.STRATEGY, sha)
            else:
                self.act(f"Reverted {short}", "revert", "--no-edit", sha)
        elif kind.startswith("reset-"):
            mode = kind[6:]
            if mode != "hard":
                return self.act(f"Reset ({mode}) to {short}", "reset", f"--{mode}", sha)
            lost = [x for x in self.entries if x.kind in ("change", "rename", "unmerged")]
            abandoned = (g.out(self.path, ["rev-list", "--count", f"{sha}..HEAD"]) or "0").strip()
            names = ", ".join(g.show(x.path) for x in lost[:6]) + (f" and {len(lost) - 6} more" if len(lost) > 6 else "")
            message = (f"This moves {g.show(self.branch.get('head', 'HEAD'))} to {short} and makes every tracked file match it. "
                       f"You will lose: {len(lost)} uncommitted change{'s' if len(lost) != 1 else ''}{' (' + names + ')' if lost else ''}"
                       f" and {abandoned} commit{'s' if abandoned != '1' else ''} that {'are' if abandoned != '1' else 'is'} no longer on the branch "
                       "(they stay in the reflog for a while). Untracked files are kept.")
            self.app.confirm(f"Hard reset to {short}?", message, "Reset hard", lambda: self.act(f"Reset (hard) to {short}", "reset", "--hard", sha))


    def save_patch(self, sha):
        self.app.save_box(f"{sha[:7]}.patch", "file_txt", lambda path: self.write_to(path, ["format-patch", "--stdout", "-1", sha]))

    # -- Other windows --

    def open_history(self):
        if self.history:
            self.history.refresh()
        else:
            self.history = History(self.app, self)

    def save_diff(self):
        self.app.save_box("changes.diff", "file_txt", lambda path: self.write_to(path, ["diff", "--no-ext-diff", "--no-textconv", "HEAD" if self.has_head() else "--cached"]))

    def write_to(self, path, args):
        rc, o, e = self.git(*args)
        if rc:
            return self.app.say(f"Could not make the diff: {g.text(e).strip()[:500]}")
        self.app.write_file(path, o)

    def closed(self):
        for sub in (self.history, self.commit_view, self.message, *self.merges.values()):
            if sub:
                sub.close()
        self.history = self.commit_view = self.message = None
        self.app.repos.pop(self.path, None)
        super().closed()


class Message(Window):
    """The commit message window: a text window, with Commit, Cancel, Amend and Sign-off on its toolbar."""

    def __init__(self, app, repo, amend):
        super().__init__(app, wimp.create_text("Commit message"))
        self.repo, self.amend, self.signoff, self.filled = repo, amend, False, ""
        self.window.set_title(f"Commit message — {os.path.basename(repo.path.rstrip('/'))}")
        merge = g.git_dir_file(repo.path, "MERGE_MSG")
        if repo.merging and merge and os.path.exists(merge):
            self.fill(open(merge, encoding="utf-8", errors="replace").read())
        elif amend:
            self.fill(self.previous())
        self.toolbar()

    def previous(self):
        return (g.out(self.repo.path, ["log", "-1", "--format=%B"]) or "").rstrip("\n") + "\n"

    def fill(self, text):
        self.filled = text
        self.window.set_text(text)

    def toolbar(self):
        staged = sum(x.staged for x in self.repo.entries)
        wimp.set_toolbar(self.window, [
            {"kind": "button", "name": "cancel", "label": "Cancel"},
            {"kind": "tick", "name": "amend", "label": "Amend last commit", "value": "on" if self.amend else "off"},
            {"kind": "tick", "name": "signoff", "label": "Sign-off", "value": "on" if self.signoff else "off"},
            {"kind": "label", "name": "count", "label": f"{staged} file{'s' if staged != 1 else ''} staged"},
            {"kind": "button", "name": "commit", "label": "Commit"}])

    def changed(self, name):
        value = dict(self.window.get_values()).get(name, "")
        if name == "signoff":
            self.signoff = value == "on"
        elif name == "amend":
            self.amend = value == "on"
            if self.amend and self.window.get_text().strip() in ("", self.filled.strip()):
                self.fill(self.previous())
            elif not self.amend and self.window.get_text().strip() == self.filled.strip():
                self.fill("")

    def button(self, name):
        if name == "cancel":
            return self.close()
        if name != "commit":
            return
        text = self.window.get_text()
        if not text.strip():
            return self.app.say("Type a message for the commit first.")
        if self.repo.committed(text, self.amend, self.signoff):
            self.close()

    def closed(self):
        self.repo.message = None
        super().closed()


class History(Document):
    """The commit graph of a repository: gitk's half."""

    def __init__(self, app, repo):
        super().__init__(app, f"History — {os.path.basename(repo.path.rstrip('/'))}")
        self.repo, self.filter, self.by, self.everything, self.commits = repo, "", "Message", True, []
        self.window.set_help("This is a history window. Click a commit to see it; the menu button on a commit has more.")
        self.refresh()

    def toolbar(self):
        wimp.set_toolbar(self.window, [
            {"kind": "button", "name": "refresh", "label": "Refresh"},
            {"kind": "tick", "name": "all", "label": "All branches", "value": "on" if self.everything else "off"},
            {"kind": "choice", "name": "by", "label": "Find by", "value": self.by, "options": ["Message", "Author"]},
            {"kind": "field", "name": "filter", "label": "", "value": self.filter}])

    def refresh(self):
        args = ["log", "--graph", "--date=short", f"--format={g.LOG_FORMAT}", "-n", "400"]
        if self.everything:
            args.append("--all")
        if self.filter:
            args += ["--regexp-ignore-case", f"--{'author' if self.by == 'Author' else 'grep'}={self.filter}"]
        rc, o, e = self.repo.git(*args)
        self.links = {}
        if rc:
            self.show(f"<h2>History</h2><p>{esc(g.text(e).strip() or 'There is no history yet.')}</p>")
        else:
            self.commits = g.parse_log(o)
            n = sum(1 for c in self.commits if c.sha)
            body = g.render_log(self.commits, lambda c, label: self.href(label, lambda c=c: self.repo.show_commit(c.sha), lambda c=c: self.commit_menu(c.sha)))
            note = f" matching '{esc(self.filter)}'" if self.filter else ""
            self.show(f"<h2>History: {n} commit{'s' if n != 1 else ''}{note}</h2>{body or '<p>Nothing matches.</p>'}")
        self.toolbar()
        self.window.set_status("Click a commit to see it; the menu button on a commit checks it out, branches, tags, cherry-picks, reverts or resets." if not rc else "")

    def commit_menu(self, sha):
        m = Menu()
        commit_menu_entries(self.app, self.repo, m, sha)
        self.app.popup("Commit", m)

    def popup(self):
        m = Menu()
        m.add("Refresh", self.refresh)
        m.add("Find...", self.open_find, keys="F4")
        self.app.popup("History", m)

    def button(self, name):
        if name in ("refresh", "filter"):
            self.filter = dict(self.window.get_values()).get("filter", "").strip()
            self.refresh()

    def changed(self, name):
        values = dict(self.window.get_values())
        self.everything = values.get("all", "on") == "on"
        self.by = values.get("by", "Message")
        if name != "filter":
            self.filter = values.get("filter", "").strip()
            self.refresh()

    def closed(self):
        self.repo.history = None
        super().closed()


class CommitView(Document):
    """One commit: its message, the files it changed, and its diff."""

    def __init__(self, app, repo):
        super().__init__(app, "Commit")
        self.repo, self.sha = repo, ""

    def load(self, sha):
        self.sha = sha
        repo = self.repo
        rc, o, e = repo.git("log", "-1", "--date=iso", "--format=%H%x00%an <%ae>%x00%ad%x00%P%x00%D%x00%B", sha)
        self.links = {}
        if rc:
            self.show(f"<p>{esc(g.text(e))}</p>")
            return
        full, author, date, parents, refs, message = g.text(o).split("\x00", 5)
        parents = parents.split()
        names, diff = g.commit_changes(repo.path, full, parents, self.app.context_args())
        files = "".join(f"<div><code>{esc(l)}</code> {esc(p)}{f' (from {esc(old)})' if old else ''}</div>" for l, p, old in g.parse_name_status(names))
        parent_links = " ".join(self.href(esc(p[:7]), lambda p=p: self.load(p), lambda p=p: self.menu_for(p)) for p in parents) or "none (the first commit)"
        refs = " ".join(f"<b>[{esc(r)}]</b>" for r in refs.split(", ") if r)
        self.window.set_title(f"Commit {full[:7]} — {os.path.basename(repo.path.rstrip('/'))}")
        self.show(f"<h2>Commit {esc(full[:7])} {refs}</h2><p><code>{esc(full)}</code><br>Author: {esc(author)}<br>Date: {esc(date)}<br>Parents: {parent_links}</p>"
                  f"<pre>{esc(message.rstrip())}</pre><h3>Files changed</h3>{files or '<p>No files (an empty or merge commit).</p>'}"
                  f"<h3>Changes</h3>{self.app.view_links(self) + (g.render_sides(diff) if self.app.side else g.render_diff(diff)) if diff.strip() else '<p>No changes to show.</p>'}")
        wimp.set_toolbar(self.window, [{"kind": "button", "name": n, "label": label} for n, label in
                                       (("checkout", "Check out"), ("branch", "Branch..."), ("tag", "Tag..."), ("pick", "Cherry-pick"), ("revert", "Revert"))])
        self.window.set_status(f"{full[:7]}: the menu button has Reset and Save patch.")

    def menu_for(self, sha):
        m = Menu()
        commit_menu_entries(self.app, self.repo, m, sha)
        self.app.popup("Commit", m)

    def render(self):
        if self.sha:
            self.load(self.sha)

    def popup(self):
        self.menu_for(self.sha)

    def button(self, name):
        r, sha = self.repo, self.sha
        {"checkout": lambda: r.commit_action("checkout", sha), "branch": lambda: r.new_branch(sha), "tag": lambda: r.commit_action("tag", sha),
         "pick": lambda: r.commit_action("pick", sha), "revert": lambda: r.commit_action("revert", sha)}.get(name, lambda: None)()

    def closed(self):
        self.repo.commit_view = None
        super().closed()


class Merge(Document):
    """A file in conflict, ours on the left and theirs on the right: a side is chosen for each conflict (or both, ours
    then theirs), and Save writes the file so and marks it resolved. Nothing is typed here: that is !Edit's."""

    LIMIT = 1 << 20
    CONTEXT = 3
    EOL = b"\r\n"

    def __init__(self, app, repo, path):
        super().__init__(app, f"Conflicts in {g.show(os.path.basename(path))} — {os.path.basename(repo.path.rstrip('/'))}")
        self.repo, self.path, self.file = repo, path, os.path.join(repo.path, path)
        self.data, self.parts, self.choices = b"", [], []
        self.window.set_help("This shows a file in conflict. Choose ours, theirs or both for each conflict, then Save.")
        wimp.set_toolbar(self.window, [{"kind": "button", "name": n, "label": label} for n, label in
                                       (("all-ours", "All ours"), ("all-theirs", "All theirs"), ("edit", "Open in Edit"), ("save", "Save"))])

    @classmethod
    def read(cls, repo, path):
        """(the file's bytes, its parts, "") for a file whose conflicts can be settled by choosing sides, or
        (None, None, why not): a link, a file one side deleted, a large or binary one, one without markers in order."""
        file = os.path.join(repo.path, path)
        try:
            if os.path.islink(file) or not os.path.isfile(file):
                return None, None, "it is not an ordinary file in the working tree (one side may have deleted it)"
            if not {2, 3} <= g.unmerged_stages(repo.path, path):
                return None, None, "git does not hold both our version and theirs of it (one side deleted it, or it is already resolved)"
            if os.path.getsize(file) > cls.LIMIT:
                return None, None, "it is larger than 1 MiB"
            with open(file, "rb") as f:
                data = f.read()
        except OSError as e:
            return None, None, f"it could not be read ({e.strerror or e})"
        if b"\0" in data:
            return None, None, "it is not a text file"
        parts = g.parse_conflicts(data)
        if parts is None:
            return None, None, "it holds no conflict markers in order (it may have been edited already)"
        return data, parts, ""

    @staticmethod
    def refusal(path, why):
        return f"{g.show(path)} cannot be settled by choosing sides: {why}. Use [edit] to open it in !Edit, then [mark resolved]."

    def load(self, data, parts):
        """Shows the file as read; choices made are kept if it is the file they were made for."""
        if data != self.data:
            self.data, self.parts = data, parts
            self.choices = [""] * sum(1 for p in parts if not isinstance(p, bytes))
        self.render("")

    def render(self, at=None):
        if at is None:
            y = self.window.scroll_position()
            at = str(y) if y else ""
        self.links = {}
        conflicts = [p for p in self.parts if not isinstance(p, bytes)]
        total = len(conflicts)
        # Line numbers are each side's own: a line both have is numbered for both.
        w = max(3, len(str(self.data.count(b"\n") + 1)))
        ours = theirs = 1
        rows, n = [], 0
        for i, part in enumerate(self.parts):
            if isinstance(part, bytes):
                lines = part.split(b"\n")
                if lines and lines[-1] == b"":
                    lines.pop()
                # A few lines each side of a conflict: the end of the stretch before one, the start of the stretch after.
                head = self.CONTEXT if i > 0 else 0
                tail = self.CONTEXT if i < len(self.parts) - 1 else 0
                shown = []
                if len(lines) <= head + tail + 2:
                    head = len(lines)
                for k, line in enumerate(lines):
                    if k < head or k >= len(lines) - tail:
                        shown.append(f"{ours + k:>{w}} {theirs + k:>{w}}  {esc(g.text(line))}\n")
                    elif k == head:
                        hidden = len(lines) - head - tail
                        shown.append(f"<mark>{' ' * (2 * w + 3)}{hidden:,} line{'s' if hidden != 1 else ''} the same on both sides</mark>")
                rows.append(f'<tr><td colspan="2"><pre>{"".join(shown)}</pre></td></tr>')
                ours += len(lines)
                theirs += len(lines)
                continue
            mine, yours = part[0], part[1]
            chosen = self.choices[n]
            links = " ".join(self.href(f"<strong>[{c}]</strong>" if c == chosen else f"[{c}]", lambda n=n, c=c: self.choose(n, c)) for c in ("ours", "theirs", "both"))
            said = {"": "not chosen yet", "ours": "ours is kept", "theirs": "theirs is kept", "both": "both are kept, ours then theirs"}[chosen]
            rows.append(f'<tr><td colspan="2" id="c{n + 1}"><b>Conflict {n + 1} of {total}</b>: {links} ({said})</td></tr>')
            left = {"": "mark", "ours": "ins", "theirs": "del", "both": "ins"}[chosen]
            right = {"": "mark", "ours": "del", "theirs": "ins", "both": "ins"}[chosen]
            cells = []
            for tag, lines, first in ((left, mine, ours), (right, yours, theirs)):
                body = "".join(f"<{tag}>{first + k:>{w}}  {esc(g.text(line.rstrip(self.EOL)))}</{tag}>" for k, line in enumerate(lines))
                cells.append(f"<td><pre>{body or '<i>(no lines)</i>'}</pre></td>")
            rows.append(f"<tr>{''.join(cells)}</tr>")
            ours += len(mine)
            theirs += len(yours)
            n += 1
        first = conflicts[0]
        done = sum(1 for c in self.choices if c)
        self.show(f"<h2>Conflicts in {esc(self.path)}</h2>"
                  f"<p>{total} conflict{'s' if total != 1 else ''}. Choose a side for each ([both] keeps ours, then theirs), then Save: the file is written "
                  "with what you chose and marked resolved. Blue is not chosen yet, green is kept, red is dropped.</p>"
                  f"{g.COLUMNS}<tr><th>Ours: {esc(g.text(first[2])) or 'the current branch'}</th><th>Theirs: {esc(g.text(first[3])) or 'what is merged in'}</th></tr>{''.join(rows)}</table>", at)
        self.window.set_status(f"{done} of {total} conflict{'s' if total != 1 else ''} chosen." + (" Save writes the file and marks it resolved." if done == total else ""))

    def choose(self, n, choice):
        self.choices[n] = choice
        self.render()

    def choose_all(self, choice):
        self.choices = [choice] * len(self.choices)
        self.render()

    def save(self):
        left = sum(1 for c in self.choices if not c)
        if left:
            return self.app.say(f"{left} conflict{'s have' if left != 1 else ' has'} no choice yet. Choose ours, theirs or both for each (or All ours, All theirs), then Save.")
        # The file is looked at again: it, or the merge, may have changed while this window was open.
        data, parts, why = self.read(self.repo, self.path)
        if why:
            self.close()
            return self.app.say(self.refusal(self.path, why))
        if data != self.data:
            self.app.say(f"{g.show(self.path)} has changed since it was read here. It has been read again: look at the conflicts and choose once more.")
            return self.load(data, parts)
        try:
            # (Not through a link put there meanwhile: it could point out of the work tree.)
            fd = os.open(self.file, os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW)
            with open(fd, "wb") as f:
                f.write(g.resolve(self.parts, self.choices))
        except OSError as e:
            return self.app.say(f"Could not write {g.show(self.path)}: {e.strerror or e}.")
        repo, path = self.repo, self.path
        self.close()
        repo.act(f"Resolved {g.show(path)}", "add", "--", path)

    def button(self, name):
        {"all-ours": lambda: self.choose_all("ours"), "all-theirs": lambda: self.choose_all("theirs"),
         "edit": lambda: self.app.edit_file(self.file), "save": self.save}.get(name, lambda: None)()

    def popup(self):
        m = Menu()
        m.add("All ours", lambda: self.choose_all("ours"))
        m.add("All theirs", lambda: self.choose_all("theirs"))
        m.add("Open in !Edit", lambda: self.app.edit_file(self.file), separator=True)
        m.add("Save", self.save)
        m.add("Find...", self.open_find, keys="F4")
        self.app.popup("Conflicts", m)

    def closed(self):
        if self.repo.merges.get(self.path) is self:
            del self.repo.merges[self.path]
        super().closed()


def commit_menu_entries(app, repo, m, sha):
    m.add("Check out (detached)", lambda: repo.commit_action("checkout", sha))
    m.add("Branch from here...", lambda: repo.new_branch(sha))
    m.add("Tag...", lambda: repo.commit_action("tag", sha))
    m.add("Cherry-pick", lambda: repo.commit_action("pick", sha), separator=True)
    m.add("Revert", lambda: repo.commit_action("revert", sha))
    reset = m.add("Reset current branch to here", None)
    for mode, note in (("soft", "keeps the index and files"), ("mixed", "keeps the files, clears the index"), ("hard", "discards changes to files")):
        m.add(f"{mode.capitalize()} ({note})", lambda mode=mode: repo.commit_action("reset-" + mode, sha), reset)
    repo.app.save_entry(m, "Save patch", f"{sha[:7]}.patch", lambda path: repo.write_to(path, ["format-patch", "--stdout", "-1", sha]), separator=True)
    m.add("Copy id", lambda: wimp.set_clipboard(sha))


# ---- The application ----

class Git:
    def __init__(self):
        self.windows, self.repos, self.boxes, self.saves, self.menu, self.pending = {}, {}, {}, {}, [], []
        self.icon = wimp.create_icon("Git", "!git")
        self.icon_id = self.icon.id()
        # Directories offered by Files (`gitgui dir`) come here.
        self.claim = wimp.claim_files(["git"])
        self.job_stopped = False
        self._side = None        # diffs side by side: the stored option "git.diff", read when a diff is first shown
        self.context = 0         # which of CONTEXT a side-by-side diff has

    # -- How diffs are shown --

    # Lines of context round a change, side by side: [more context] goes along these (the last is the whole file).
    CONTEXT = (3, 10, 40, 1_000_000)

    @property
    def side(self):
        if self._side is None:
            self._side = wimp.get_option("git.diff", "") == "side"
        return self._side

    def context_args(self):
        return [f"-U{self.CONTEXT[self.context]}"] if self.side and self.context else []

    def view_links(self, win):
        """The links under a diff's title: to the other way of showing it, and (side by side) to more of the unchanged lines."""
        if not self.side:
            return f"<p>{win.href('[side by side]', self.toggle_side)}</p>"
        last = self.context == len(self.CONTEXT) - 1
        return f"<p>{win.href('[one column]', self.toggle_side)} {win.href('[less context]' if last else '[more context]', self.more_context)}</p>"

    def toggle_side(self):
        self._side = not self.side
        wimp.set_option("git.diff", "side" if self._side else "one")
        self.redraw()

    def more_context(self):
        self.context = (self.context + 1) % len(self.CONTEXT)
        self.redraw()

    def redraw(self):
        for repo in list(self.repos.values()):
            if repo.sel:
                repo.render()
            if repo.commit_view:
                repo.commit_view.render()

    # -- Small dialogues --

    def say(self, message):
        box = wimp.create_box("Message from Git", message, None, ["OK"])
        self.boxes[box.id()] = None

    def ask(self, title, message, value, button, done):
        """A box with a field; `done(text)` runs when `button` is pressed."""
        box = wimp.create_box(title, message, value, ["Cancel", button])
        self.boxes[box.id()] = lambda index, text: done(text) if index == 1 else None

    def confirm(self, title, message, button, done):
        """A box saying what will be lost; the safe button is first, the default (last) is the action."""
        box = wimp.create_box(title, message, None, ["Cancel", button])
        self.boxes[box.id()] = lambda index, text: done() if index == 1 else None

    def popup(self, title, menu):
        self.menu = menu.actions
        wimp.show_menu(title, menu.entries)

    def help(self):
        win = Document(self, "Git help")
        with open(HELP, encoding="utf-8") as f:
            win.show(f.read())

    def edit_file(self, path):
        # (A link in the work tree is not followed out of it: it is not a file to edit here.)
        if os.path.islink(path) or not os.path.isfile(path):
            return self.say(f"{g.show(path)} is not a file that can be edited.")
        if not wimp.offer_file(path, "txt"):
            subprocess.Popen(["/bin/edit", path], start_new_session=True)

    def write_file(self, path, data):
        try:
            with open(path, "wb") as f:
                f.write(data)
        except OSError as e:
            self.say(f"Could not save '{g.show(path)}': {e.strerror or e}.")

    def save_entry(self, m, text, name, write, parent=-1, **more):
        """A menu entry that leads to a save box (a text file's icon over its name): Return or OK with a whole
        path, or the icon dragged to a directory viewer, and `write(path)` is called."""
        def named(path):
            if not path.startswith("/"):
                return self.say("To save, drag the icon to a directory window, or type a full path such as /home/changes.diff.")
            write(path)
        at = m.add(text, None, parent, **more)
        m.add("", typed(named), at, field=name, info=["Save as\tfile_txt"])

    def save_box(self, name, sprite, write):
        box = wimp.create_save("Save as", name, sprite)
        self.saves[box.id()] = (box, write)

    def save(self, box_id, path):
        box, write = self.saves.pop(box_id)
        box.close()
        write(path)

    # -- Identity --

    def identity(self, repo, then):
        """True if git has a name and email to commit with; if not, asks for them and carries on with `then`."""
        name, email = g.identity(repo.path)
        if name and email:
            return True
        self.identity_form(repo, then)
        return False

    def identity_form(self, repo, then):
        name, email = g.identity(repo.path)

        def done(button, values, dialog):
            if button == "cancel":
                return False
            if not values["name"].strip() or "@" not in values["email"]:
                self.say("Give a name and an email address (it must contain @).")
                return True
            for key, value in (("user.name", values["name"].strip()), ("user.email", values["email"].strip())):
                rc, _, e = g.run(repo.path, ["config", "--global", key, value])
                if rc:
                    self.say(f"Could not save {key}: {g.text(e).strip()}")
                    return True
            dialog.close()
            if then:
                then()
            return True
        Dialog(self, "Who are you?", [
            {"kind": "label", "name": "note", "label": "Commits need your name and email. They are saved with git config --global, in /home, which "
                                                   "is emptied when this page reloads until cloud storage exists, so you are asked once per session."},
            {"kind": "field", "name": "name", "label": "Name", "value": name},
            {"kind": "field", "name": "email", "label": "Email", "value": email},
            {"kind": "button", "name": "cancel", "label": "Cancel"}, {"kind": "button", "name": "ok", "label": "Save"}], done)

    # -- Opening repositories --

    def recent(self):
        try:
            return [p for p in json.loads(wimp.get_option("git.recent", "[]")) if isinstance(p, str)]
        except ValueError:
            return []

    def remember(self, path):
        wimp.set_option("git.recent", json.dumps(([path] + [p for p in self.recent() if p != path])[:10]))

    def chooser(self):
        recent = self.recent()
        here = recent[0] if recent else "/home"

        def controls(path):
            return ([{"kind": "choice", "name": "recent", "label": "Recent", "value": path if path in recent else recent[0], "options": recent}] if recent else []) + [
                {"kind": "field", "name": "path", "label": "Path", "value": path},
                {"kind": "button", "name": "init", "label": "Init here"}, {"kind": "button", "name": "clone", "label": "Clone..."},
                {"kind": "button", "name": "open", "label": "Open"}]

        def done(button, values, dialog):
            path = values["path"].strip()
            if button == "clone":
                self.clone_form(path)
                return False
            if not path.startswith("/"):
                self.say("Type the full path of a directory, such as /home/project (or drop a directory on the Git icon).")
                return True
            if button == "init":
                self.init(path)
            else:
                self.open_path(path)
            return False
        d = Dialog(self, "Repositories", controls(here), done)

        def changed(name, d=d):
            if name == "recent":
                chosen = dict(d.window.get_values())["recent"]
                wimp.set_controls(d.window, controls(chosen))
        d.changed = changed

    def open_path(self, path, offer_init=True):
        top = g.toplevel(path) if os.path.isdir(path) else None
        if top is None:
            if os.path.isdir(path) and offer_init:
                self.confirm("Not a repository", f"{g.show(path)} is not in a git repository. Make one here (git init)?", "Init", lambda: self.init(path))
            else:
                self.say(f"{g.show(path)} is not a directory.")
            return
        self.open_repo(top)

    def open_paths(self, paths):
        for p in paths:
            if p.startswith("/"):
                self.open_path(p if os.path.isdir(p) else os.path.dirname(p) or "/")

    def open_repo(self, top):
        if top in self.repos:
            self.repos[top].refresh()
            return self.say(f"{g.show(os.path.basename(top) or top)} is already open.")
        self.repos[top] = Repo(self, top)
        self.remember(top)

    def init(self, path):
        try:
            os.makedirs(path, exist_ok=True)
        except OSError as e:
            return self.say(f"Could not make {g.show(path)}: {e.strerror or e}.")
        rc, o, e = g.run(path, ["init", "-q"])
        if rc:
            return self.say(f"git init failed: {g.text(e).strip()}")
        self.open_repo(g.toplevel(path) or path)

    # -- Clone --

    def clone_form(self, parent=""):
        def done(button, values, dialog):
            if button == "cancel":
                return False
            url, where = values["url"].strip(), values["dir"].strip()
            if not url or url.startswith("-"):
                self.say("Give the address of the repository to clone.")
                return True
            if not where:
                name = re.sub(r"(\.git)?/?$", "", url).rsplit("/", 1)[-1].rsplit(":", 1)[-1]
                where = os.path.join(parent if parent.startswith("/") else "/home", name or "repository")
            if not where.startswith("/"):
                self.say("Give the full path of the directory to clone into, such as /home/project.")
                return True
            note = relay_note(url)
            if note:
                self.say(f"Cannot clone {g.show(url)}.\n\n{note}")
                dialog.window.set_status("Needs the ossys-netd helper (Browser only mode).")
                return True
            if os.path.exists(where) and (not os.path.isdir(where) or os.listdir(where)):
                self.say(f"{g.show(where)} exists and is not an empty directory.")
                return True
            rc, o, e = self.job(dialog, f"Clone {g.show(url)}", ["clone", "--progress", g.UPLOAD, "--", url, where], cwd="/", window=dialog)
            if rc is None:
                dialog.window.set_status("Clone stopped.")
                return True
            if rc:
                self.say(f"Clone failed.\n\n{g.text(e).strip()[-1500:]}")
                dialog.window.set_status("Clone failed.")
                return True
            dialog.close()
            self.open_path(where)
            return True
        Dialog(self, "Clone", [{"kind": "field", "name": "url", "label": "Address", "value": ""},
                               {"kind": "field", "name": "dir", "label": "Into directory", "value": ""},
                               {"kind": "button", "name": "cancel", "label": "Cancel"}, {"kind": "button", "name": "clone", "label": "Clone"}], done)

    # -- SSH key --

    def ssh_key(self):
        """The user's OpenSSH key (~/.ssh/id_ed25519, or an id_ecdsa or id_rsa there already), made if there is none."""
        home = os.path.join(os.path.expanduser("~"), ".ssh")
        tool = "/bin/ssh-keygen"
        key = next((k for k in (os.path.join(home, n) for n in ("id_ed25519", "id_ecdsa", "id_rsa")) if os.path.exists(k)), "")
        made = False
        if not key:
            key = os.path.join(home, "id_ed25519")
            os.makedirs(home, mode=0o700, exist_ok=True)
            if not os.path.exists(tool):
                return self.say("ssh-keygen is not installed, so no key can be made.")
            p = subprocess.run([tool, "-q", "-t", "ed25519", "-N", "", "-C", f"{os.environ.get('USER', 'user')}@ossys", "-f", key],
                               capture_output=True, stdin=subprocess.DEVNULL)
            if p.returncode:
                return self.say(f"Could not make a key: {g.text(p.stderr).strip()[:500]}")
            made = True
        try:
            with open(key + ".pub", "rb") as f:
                public = g.text(f.read()).strip()
        except OSError:
            public = ""
        if not public.startswith(("ssh-", "ecdsa-")):
            return self.say("Could not read the public key.")
        win = Document(self, "SSH key")
        copy = win.href("[copy to the clipboard]", lambda: wimp.set_clipboard(public))
        win.show(f"<h2>Your public SSH key</h2><p>{'A new key was made. ' if made else ''}Add this line to your Git host (GitHub, GitLab, ...) as an authorised key. "
                 f"Select it and copy it, or use the link.</p><pre>{esc(public)}</pre><p>{copy}</p>"
                 f"<p>The key is in <code>{esc(key)}</code>. Unless Configure's Storage keeps /home in a Dropbox or a folder of your computer, "
                 "<b>/home is emptied when this page reloads</b>: next session there will be a new key to register, unless you copy the private key somewhere safe. "
                 "ssh also needs the ossys-netd helper.</p>")

    # -- Jobs --

    def job(self, repo, label, args, cwd=None, window=None):
        """Runs git without holding the desktop up. Returns (return code, stdout, stderr), or (None, ...) if stopped.
        Meanwhile the owner's Stop (or closing its window) stops it, and any other events wait their turn."""
        owner = window or repo
        base = tempfile.mktemp(prefix="gitapp-job-", dir="/tmp")
        outf, errf = open(base + ".out", "wb"), open(base + ".err", "wb")
        stopped = False
        say = (lambda t: owner.window.set_status(t)) if window else (lambda t: repo.window.set_status(t))
        if not window:
            repo.busy = label
            repo.toolbar()
        say(f"{label}...")
        try:
            p = g.start(cwd or repo.path, args, outf, errf)
            while p.poll() is None:
                event = wimp.poll(150)
                kind, target = event["kind"], event["target"]
                if kind == "none":
                    pass
                elif target == owner.id and ((kind == "form-button" and event["text"] in ("stop", "cancel")) or kind in ("window-closed", "close-request")):
                    stopped = True
                    p.kill()
                    if kind != "form-button":
                        self.pending.append(event)
                elif kind == "quit-request":
                    stopped = True
                    p.kill()
                    wimp.answer_quit(True)
                elif kind == "window-menu" and target == owner.id:
                    # While git runs, the menu has just Stop (its choice, the only menu there can be, is dealt with here).
                    m = Menu()
                    m.add("Stop", p.kill)
                    m.add("Help", self.help)
                    self.popup("Git", m)
                elif kind == "menu-choice" and 0 <= event["index"] < len(self.menu):
                    action, self.menu = self.menu[event["index"]], []
                    stopped = stopped or event["index"] == 0
                    if action:
                        action(event.get("text", "")) if getattr(action, "typed", False) else action()
                else:
                    self.pending.append(event)
                    continue
                progress = self.progress(base + ".err")
                if progress:
                    say(f"{label}: {progress}")
            p.wait()
        finally:
            outf.close()
            errf.close()
            if not window:
                repo.busy = ""
        o, e = open(base + ".out", "rb").read(), open(base + ".err", "rb").read()
        for suffix in (".out", ".err"):
            try:
                os.unlink(base + suffix)
            except OSError:
                pass
        if not window:
            repo.toolbar()
        return (None if stopped else p.returncode), o, e

    @staticmethod
    def progress(path):
        try:
            with open(path, "rb") as f:
                f.seek(0, 2)
                f.seek(max(0, f.tell() - 300))
                tail = g.text(f.read())
        except OSError:
            return ""
        lines = [l.strip() for l in re.split(r"[\r\n]", tail) if l.strip()]
        return g.show(lines[-1])[:120] if lines else ""

    # -- Events --

    def run(self):
        while True:
            event = self.pending.pop(0) if self.pending else wimp.poll()
            self.handle(event)

    def handle(self, event):
        kind, target = event["kind"], event["target"]
        win = self.windows.get(target)
        if kind == "icon-click" and target == self.icon_id:
            if event["button"] == 2:
                m = Menu()
                m.add("Repositories...", self.chooser)
                m.add("Clone...", self.clone_form)
                m.add("SSH key...", self.ssh_key, separator=True)
                m.add("Help", self.help)
                m.add("Quit", self.quit, separator=True)
                self.popup("Git", m)
            else:
                self.chooser()
        elif kind == "file-offered":
            self.open_paths([event["text"]])
        elif kind == "item-drop" and (target == self.icon_id or win):
            self.open_paths([p for p in event["text"].split("\n") if p.startswith("/")])
        elif kind == "document-link" and win:
            win.link(event["text"])
        elif kind == "window-menu" and win:
            win.menu(event["text"])
        elif kind == "form-button" and win:
            win.button(event["text"])
        elif kind == "form-changed" and win:
            win.changed(event["text"])
        elif kind == "key-press" and win:
            win.key(event["text"])
        elif kind == "menu-choice" and 0 <= event["index"] < len(self.menu):
            action, self.menu = self.menu[event["index"]], []
            if action:
                action(event.get("text", "")) if getattr(action, "typed", False) else action()
        elif kind == "box-choice" and target in self.boxes:
            answer = self.boxes.pop(target)
            if answer:
                answer(event["index"], event["text"])
        elif kind == "item-sent" and target in self.saves:
            self.save(target, event["text"])
        elif kind == "save-typed" and target in self.saves:
            if event["text"].startswith("/"):
                self.save(target, event["text"])
            else:
                self.say("To save, drag the icon to a directory window, or type a full path such as /home/changes.diff.")
        elif kind == "window-closed":
            if win:
                win.closed()
            self.boxes.pop(target, None)
            self.saves.pop(target, None)
        elif kind == "quit-request":
            wimp.answer_quit(True)

    @staticmethod
    def quit():
        raise SystemExit(0)


def main(argv=None):
    argv = sys.argv if argv is None else argv
    target = os.path.abspath(argv[1]) if len(argv) > 1 else ""
    # If Git is already running, it takes the directory and this one has nothing to do.
    if target and wimp.offer_file(target, "git"):
        return
    app = Git()
    if target:
        app.open_path(target)
    else:
        app.chooser()
    app.run()


if __name__ == "__main__":
    main()
