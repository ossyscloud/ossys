"""gitlib: what !Git needs of git itself, with no desktop in it (so that it can be tested alone).

Every git command is an argument list run without a shell, in the repository's directory,
with settings that stop the repository from running anything of its own (no hooks, no
file-system monitor, no external diff drivers, and the system's ssh command). Everything that
comes out of a repository is untrusted text: `esc` is the only way it gets into HTML.
"""

import html
import os
import re
import subprocess

GIT = "/bin/git"
# Given to every command, so that nothing in a repository's own configuration can run a program.
SAFE = ["-c", "color.ui=never", "-c", "core.quotepath=off", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/nonexistent",
        "-c", "core.sshCommand=git-ssh", "-c", "core.pager=cat", "-c", "core.editor=true", "-c", "diff.external=",
        "-c", "credential.helper=", "-c", "gc.auto=0", "-c", "commit.gpgSign=false", "-c", "tag.gpgSign=false", "-c", "push.gpgSign=false",
        "-c", "protocol.ext.allow=never", "-c", "protocol.git.allow=never"]
# Keys of a repository's own configuration that name a program to run: !Git sets them empty, or to git's own (see guard).
COMMAND_KEYS = re.compile(r"^(filter\..+\.(clean|smudge|process)|diff\..+\.(command|textconv)|diff\.external|merge\..+\.(driver|recursivedriver)|"
                          r"remote\..+\.(uploadpack|receivepack|vcs|proxy)|core\.(fsmonitor|hookspath|sshcommand|gitproxy|askpass|editor|pager|alternaterefscommand)|"
                          r"credential\..*helper|gpg\..*program|gpg\.ssh\.defaultkeycommand|sequence\.editor|pager\..+|interactive\.difffilter|"
                          r"(difftool|mergetool)\..+\.(cmd|path)|(browser|man)\..+\.(cmd|path)|trailer\..+\.cmd|uploadpack\.packobjectshook|"
                          r"sendemail\.(.+\.)?(smtpserver|tocmd|cccmd))$", re.I)
# A submodule's update of the form `!command` runs it: that key is set to "checkout" (an empty value is not one git takes).
SUBMODULE_UPDATE = re.compile(r"^submodule\..+\.update$", re.I)
# An include in the repository's own configuration: the file it names is read whatever its condition says (see guard).
INCLUDE_KEYS = re.compile(r"^include(if\..+)?\.path$", re.I)
EXTRA = {}
# A repository whose settings name a work tree (`core.worktree`) is run with GIT_WORK_TREE set to the folder it is in: the setting
# cannot be overridden by `-c` (git reads it from the file before the options), but the environment variable wins.
WORK_TREE = {}
# What guard last read of each repository: the stamps of its configuration files, to see a change cheaply (`_stale`).
STAMPS = {}
# The commands that fetch, write the work tree or run a clean filter: the guard is run again before each (one call), whatever the stamps say.
RECHECK = frozenset(("fetch", "pull", "push", "checkout", "switch", "restore", "reset", "merge", "rebase", "stash", "clean", "submodule",
                     "cherry-pick", "revert", "commit", "add", "am", "apply", "read-tree"))
# Given to fetch, push and clone, so that a remote's configured programs are not run.
UPLOAD, RECEIVE = "--upload-pack=git-upload-pack", "--receive-pack=git-receive-pack"
LIMIT_LINES, LIMIT_BYTES = 3000, 300_000

_ENV = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_OPTIONAL_LOCKS="0", GIT_EDITOR="true", GIT_PAGER="cat", GIT_MERGE_AUTOEDIT="no", GIT_ASKPASS="/bin/true")
for _name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_EXTERNAL_DIFF", "GIT_SSH_COMMAND", "GIT_SSH", "GIT_PROXY_COMMAND", "GIT_SEQUENCE_EDITOR"):
    _ENV.pop(_name, None)


def _env(repo):
    return dict(_ENV, GIT_WORK_TREE=WORK_TREE[repo]) if repo in WORK_TREE else _ENV


def argv(*args, repo=None):
    return [GIT, "--no-pager", *SAFE, *EXTRA.get(repo, []), *args]


def _entries(data, scoped):
    """(scope, origin, key, value) of `git config --list -z --show-origin [--show-scope]`'s output."""
    parts = data.split(b"\0")
    step = 3 if scoped else 2
    for i in range(0, len(parts) - step + 1, step):
        scope = parts[i].decode("utf-8", "surrogateescape") if scoped else "local"
        origin = parts[i + step - 2].decode("utf-8", "surrogateescape")
        key, _, value = parts[i + step - 1].decode("utf-8", "surrogateescape").partition("\n")
        yield scope, origin, key, value


def _work_root(repo):
    """The folder holding the `.git` that `repo` is in or under (its real path), found without asking git (what git would
    ask is what a repository's own settings can change); `repo` itself when there is none."""
    here = os.path.realpath(repo)
    while True:
        if os.path.lexists(os.path.join(here, ".git")):
            return here
        up = os.path.dirname(here)
        if up == here:
            return os.path.realpath(repo)
        here = up


def _stamp(path):
    try:
        st = os.stat(path)
        return (st.st_mtime_ns, st.st_size, st.st_ino)
    except OSError:
        return None


def _stale(repo):
    return any(_stamp(path) != stamp for path, stamp in STAMPS.get(repo, {}).items())


def _checked(repo, args):
    """Runs the guard again before a command that can run a configured program or write the work tree, and before any command
    once a configuration file it read has changed (a few stat calls otherwise): the repository may have changed since its window opened."""
    if repo in EXTRA and (_stale(repo) or (args and args[0] in RECHECK)):
        guard(repo)


def guard(repo):
    """Looks in the configuration git will read for `repo` for settings that name a program (a filter, a merge driver, a
    remote's upload-pack, ...) or move the work tree (`core.worktree`), and has every later command of !Git's in `repo`
    set them empty, or (the work tree) put back to the folder it is in. Returns the keys found.

    It lists with includes (`--includes`), as git itself resolves them, at every scope: the repository's (local and
    worktree) is judged; system and global are the user's own and are left alone (the `-c` options of `SAFE` still win over
    them). An include in the repository's own configuration is followed like any other setting, and each file it names, at
    any depth, is also listed whatever the include's condition says (an `includeIf "onbranch:..."` is true after a checkout
    that has not been made yet), so a command in a file that may be included later is switched off now. Two calls of git
    at most, and one more for each such file."""
    o = subprocess.run(argv("config", "--list", "-z", "--includes", "--show-origin", "--show-scope"), cwd=repo, capture_output=True, env=_ENV).stdout
    found = [(k, v, org) for scope, org, k, v in _entries(o, True) if scope in ("local", "worktree")]
    todo, seen, n = [(k, v, org) for k, v, org in found if INCLUDE_KEYS.match(k)], set(), 0
    while todo and n < 20:
        key, value, origin = todo.pop(0)
        if not origin.startswith("file:"):
            continue
        base = os.path.dirname(os.path.join(repo, origin[5:]))
        path = os.path.normpath(os.path.join(base, os.path.expanduser(value)))
        if path in seen:
            continue
        seen.add(path)
        n += 1
        more = subprocess.run(argv("config", "--file", path, "--list", "-z", "--includes", "--show-origin"), cwd=repo, capture_output=True, env=_ENV).stdout
        for _, org, k, v in _entries(more, False):
            found.append((k, v, org))
            if INCLUDE_KEYS.match(k):
                todo.append((k, v, org))
    keys, extra = [], []
    WORK_TREE.pop(repo, None)
    for key, value, _ in found:
        if key in keys:
            continue
        if SUBMODULE_UPDATE.match(key):
            if value.lstrip().startswith("!"):
                keys.append(key)
                extra += ["-c", f"{key}=checkout"]
        elif key.lower() == "core.worktree":
            keys.append(key)
            WORK_TREE[repo] = _work_root(repo)
        elif COMMAND_KEYS.match(key):
            keys.append(key)
            # (A remote's upload-pack and receive-pack cannot be overridden by setting them again: git keeps the first, the
            # repository's. fetch, push and clone are given --upload-pack and --receive-pack instead, which win; see UPLOAD and RECEIVE.)
            if not re.search(r"\.(uploadpack|receivepack)$", key, re.I):
                extra += ["-c", f"{key}="]
    EXTRA[repo] = extra
    root = _work_root(repo)
    files = {os.path.join(root, ".git", name) for name in ("config", "config.worktree")} | seen
    files |= {os.path.normpath(os.path.join(repo, org[5:])) for scope, org, _, _ in _entries(o, True) if scope in ("local", "worktree") and org.startswith("file:")}
    STAMPS[repo] = {path: _stamp(path) for path in files}
    return keys


def run(repo, args, data=None, timeout=120):
    """Runs git in `repo` and waits: (return code, stdout bytes, stderr bytes). For quick commands."""
    _checked(repo, args)
    p = subprocess.run(argv(*args, repo=repo), cwd=repo, input=data, capture_output=True, env=_env(repo), timeout=timeout)
    return p.returncode, p.stdout, p.stderr


def out(repo, args, data=None):
    """stdout as text if git succeeded, else None."""
    rc, o, _ = run(repo, args, data)
    return text(o) if rc == 0 else None


def start(repo, args, stdout, stderr):
    """Starts git without waiting (output to the given files)."""
    _checked(repo, args)
    return subprocess.Popen(argv(*args, repo=repo), cwd=repo, env=_env(repo), stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr)


# ---- Text from a repository, made safe to show ----

_UNSAFE = re.compile("[\x00-\x08\x0b-\x1f\x7f‪-‮⁦-⁩]")


def text(data):
    """Bytes from git as text: anything that is not UTF-8 shows as a replacement character."""
    return data.decode("utf-8", "replace") if isinstance(data, bytes) else data


def show(s):
    """A string from a repository (a path may hold bytes that are not UTF-8) as plain text to display: no control
    characters, and none of the characters that reorder text."""
    return _UNSAFE.sub("�", s.encode("utf-8", "surrogateescape").decode("utf-8", "replace"))


def esc(s):
    """Text from a repository as HTML. The only way it goes into a page."""
    return html.escape(show(s), quote=True)


def path_of(raw):
    """A path as git gave it (bytes) as a str that can be handed back to git unchanged."""
    return raw.decode("utf-8", "surrogateescape")


# ---- Status ----

class Entry:
    """One line of `git status --porcelain=v2`: kind is "change", "rename", "unmerged", "untracked" or "ignored".
    x and y are the staged and unstaged letters ("." for none); orig is a rename's old path."""

    def __init__(self, kind, path, x=".", y=".", orig="", sub="N..."):
        self.kind, self.path, self.x, self.y, self.orig, self.sub = kind, path, x, y, orig, sub

    def __repr__(self):
        return f"Entry({self.kind!r}, {self.path!r}, {self.x}{self.y}, {self.orig!r})"

    @property
    def staged(self):
        return self.kind in ("change", "rename") and self.x != "."

    @property
    def unstaged(self):
        return self.kind in ("change", "rename") and self.y != "."


def parse_status(data):
    """(branch, entries) from the bytes of `git status --porcelain=v2 -z --branch`. The branch is a dict: oid, head
    ("(detached)" when not on a branch), upstream, ahead and behind (None without an upstream)."""
    branch = {"oid": "", "head": "", "upstream": "", "ahead": None, "behind": None}
    entries = []
    items = data.split(b"\0")
    i = 0
    while i < len(items):
        raw = items[i]
        i += 1
        if not raw:
            continue
        line = path_of(raw)
        kind = line[0]
        if kind == "#":
            name, _, value = line[2:].partition(" ")
            if name == "branch.oid":
                branch["oid"] = value
            elif name == "branch.head":
                branch["head"] = value
            elif name == "branch.upstream":
                branch["upstream"] = value
            elif name == "branch.ab":
                m = re.match(r"\+(\d+) -(\d+)", value)
                if m:
                    branch["ahead"], branch["behind"] = int(m.group(1)), int(m.group(2))
        elif kind == "1":
            f = line.split(" ", 8)
            entries.append(Entry("change", f[8], f[1][0], f[1][1], sub=f[2]))
        elif kind == "2":
            f = line.split(" ", 9)
            entries.append(Entry("rename", f[9], f[1][0], f[1][1], path_of(items[i]) if i < len(items) else "", f[2]))
            i += 1
        elif kind == "u":
            f = line.split(" ", 10)
            entries.append(Entry("unmerged", f[10], f[1][0], f[1][1], sub=f[2]))
        elif kind == "?":
            entries.append(Entry("untracked", line[2:]))
        elif kind == "!":
            entries.append(Entry("ignored", line[2:]))
    return branch, entries


LETTERS = {"M": "modified", "A": "added", "D": "deleted", "R": "renamed", "C": "copied", "T": "type changed", "U": "unmerged", ".": ""}


def describe(entry, staged):
    """What happened to a file, in words."""
    if entry.kind == "untracked":
        return "untracked"
    if entry.kind == "unmerged":
        return "conflict"
    letter = entry.x if staged else entry.y
    return LETTERS.get(letter, letter)


# ---- Diffs ----

class Diff:
    """A diff of one file, kept as bytes (so that a hunk can be given back to `git apply` exactly)."""

    def __init__(self, data):
        self.head, self.hunks = [], []
        lines = data.split(b"\n")
        if lines and lines[-1] == b"":
            lines.pop()
        for line in lines:
            if line.startswith(b"@@"):
                self.hunks.append([line])
            elif self.hunks:
                self.hunks[-1].append(line)
            else:
                self.head.append(line)

    @property
    def binary(self):
        return any(line.startswith(b"Binary files ") or line.startswith(b"GIT binary patch") for line in self.head)

    def stageable(self):
        """Whether hunks can be applied one at a time: a text diff of a file that exists on both sides."""
        head = b"\n".join(self.head)
        return bool(self.hunks) and not self.binary and b"\nnew file mode" not in head and b"\ndeleted file mode" not in head \
            and not re.search(rb"^(rename|copy) (from|to) ", head, re.M)

    def patch(self, i):
        """The header and one hunk, as a patch for `git apply`."""
        return b"\n".join(self.head + self.hunks[i]) + b"\n"


def render_diff(data, hunk_link=None):
    """A diff (bytes) as HTML for a pre: headers bold, a hunk's header in <mark>, added lines in <ins>, removed in <del>.
    Each of those is a line of its own in the page's style sheet; plain lines are text. `hunk_link(i)` gives HTML to
    put in a hunk's header (a link). Cut short if it is very long."""
    lines = data.split(b"\n")
    if lines and lines[-1] == b"":
        lines.pop()
    parts, hunk, used, cut = [], -1, 0, False
    for n, raw in enumerate(lines):
        line = esc(text(raw))
        if n >= LIMIT_LINES or used > LIMIT_BYTES:
            cut = True
            break
        used += len(line) + 8
        if raw.startswith(b"@@"):
            hunk += 1
            parts.append(f"<mark>{line}{' ' + hunk_link(hunk) if hunk_link else ''}</mark>")
        elif hunk < 0:
            parts.append(f"<b>{line}</b>\n")
        elif raw.startswith(b"+"):
            parts.append(f"<ins>{line}</ins>")
        elif raw.startswith(b"-"):
            parts.append(f"<del>{line}</del>")
        else:
            parts.append(f"{line}\n")
    if cut:
        parts.append(f"<b>... {len(lines) - n} more lines not shown</b>\n")
    return "<pre>" + "".join(parts) + "</pre>"


# ---- History ----

class Commit:
    def __init__(self, graph, sha="", author="", date="", refs=(), subject=""):
        self.graph, self.sha, self.author, self.date, self.refs, self.subject = graph, sha, author, date, list(refs), subject


LOG_FORMAT = "%x01%H%x01%an%x01%ad%x01%D%x01%s"


def parse_log(data):
    """Lines of `git log --graph --date=short --format=LOG_FORMAT` as Commits (graph-only lines have no sha)."""
    commits = []
    for line in text(data).split("\n"):
        if not line:
            continue
        parts = line.split("\x01", 5)
        if len(parts) < 6:
            commits.append(Commit(line))
            continue
        refs = [r.strip() for r in parts[4].split(",") if r.strip()]
        commits.append(Commit(parts[0], parts[1], parts[2], parts[3], refs, parts[5]))
    return commits


def render_log(commits, link):
    """The graph as HTML for a pre. `link(commit, html)` wraps the short id in a link."""
    rows = []
    for c in commits:
        if not c.sha:
            rows.append(esc(c.graph) + "\n")
            continue
        refs = "".join(f" <b>[{esc(r)}]</b>" for r in c.refs)
        rows.append(f"{esc(c.graph)}{link(c, esc(c.sha[:7]))}{refs} {esc(c.subject)}  <i>{esc(c.author)}, {esc(c.date)}</i>\n")
    return "<pre>" + "".join(rows) + "</pre>"


def parse_name_status(data):
    """(letter, path, old path or "") for each entry of `git diff -z --name-status`."""
    items = [path_of(x) for x in data.split(b"\0")]
    result, i = [], 0
    while i < len(items) and items[i]:
        letter = items[i][0]
        if letter in "RC" and i + 2 < len(items):
            result.append((letter, items[i + 2], items[i + 1]))
            i += 3
        else:
            result.append((letter, items[i + 1] if i + 1 < len(items) else "", ""))
            i += 2
    return result


def commit_changes(repo, sha, parents):
    """(name-status bytes, patch bytes) of what a commit changed, against its first parent (or nothing, for the first)."""
    if parents:
        names = run(repo, ["diff", "-z", "--name-status", "-M", parents[0], sha])[1]
        patch = run(repo, ["diff", "--no-ext-diff", "--no-textconv", "-M", parents[0], sha])[1]
    else:
        names = run(repo, ["diff-tree", "--root", "--no-commit-id", "-r", "-M", "-z", "--name-status", sha])[1]
        patch = run(repo, ["diff-tree", "--root", "--no-commit-id", "-r", "-M", "-p", "--no-ext-diff", "--no-textconv", sha])[1]
    return names, patch


# ---- Small things ----

def branch_names(repo):
    """(local branches, remote branches) as names."""
    o = out(repo, ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"]) or ""
    local = [r[len("refs/heads/"):] for r in o.split("\n") if r.startswith("refs/heads/")]
    remote = [r[len("refs/remotes/"):] for r in o.split("\n") if r.startswith("refs/remotes/") and not r.endswith("/HEAD")]
    return local, remote


def remotes(repo):
    """{name: url} of the repository's remotes."""
    names = (out(repo, ["remote"]) or "").split("\n")
    return {n: (out(repo, ["remote", "get-url", n]) or "").strip() for n in names if n}


def identity(repo):
    """(name, email) as git has them configured ("" for any not set)."""
    return ((out(repo, ["config", "user.name"]) or "").strip(), (out(repo, ["config", "user.email"]) or "").strip())


def toplevel(path):
    """The root of the work tree `path` is in, or None."""
    if not os.path.isdir(path):
        return None
    o = out(path, ["rev-parse", "--show-toplevel"])
    return o.strip() or None if o is not None else None


def git_dir_file(repo, name):
    """The path of a file inside the repository's git directory (MERGE_HEAD, MERGE_MSG, ...)."""
    o = out(repo, ["rev-parse", "--git-path", name])
    if not o:
        return None
    p = o.strip()
    return p if os.path.isabs(p) else os.path.join(repo, p)


def needs_relay(url):
    """Whether a URL needs the network helper (ssh and the web: not a local path or file:)."""
    return bool(re.match(r"^(ssh|https?|git)://", url)) or bool(re.match(r"^[\w.-]+@[\w.-]+:", url)) or bool(re.match(r"^[\w.-]+:(?!//)", url) and not url.startswith("/"))
