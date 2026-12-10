"""ossys.shared: memory shared between processes, explicitly.

    from ossys.shared import Region
    r = Region(4096)                  # all zero
    if os.fork() == 0:
        r.add(0, 1); r.wake(0); os._exit(0)
    while r.load(0) == 0:
        r.wait(0, 0)

Processes share no memory, so a region is not in the program's memory: it is reached by offsets,
one call per access and none to the kernel. `read` and `write` copy bytes; `load`, `store`, `add`,
`cas`, `wait` and `wake` act on the 32-bit word at an offset that is a multiple of 4. A forked
child has the parent's regions; a region pickles as its token, which `Region.open` takes in any
process while some process still holds the region. It goes when its last holder closes it (or ends).
multiprocessing's Value and Array are built on it (ossys.sharedctypes).
"""

import _ossys

__all__ = ["Region"]


class Region:
    """A region of the shared buffer: `size` bytes, all zero when made."""

    __slots__ = ("_handle", "size", "__weakref__")

    def __init__(self, size):
        if size < 0:
            raise ValueError("a region's size cannot be negative")
        self._handle = _ossys.shared_create(size)
        self.size = size

    @classmethod
    def open(cls, token):
        """The region with this token (FileNotFoundError when no process holds it any more)."""
        self = cls.__new__(cls)
        self._handle = _ossys.shared_open(token)
        self.size = _ossys.shared_size(self._handle)
        return self

    @property
    def token(self):
        """32 hexadecimal digits by which another process opens this region."""
        return _ossys.shared_token(self._handle)

    def __reduce__(self):
        return Region.open, (self.token,)

    def close(self):
        h, self._handle = getattr(self, "_handle", -1), -1
        if h >= 0:
            _ossys.shared_close(h)

    def __del__(self):
        try:
            self.close()
        except OSError:
            pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def __len__(self):
        return self.size

    def __repr__(self):
        return f"<ossys.shared.Region of {self.size} bytes>"

    def read(self, offset=0, length=None):
        """`length` bytes from `offset` (to the end if not given)."""
        if length is None:
            length = self.size - offset
        if offset < 0 or length < 0 or offset + length > self.size:
            raise IndexError("outside the region")
        return _ossys.shared_read(self._handle, offset, length)

    def write(self, offset, data):
        if offset < 0 or offset + len(data) > self.size:
            raise IndexError("outside the region")
        _ossys.shared_write(self._handle, offset, data)

    def _word(self, offset):
        if offset % 4 or offset < 0 or offset + 4 > self.size:
            raise IndexError("a word's offset must be a multiple of 4 inside the region")
        return offset

    def load(self, offset):
        """The 32-bit word at `offset`, signed."""
        return _ossys.shared_load(self._handle, self._word(offset))

    def store(self, offset, value):
        _ossys.shared_store(self._handle, self._word(offset), value)

    def add(self, offset, value):
        """Adds `value` to the word; the word before."""
        return _ossys.shared_add(self._handle, self._word(offset), value)

    def cas(self, offset, expected, value):
        """Puts `value` if the word holds `expected`; the word before."""
        return _ossys.shared_cas(self._handle, self._word(offset), expected, value)

    def wait(self, offset, expected, timeout=None):
        """Waits while the word holds `expected`, up to `timeout` seconds: False if the time ran out."""
        ms = -1 if timeout is None else max(0, int(timeout * 1000))
        return _ossys.shared_wait(self._handle, self._word(offset), expected, ms) != 2

    def wake(self, offset, count=-1):
        """Wakes up to `count` waiters on the word (all if negative): how many were woken."""
        return _ossys.shared_wake(self._handle, self._word(offset), count)
