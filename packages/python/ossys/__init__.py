"""ossys: the system API for Python programs.

    import ossys
    env = ossys.lookup("ossys:system/env@1")
    print(env.get("HOME"))

    fs = ossys.lookup("ossys:fs/fileswitch@0.3")
    with fs.root() as root:
        for entry in root.read_dir():
            print(entry["name"])

`lookup` returns a handle on an interface a loaded module exports. Calling a method on a
handle makes an interface call into the kernel, blocking until it answers. A method declared
in WIT as returning result<T, E> returns T, or raises ossys.Error carrying E. Handles are
closed with close(), or by using them in a `with` block.

The standard os, open() and subprocess work as usual; this package is for what they do not
cover.
"""

from . import _abi
from ._codec import CodecError, Reader, decode, encode

try:
    import _ossys
except ImportError as e:  # not running on OSSys
    raise ImportError("the ossys package only works on OSSys") from e

__all__ = ["lookup", "handle_of", "Handle", "Error", "CallError", "CodecError", "interfaces"]

# (The core interface as the generated bindings have it, so a kernel version bump needs no edit here.)
_CORE = next(name for name in _abi.INTERFACES if name.startswith("ossys:kernel/core@"))
_STATUS = ["ok", "bad-handle", "revoked", "no-such-method", "wrong-type", "bad-message", "too-large", "fault"]


class Error(Exception):
    """An interface method reported a failure: `code` is the error it returned (e.g. "noent")."""

    def __init__(self, code, method=""):
        super().__init__(f"{method}: {code}" if method else str(code))
        self.code = code


class CallError(Exception):
    """A call did not reach its method, or the module failed: `status` says which
    ("revoked", "bad-handle", "fault", ...)."""

    def __init__(self, status, detail=""):
        super().__init__(f"{status}: {detail}" if detail else status)
        self.status = status


def _parse(name):
    """Splits "ns:pkg/iface@1.2" into ("ns:pkg/iface", [1, 2]); the version may be partial or absent."""
    base, _, version = name.partition("@")
    return base, [int(p) for p in version.split(".")] if version else []


def _satisfies(have, want):
    """Whether interface id `have` meets a request for `want` (the same major, and at least the minor and patch asked for, under 1.0 as from it)."""
    hbase, h = _parse(have)
    wbase, w = _parse(want)
    if hbase != wbase:
        return False
    if not w:
        return True
    w = w + [0] * (3 - len(w))
    if h[0] != w[0]:
        return False
    return (h[1], h[2]) >= (w[1], w[2])


def interfaces():
    """The interface ids this version of the package has bindings for."""
    return sorted(_abi.INTERFACES)


def _methods(kind):
    """The methods of an interface ("ns:pkg/iface@x.y.z") or a resource ("...#name")."""
    iface, _, resource = kind.partition("#")
    desc = _abi.INTERFACES.get(iface)
    if desc is None:
        return None
    return desc["resources"].get(resource) if resource else desc["funcs"]


class _Client:
    def __init__(self):
        # The kernel core is handle 0, with fixed method ids in declaration order.
        self.ids = {(_CORE, f[0]): i + 1 for i, f in enumerate(_abi.INTERFACES[_CORE]["funcs"].values())}

    def give(self, value, own):
        if not isinstance(value, Handle) or value._handle is None:
            raise CodecError("expected an open OSSys handle")
        number = value._handle
        if own:
            value._handle = None  # it moves to the receiver
        return number

    def take(self, kind, number):
        return Handle(kind, number)

    def invoke(self, method_id, handle, name, params, result, args):
        if len(args) != len(params):
            raise TypeError(f"{name}() takes {len(params)} arguments, {len(args)} given")
        out = bytearray()
        for t, value in zip(params, args):
            encode(t, value, out, self)
        status, reply = _ossys.call(method_id, handle, bytes(out))
        if status != 0:
            raise CallError(_STATUS[status] if 0 <= status < len(_STATUS) else "fault", reply.decode("utf-8", "replace"))
        if result is None:
            return None
        value = decode(result, Reader(reply), self)
        # A top-level result<T, E> becomes "return T or raise".
        if result[0] == "result":
            if "error" in value:
                raise Error(value["error"], name)
            return value["value"]
        return value

    def bind(self, iface, wit_name):
        key = (iface, wit_name)
        if key not in self.ids:
            name, params, result = _abi.INTERFACES[_CORE]["funcs"]["bind"]
            try:
                self.ids[key] = self.invoke(self.ids[(_CORE, "bind")], 0, name, params, result, [iface, wit_name])
            except Error:
                raise CallError("no-such-method", f"{iface} {wit_name}") from None
        return self.ids[key]


_client = _Client()


class Handle:
    """A handle on an interface or on an object a module created. Its methods are the
    interface's, with underscores for hyphens: descriptor.read-dir is read_dir()."""

    def __init__(self, kind, number):
        self._kind = kind
        self._handle = number

    def __getattr__(self, attr):
        methods = _methods(self._kind) or {}
        if attr not in methods:
            raise AttributeError(f"{self._kind} has no method {attr!r}")
        wit_name, params, result = methods[attr]
        iface, _, resource = self._kind.partition("#")
        bound = f"{resource}.{wit_name}" if resource else wit_name

        def method(*args):
            if self._handle is None:
                raise ValueError("this handle has been closed or given away")
            return _client.invoke(_client.bind(iface, bound), self._handle, attr, params, result, args)

        method.__name__ = attr
        return method

    def __dir__(self):
        return sorted(set(super().__dir__()) | set(_methods(self._kind) or {}))

    def close(self):
        """Closes the handle. Safe to call twice."""
        if self._handle:
            number, self._handle = self._handle, None
            name, params, result = _abi.INTERFACES[_CORE]["funcs"]["close"]
            _client.invoke(_client.ids[(_CORE, "close")], 0, name, params, result, [number])

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def __repr__(self):
        return f"<ossys handle {self._handle} {self._kind}>" if self._handle is not None else f"<ossys handle (closed) {self._kind}>"


def lookup(name):
    """Finds the newest loaded implementation of an interface, e.g. "ossys:fs/fileswitch@0.3",
    and returns a handle on it. Raises LookupError if nothing provides it or it is not allowed."""
    known = sorted((i for i in _abi.INTERFACES if _satisfies(i, name)), key=lambda i: _parse(i)[1], reverse=True)
    if not known:
        raise LookupError(f"no bindings for {name}")
    wit_name, params, result = _abi.INTERFACES[_CORE]["funcs"]["lookup"]
    try:
        service = _client.invoke(_client.ids[(_CORE, "lookup")], 0, wit_name, params, result, [name])
    except Error as e:
        raise LookupError(f"lookup of {name} failed: {e.code}") from None
    return Handle(known[0], service._handle)


def handle_of(file):
    """The handle behind an open file (a file object or a descriptor number), for passing to
    an interface method that takes a descriptor. The file keeps ownership: pass it where the
    interface borrows, and do not close() the result."""
    fd = file if isinstance(file, int) else file.fileno()
    return Handle("ossys:fs/types@0.10.0#descriptor", _ossys.fd_handle(fd))
