"""The notebook's kernel: IPython's InteractiveShell in a process of its own, run by !Notebook (nblib.Kernel).

    /bin/python kernel.py <read fd> <write fd>

It speaks Jupyter's messages without ZeroMQ: each message is one line of JSON,
{"msg_type": ..., "id": ..., "parent": ..., "content": ...}, and `content` is what Jupyter's
messaging specification gives that type. Requests come in on the first descriptor and everything
the kernel says goes out on the second:

    execute_request   -> status busy, execute_input, then any of stream, display_data,
                         update_display_data, execute_result, error, clear_output, input_request,
                         then execute_reply and status idle
    complete_request  -> complete_reply
    inspect_request   -> inspect_reply
    kernel_info_request -> kernel_info_reply
    input_reply          (the answer to an input_request, while a cell waits in input())
    shutdown_request  -> shutdown_reply, and the kernel ends

A cell is interrupted as a terminal's program is, by SIGINT; a kernel is restarted by ending it
and starting another. What programs the cell starts write to the kernel's own standard output goes
down that (a pipe, which the application reads and shows with the cell's output).

Nothing here is the desktop's: the kernel is the user's own Python, with the user's files, as a
Python typed at in the Terminal is. A kernel that speaks the same contents over ZeroMQ (ipykernel)
could stand in its place.
"""

import base64
import builtins
import io
import json
import os
import signal
import sys
import threading
import time

# Figures are shown under their cell unless the notebook chooses otherwise (matplotlib.use, %matplotlib).
os.environ.setdefault("MPLBACKEND", "module://matplotlib_inline.backend_inline")
# (A program a cell starts, a pager, colour: there is no terminal here.)
os.environ.update(TERM="dumb", PAGER="cat", GIT_PAGER="cat", CLICOLOR="1", JPY_PARENT_PID=str(os.getppid()))

from IPython.core.displayhook import DisplayHook  # noqa: E402
from IPython.core.displaypub import DisplayPublisher  # noqa: E402
from IPython.core.interactiveshell import InteractiveShell  # noqa: E402
from traitlets import Type  # noqa: E402

PROTOCOL = "5.4"


class Channel:
    """The two descriptors: a line of JSON each way."""

    def __init__(self, rfd, wfd):
        self.reader = os.fdopen(rfd, "r", encoding="utf-8", newline="\n")
        self.writer = os.fdopen(wfd, "w", encoding="utf-8", newline="\n")
        self.lock = threading.Lock()
        self.parent = None      # the request being answered
        self.count = 0

    def send(self, msg_type, content):
        with self.lock:
            self.count += 1
            line = json.dumps({"msg_type": msg_type, "id": f"k{self.count}", "parent": self.parent, "content": content},
                              ensure_ascii=False, default=repr)
            self.writer.write(line + "\n")
            self.writer.flush()

    def receive(self):
        """The next request, or None when the application has gone."""
        line = self.reader.readline()
        return json.loads(line) if line else None


class Stream(io.TextIOBase):
    """sys.stdout or sys.stderr: what is written goes out as stream messages, whole lines a few times a second at
    most (the rest a fifth of a second later, by flusher), and in the order the two streams were written to."""

    EVERY = 0.1

    def __init__(self, channel, name):
        self.channel, self.name = channel, name
        self.lock = threading.Lock()
        self.held, self.sent = [], 0.0

    encoding = "utf-8"
    errors = "replace"

    def writable(self): return True
    def isatty(self): return False

    def write(self, text):
        if not isinstance(text, str):
            raise TypeError(f"write() argument must be str, not {type(text).__name__}")
        for other in _streams:
            if other is not self:
                other.flush()
        with self.lock:
            self.held.append(text)
        if text.endswith("\n") and time.monotonic() - self.sent >= self.EVERY:
            self.flush()
        return len(text)

    def flush(self):
        with self.lock:
            text, self.held = "".join(self.held), []
            self.sent = time.monotonic()
        if text:
            self.channel.send("stream", {"name": self.name, "text": text})


def drawn(latex):
    """Mathematics in LaTeX as a PNG, drawn by matplotlib's own mathtext (no TeX is run), or None where it cannot
    (no matplotlib, or more than mathtext reads: a matrix, an aligned environment)."""
    try:
        from IPython.lib.latextools import latex_to_png
        text = latex.strip().replace("\\displaystyle", "").strip()
        if text.startswith("$$") and text.endswith("$$"):
            text = text[1:-1]
        return latex_to_png(text, backend="matplotlib", wrap=not text.startswith("$")) if len(text) < 4000 else None
    except Exception:  # noqa: BLE001 (it is shown as text instead)
        return None


def encoded(data):
    """A mime bundle as JSON carries it: bytes (a PNG, a JPEG) in base64. An output that is mathematics and has no
    picture is given one where matplotlib can draw it, since this application's page shows no LaTeX (Jupyter's own
    page still shows the LaTeX, which it ranks first)."""
    data = dict(data or {})
    if isinstance(data.get("text/latex"), str) and not any(mime.startswith("image/") for mime in data):
        picture = drawn(data["text/latex"])
        if picture:
            data["image/png"] = picture
    return {mime: base64.b64encode(value).decode("ascii") if isinstance(value, (bytes, bytearray)) else value
            for mime, value in data.items()}


class Publisher(DisplayPublisher):
    """display(): a display_data message, or update_display_data for a display with an id shown again."""

    def publish(self, data, metadata=None, source=None, *, transient=None, update=False, **kwargs):
        flush()
        self.shell.channel.send("update_display_data" if update else "display_data",
                                {"data": encoded(data), "metadata": metadata or {}, "transient": transient or {}})

    def clear_output(self, wait=False):
        flush()
        self.shell.channel.send("clear_output", {"wait": bool(wait)})


class Hook(DisplayHook):
    """A cell's value: an execute_result message."""

    def start_displayhook(self):
        self.bundle = None

    def write_output_prompt(self):
        pass

    def write_format_data(self, format_dict, md_dict=None):
        self.bundle = (format_dict, md_dict)

    def finish_displayhook(self):
        flush()
        if self.bundle:
            self.shell.channel.send("execute_result", {"execution_count": self.prompt_count, "data": encoded(self.bundle[0]),
                                                       "metadata": self.bundle[1] or {}})
        self.bundle = None


class Shell(InteractiveShell):
    displayhook_class = Type(Hook)
    display_pub_class = Type(Publisher)
    channel = None
    failed = None

    def _showtraceback(self, etype, evalue, stb):
        flush()
        content = {"ename": getattr(etype, "__name__", str(etype)), "evalue": str(evalue), "traceback": list(stb)}
        self.failed = content
        self.channel.send("error", content)

    def enable_gui(self, gui=None):
        # (No event loop of a toolkit to join: figures are pictures under the cell, or ossys.mpl's own windows.)
        if gui not in (None, "inline"):
            raise NotImplementedError(f"There is no '{gui}' here: use %matplotlib inline, or matplotlib.use('module://ossys.mpl') for windows.")

    def ask_exit(self):
        self.leave = True


_streams = []


def flush():
    for stream in _streams:
        stream.flush()


def flusher():
    """What a cell printed without a line's end still shows, a fifth of a second later."""
    while True:
        time.sleep(0.2)
        flush()


def ask(channel, prompt, password=False):
    """input() and getpass(): the application asks the user."""
    flush()
    channel.send("input_request", {"prompt": str(prompt), "password": password})
    while True:
        message = channel.receive()
        if message is None:
            raise EOFError("the notebook has gone")
        if message.get("msg_type") == "input_reply":
            return message["content"].get("value", "")


def info(shell):
    import IPython
    return {"status": "ok", "protocol_version": PROTOCOL, "implementation": "ossys-notebook", "implementation_version": "1",
            "language_info": {"name": "python", "version": sys.version.split()[0], "mimetype": "text/x-python",
                              "codemirror_mode": {"name": "ipython", "version": 3}, "pygments_lexer": "ipython3",
                              "nbconvert_exporter": "python", "file_extension": ".py"},
            "banner": f"Python {sys.version.split()[0]}, IPython {IPython.__version__}"}


def execute(shell, channel, content):
    code = content.get("code", "")
    silent = bool(content.get("silent"))
    channel.send("status", {"execution_state": "busy"})
    shell.failed = None
    if not silent:
        channel.send("execute_input", {"code": code, "execution_count": shell.execution_count})
    reply = {"status": "ok", "user_expressions": {}, "payload": []}
    try:
        result = shell.run_cell(code, store_history=content.get("store_history", not silent), silent=silent)
        if not result.success:
            failed = shell.failed or {"ename": type(result.error_in_exec or result.error_before_exec).__name__,
                                      "evalue": str(result.error_in_exec or result.error_before_exec), "traceback": []}
            reply = {"status": "error", **failed}
    except KeyboardInterrupt:
        # (An interrupt between IPython's own handlers: the cell is over all the same.)
        reply = {"status": "error", "ename": "KeyboardInterrupt", "evalue": "", "traceback": ["KeyboardInterrupt"]}
        channel.send("error", {k: reply[k] for k in ("ename", "evalue", "traceback")})
    flush()
    # (The count the cell ran as: run_cell has moved on by one when it kept history.)
    reply["execution_count"] = shell.execution_count - 1 if content.get("store_history", not silent) else shell.execution_count
    channel.send("execute_reply", reply)
    channel.send("status", {"execution_state": "idle"})


def complete(shell, content):
    code, at = content.get("code", ""), content.get("cursor_pos")
    at = len(code) if at is None else at
    line_start = code.rfind("\n", 0, at) + 1
    line = code[line_start:code.find("\n", at) if "\n" in code[at:] else len(code)]
    text, matches = shell.complete(None, line, at - line_start)
    return {"status": "ok", "matches": matches, "cursor_start": at - len(text), "cursor_end": at, "metadata": {}}


def inspect(shell, content):
    code, at = content.get("code", ""), content.get("cursor_pos", 0)
    from IPython.utils.tokenutil import token_at_cursor
    name = token_at_cursor(code, at)
    try:
        data = shell.object_inspect_mime(name, detail_level=content.get("detail_level", 0))
        return {"status": "ok", "found": True, "data": {"text/plain": data.get("text/plain", "")}, "metadata": {}}
    except KeyError:
        return {"status": "ok", "found": False, "data": {}, "metadata": {}}


def main(rfd, wfd):
    channel = Channel(rfd, wfd)
    sys.stdout, sys.stderr = Stream(channel, "stdout"), Stream(channel, "stderr")
    _streams[:] = [sys.stdout, sys.stderr]
    sys.stdin = open(os.devnull, encoding="utf-8")
    sys.argv = [""]
    threading.Thread(target=flusher, daemon=True).start()
    signal.signal(signal.SIGINT, signal.default_int_handler)

    Shell.channel = channel
    shell = Shell.instance(colors="neutral")
    shell.leave = False
    builtins.input = lambda prompt="": ask(channel, prompt)
    import getpass
    getpass.getpass = lambda prompt="Password: ", stream=None, **_: ask(channel, prompt, password=True)
    # (The directory the notebook is in comes first on the path, as it does for a script.)
    if "" not in sys.path:
        sys.path.insert(0, "")
    channel.send("status", {"execution_state": "starting"})
    channel.send("kernel_info_reply", info(shell))
    channel.send("status", {"execution_state": "idle"})

    answers = {"complete_request": complete, "inspect_request": inspect, "kernel_info_request": lambda s, c: info(s)}
    while not shell.leave:
        try:
            message = channel.receive()
        except KeyboardInterrupt:
            continue        # (interrupted while idle: there was nothing to stop)
        if message is None:
            break
        kind, content = message.get("msg_type"), message.get("content") or {}
        channel.parent = message.get("id")
        try:
            if kind == "execute_request":
                execute(shell, channel, content)
            elif kind in answers:
                channel.send(kind.replace("_request", "_reply"), answers[kind](shell, content))
            elif kind == "shutdown_request":
                channel.send("shutdown_reply", {"status": "ok", "restart": bool(content.get("restart"))})
                break
        except KeyboardInterrupt:
            # (An interrupt that landed outside the cell's own code, while a message was being sent: the cell is over.)
            if kind == "execute_request":
                channel.send("execute_reply", {"status": "error", "ename": "KeyboardInterrupt", "evalue": "", "traceback": [],
                                               "execution_count": shell.execution_count - 1})
            channel.send("status", {"execution_state": "idle"})
        channel.parent = None
    flush()


if __name__ == "__main__":
    main(int(sys.argv[1]), int(sys.argv[2]))
