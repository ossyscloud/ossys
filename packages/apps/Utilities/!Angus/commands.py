"""The shell commands Angus runs, once the user has said so (ADR 0171).

  look         whether a folder may be given to a command at all, and how much is in it
  confined     runs a command held by the kernel to one folder of the user's, with no network, window or key
  free         runs one that is not: only where the user turned confinement off, and always asked about
  Before       a folder as it was, copied before a command may change it; `after` says what changed, for changes.Kept

A command that should be confined and cannot be is not run. /usr/libexec/angus-command is what confines it: its
personality (/usr/lib/personalities/angus-command.json) says `always`, so no option of the user's or a program's undoes it,
and it looks for itself, before anything of the model's runs, that it is held.
"""

import atexit
import hashlib
import os
import re
import secrets
import shutil
import signal
import stat
import subprocess
import threading
import time

import actions as x     # (nothing of it is used before both are there)

STARTER = "/usr/libexec/angus-command"
COMMAND_MOST = 4_000        # characters of a command
OUTPUT_MOST = 12_000        # characters of what it prints that the model is given: the beginning, and more of the end
HEAD = 3_000
SECONDS = 300               # it may take
LOOK_MOST = 20_000          # names in a folder that are looked at
COPY_FILES, COPY_BYTES = 2_000, 50_000_000      # of a folder that is copied, so that a change can be put back
# (A name and a password in the address of a repository's server, or a token sent to it.)
PASSWORD = re.compile(rb"https?://[^/\s]+@|extraheader|_authToken", re.I)


# ---- The folder ----

def look(folder):
    """How many files are in a folder and below it, and their bytes. Raises Refused if a command may not be given it."""
    x.plain(folder)
    if not folder.startswith("/home/"):
        raise x.Refused("Angus gives a command one folder inside your home folder, and never the home folder itself. To run a file that is in it, try_program does, with the file's whole path in `files` and the command in `run`.")
    if not os.path.isdir(folder):
        raise x.Refused("It is not a folder.")
    names = files = size = 0

    def wrong(e):
        raise e
    try:
        for d, dirs, here in os.walk(folder, onerror=wrong):
            for n in dirs + here:
                path = os.path.join(d, n)
                names += 1
                if names > LOOK_MOST:
                    raise x.Refused("There is too much in this folder to look through for keys and passwords first. Name a smaller one in it.")
                if why := x.secret(path):
                    raise x.Refused(f"Not with this folder: Angus's commands are never given {path}, since {why}.")
            for n in here:
                path = os.path.join(d, n)
                st = os.lstat(path)
                files, size = files + 1, size + (st.st_size if stat.S_ISREG(st.st_mode) else 0)
                if n in ("config", ".gitconfig", ".yarnrc", ".yarnrc.yml") and stat.S_ISREG(st.st_mode) and st.st_size < 1_000_000:
                    with open(path, "rb") as f:
                        if PASSWORD.search(f.read()):
                            raise x.Refused(f"Not with this folder: there seems to be a password in {path}.")
    except OSError as e:
        raise x.unread(e) from None
    return files, size


def may_copy(files, size):
    """Whether a folder is small enough for a copy of it to be made first."""
    try:
        v = os.statvfs("/tmp")
        room = v.f_bavail * v.f_frsize
    except OSError:
        room = 0
    return files <= COPY_FILES and size <= min(COPY_BYTES, room // 2)


def is_now(path):
    """What is at a path: ["file", mode, digest], ["link", where to], ["folder"], ["other"], or None.
    (OSSys does not say where a link leads that a confined program made, as a command of Angus's is: ADR 0180. It is ["link", None, and what tells it from another].)"""
    try:
        st = os.lstat(path)
        if stat.S_ISLNK(st.st_mode):
            try:
                return ["link", os.readlink(path)]
            except PermissionError:
                return ["link", None, st.st_ino, st.st_mtime_ns]
        if stat.S_ISDIR(st.st_mode):
            return ["folder"]
        if not stat.S_ISREG(st.st_mode):
            return ["other"]
        with open(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb") as f:
            return ["file", stat.S_IMODE(st.st_mode), hashlib.file_digest(f, "sha256").hexdigest()]
    except (FileNotFoundError, NotADirectoryError):
        return None


def all_in(folder):
    """{path within it: what is there}"""
    found = {}

    def wrong(e):
        raise e
    for d, dirs, here in os.walk(folder, onerror=wrong):
        for n in dirs + here:
            path = os.path.join(d, n)
            found[os.path.relpath(path, folder)] = is_now(path)
    return found


class Before:
    """A folder as it was before a command that may change it, with a copy of its files in memory until the command has ended
    (in /tmp/.ossys, which confined programs do not have: too large for /run). Raises Refused if it cannot be copied: then the command is not run."""

    def __init__(self, folder):
        self.folder, self.where = folder, f"/tmp/.ossys/angus-before-{secrets.token_hex(8)}"
        self.was, self.copies = {}, {}
        try:
            os.makedirs(os.path.dirname(self.where), 0o700, exist_ok=True)
            os.mkdir(self.where, 0o700)
            self.was = all_in(folder)
            for n, (path, was) in enumerate(self.was.items()):
                if was and was[0] == "file":
                    copy = os.path.join(self.where, str(n))
                    shutil.copyfile(os.path.join(folder, path), copy)
                    if is_now(copy)[2] != was[2]:
                        raise OSError(5, "a file changed while it was copied")
                    self.copies[path] = copy
        except (OSError, TypeError) as e:
            self.gone()
            raise x.Refused(f"The folder could not be copied first ({getattr(e, 'strerror', None) or e}), so the command was not run.") from None

    def after(self):
        """[[path, what was there, what is there now]] for all that is not as it was. Raises OSError."""
        now = all_in(self.folder)
        return [[p, self.was.get(p), now.get(p)] for p in sorted({*self.was, *now}) if self.was.get(p) != now.get(p)]

    def old(self, path):
        with open(self.copies[path], "rb") as f:
            return f.read()

    def gone(self):
        shutil.rmtree(self.where, ignore_errors=True)


# ---- Running one ----

class Output:
    """What a command prints, as it comes: the beginning and the end are kept, and what is between them only counted."""

    def __init__(self):
        self.first, self.head, self.tail, self.count = b"", b"", b"", 0

    def add(self, data, marked):
        if marked and not self.first:
            self.first, data = data[:1], data[1:]
        self.count += len(data)
        room = 4 * HEAD - len(self.head)
        self.head += data[:room]
        self.tail = (self.tail + data[room:])[-4 * OUTPUT_MOST:]

    def text(self):
        """(What the model is given of it, whether that is all.)"""
        whole = self.count == len(self.head) + len(self.tail)
        head, tail = self.head.decode("utf-8", "replace"), self.tail.decode("utf-8", "replace")
        if whole:
            both = x.clean((self.head + self.tail).decode("utf-8", "replace"))
            if len(both) <= OUTPUT_MOST:
                return both, True
            head, tail = both, both
        return f"{x.clean(head)[:HEAD]}\n[... what came between is left out: {self.count:,} bytes were printed in all ...]\n{x.clean(tail)[-(OUTPUT_MOST - HEAD):]}", False


_running = set()     # what ends each command that runs now


@atexit.register
def end_all():
    for end in list(_running):
        end()


def watch(end, wait, read, stopped, marked=False, out=None, seconds=None):
    """Reads and waits for a command: (Output, or the `out` given; its status; why it was ended: "", "stopped" or "time"). `end` ends all of it."""
    out, over, why, status = out or Output(), threading.Event(), "", []

    def reading():
        try:
            while data := read():
                out.add(data, marked)
        except Exception:  # (the pipe is gone: so is the command)
            pass

    def waiting():
        try:
            status.append(wait())
        except Exception:
            pass
        over.set()
    reader = threading.Thread(target=reading, daemon=True)
    _running.add(end)
    try:
        reader.start()
        threading.Thread(target=waiting, daemon=True).start()
        until = time.monotonic() + (seconds or SECONDS)
        while not over.wait(0.05):
            if stopped() or time.monotonic() > until:
                why = "stopped" if stopped() else "time"
                break
    finally:
        # (Always: what it left behind, in the background or in a session of its own, does not outlive it.)
        end()
        _running.discard(end)
    over.wait(5)
    reader.join(2)
    return out, status[0] if status else None, why


LENT = "/tmp/.ossys/lent"       # where no confined program sees anything but what it was itself lent there (FileSwitch, ADR 0185)


def place():
    """A new folder, empty, that only the confined programs it is lent to will see. Raises OSError."""
    os.makedirs(LENT, 0o700, exist_ok=True)
    where = f"{LENT}/angus-{secrets.token_hex(8)}"
    os.mkdir(where, 0o700)
    return where


def hold(starter, args, lent, env, cannot, apart=False):
    """Starts one of OSSys's own starters, which the kernel confines whoever runs it, with folders lent to it, [(folder, whether it may write there)].
    (what waits for it, what ends all of it, its output, its errors where they are `apart`). Raises Refused, `cannot` with why in it: nothing was run."""
    import ossys
    try:
        ours = os.path.realpath(starter) == starter and os.stat(starter).st_dev == os.stat("/").st_dev
    except OSError:
        ours = False
    if not ours or any(m == t or m.startswith(t + "/") for m in x.mounts() for t in ("/usr", "/bin")):
        raise x.Refused(cannot.format(": what does it is not the system's own"))
    try:
        kernel, personalities = ossys.lookup("ossys:kernel/process@0.4"), ossys.lookup("ossys:system/personalities@0.4")
        (r, w), (nothing, n), (errors, e) = kernel.pipe(), kernel.pipe(), kernel.pipe()
        n.close()
        if not apart:
            errors.close()
        child = kernel.start(starter, [os.path.basename(starter), *args], env, "/", [nothing, w, e], [{"name": "lent", "dir": personalities.lend(d, may)} for d, may in lent], {"new_session"})
        pid = child.pid()
    except (OSError, LookupError, ossys.Error, ossys.CallError) as e:
        raise x.Refused(cannot.format(f" ({getattr(e, 'code', None) or getattr(e, 'strerror', None) or type(e).__name__})")) from None

    def end():
        try:
            personalities.end_tree(pid)
        except (ossys.Error, ossys.CallError):
            pass     # (nothing of it is left)
    return child.wait, end, r, errors if apart else None


TRY_SECONDS = (180, 30)     # a program may take to be built, and to run


def tried(files, build, run, given, stopped, begun):
    """Builds and runs a program to test it, in a new folder that holds only `files`, {name: bytes}, confined as any command is. `build`, `run`: commands ("": none);
    `given`: what it reads as its input. `begun(what)` is told "Building" and "Running". [("build" or "run", Output, status, why, seconds)]: no run after a
    build that failed. Raises Refused: nothing was run."""
    own, out = "", []
    try:
        own = place()
        for name, data in files.items():
            path = os.path.join(own, name)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as f:
                f.write(data)
        typed = f"{own}/.angus-input"
        with open(typed, "w", encoding="utf-8") as f:
            f.write(given)
        for what, command, seconds in (("build", build, TRY_SECONDS[0]), ("run", run, TRY_SECONDS[1])):
            if not command:
                continue
            begun("Building" if what == "build" else "Running")
            at = time.monotonic()
            # (On lines of their own, so that no comment or here-document at a command's end takes the rest.)
            done = confined(f"exec < {typed}\n{command}" if what == "run" else command, "none", False, stopped, own, seconds)
            out.append((what, *done, time.monotonic() - at))
            if not worked(*done[1:]):
                break
        return out
    except OSError as e:
        raise x.Refused(f"The program could not be copied to be tried ({e.strerror or type(e).__name__}).") from None
    finally:
        if own:
            shutil.rmtree(own, ignore_errors=True)


def worked(status, why):
    return not why and bool(status) and not status["code"] and not status["signal"]


def ending(status, why, seconds):
    """How a command ended, in words."""
    return "stopped by the user" if why == "stopped" else f"ended after {seconds} seconds, as long as it may take" if why else \
        "ended" if not status else f"ended by signal {status['signal']}" if status["signal"] else f"status {status['code']}"


def confined(command, folder, writing, stopped, place_of=None, seconds=None):
    """Runs a command confined: what `watch` gives. `folder`: "none", or one that has been looked at. `place_of`: a scratch folder that is the
    caller's, to be kept (None: one for this command alone). Raises Refused: nothing was run."""
    cannot, own = "Commands cannot be confined here{}, so it was not run.", place_of or ""
    try:
        own = own or place()
        env = [("PATH", "/bin:/usr/bin"), ("HOME", own), ("TMPDIR", own), ("USER", "user"), ("LANG", "C.UTF-8"), ("TERM", "dumb"), ("PAGER", "cat"), ("GIT_PAGER", "cat"),
               ("GIT_TERMINAL_PROMPT", "0"), ("PYTHONDONTWRITEBYTECODE", "1")]
        wait, end, r, _ = hold(STARTER, [own if folder == "none" else folder, command], [(own, True), *([] if folder == "none" else [(folder, writing)])], env, cannot)
        out, status, why = watch(end, wait, lambda: r.read(65536), stopped, marked=True, seconds=seconds)
        r.close()
    except OSError as e:
        raise x.Refused(cannot.format(f" ({e.strerror or type(e).__name__})")) from None
    finally:
        if own and not place_of:
            shutil.rmtree(own, ignore_errors=True)
    if out.first != b"+" and not why:
        raise x.Refused(cannot.format(f" ({out.text()[0][:200] or 'it did not start'})"))
    return out, status, why


def free(command, folder, stopped):
    """Runs a command that is not confined, in a session of its own, which ends with it."""
    env = {k: v for k, v in os.environ.items() if not k.startswith("PYTHON") and k not in ("OSSYS_STARTED_AS", "APP")}
    p = subprocess.Popen(["/bin/bash", "--noprofile", "--norc", "-c", command], cwd=folder, env={**env, "TERM": "dumb", "PAGER": "cat", "GIT_PAGER": "cat", "GIT_TERMINAL_PROMPT": "0"},
                         stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)

    def end():
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass

    def wait():
        code = p.wait()
        return {"code": max(code, 0), "signal": max(-code, 0)}
    return watch(end, wait, lambda: os.read(p.stdout.fileno(), 65536), stopped)
