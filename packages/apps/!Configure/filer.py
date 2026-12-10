"""Asking the Filer, which is the desktop: the run action of each file type and
the sections applications give Configure are its tables, reached as the `filer` command reaches
them, over the local socket "@ossys-filer"."""

import socket


def ask(*words):
    """Does one `filer` command (ask("types"), ask("untype", "txt")). Returns the lines it printed.
    OSError if the Filer is not running or refuses."""
    if any("\t" in w or "\n" in w for w in words):
        raise OSError("a tab or a new line in a filer command")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.connect("\0ossys-filer")
        s.sendall(("\t".join(("-",) + words) + "\n").encode())
        reply = b""
        while piece := s.recv(65536):
            reply += piece
    head, _, rest = reply.decode(errors="replace").partition("\n")
    if head != "ok":
        raise OSError(head.removeprefix("error ") or "the Filer did not answer")
    return rest.splitlines()


def table(what):
    """A table ("types" or "sections") as pairs; empty if the Filer cannot be asked."""
    try:
        return [tuple(line.split("\t", 1)) for line in ask(what) if "\t" in line]
    except OSError:
        return []
