"""multiprocessing.sharedctypes for OSSys.

The standard library keeps a Value or an Array in memory mapped into every process that uses it,
as ctypes objects. OSSys's processes share no memory, so here they live in a region of the buffer
the system shares (ossys.shared.Region), reached through calls; the standard library's
multiprocessing/sharedctypes.py imports this module (toolchains/ports/python/patches.py), so
`multiprocessing.Value`, `Array`, `RawValue` and `RawArray` are these.

What is the same: typecodes ('c', 'u', 'b', 'B', 'h', 'H', 'i', 'I', 'l', 'L', 'q', 'Q', 'f',
'd', and '?') or ctypes types of them where ctypes exists; `.value`; indexing, slicing and `len`
of arrays; `.value` and `.raw` of 'c' arrays; `get_obj()`, `get_lock()`, `acquire()`,
`release()` and `with` on the synchronized wrappers, whose lock is recursive (a SharedLock, held
in a region of its own: one atomic call to take or give it back uncontended; a lock passed in is used as given);
passing to children by fork, forkserver or spawn. What is not: the objects are not ctypes objects
(no `from_buffer`, `addressof`, `byref`, structures or pointers), and an array has no buffer to
lend (numpy copies it: `np.array(a[:])`).
"""

import os
import struct
import threading
import time
from multiprocessing.context import assert_spawning

from .shared import Region

__all__ = ["RawValue", "RawArray", "Value", "Array", "copy", "synchronized"]

# Each typecode: its struct format (little-endian, standard sizes, as wasm32's C has them) and its ctypes name.
_CODES = {
    "c": ("c", "c_char"), "u": ("I", "c_wchar"), "b": ("b", "c_byte"), "B": ("B", "c_ubyte"),
    "h": ("h", "c_short"), "H": ("H", "c_ushort"), "i": ("i", "c_int"), "I": ("I", "c_uint"),
    "l": ("l", "c_long"), "L": ("L", "c_ulong"), "q": ("q", "c_longlong"), "Q": ("Q", "c_ulonglong"),
    "f": ("f", "c_float"), "d": ("d", "c_double"), "?": ("?", "c_bool"),
}
typecode_to_type = {code: code for code in _CODES}


def _typecode(typecode_or_type):
    """A typecode, from a typecode or a simple ctypes type (by its _type_)."""
    code = typecode_or_type if isinstance(typecode_or_type, str) else getattr(typecode_or_type, "_type_", None)
    if not isinstance(code, str) or code not in _CODES:
        raise TypeError(f"OSSys's shared objects hold numbers, characters and booleans only, not {typecode_or_type!r}")
    return code


def _decode(code, raw):
    if code == "c":
        return raw
    (v,) = struct.unpack("<" + _CODES[code][0], raw)
    return chr(v) if code == "u" else v


def _encode(code, v):
    try:
        if code == "c":
            v = bytes([v]) if isinstance(v, int) else v
            if not isinstance(v, bytes) or len(v) != 1:
                raise TypeError("one character must have a bytes object of length 1")
            return v
        if code == "u":
            if not isinstance(v, str) or len(v) != 1:
                raise TypeError("a wide character must be a str of length 1")
            v = ord(v)
        return struct.pack("<" + _CODES[code][0], v)
    except struct.error as e:
        raise TypeError(str(e)) from None


class SharedValue:
    """One number, character or boolean in a shared region (what RawValue gives)."""

    __slots__ = ("_code", "_size", "_region")

    def __init__(self, code, region):
        self._code = code
        self._size = struct.calcsize("<" + _CODES[code][0])
        self._region = region

    @property
    def value(self):
        return _decode(self._code, self._region.read(0, self._size))

    @value.setter
    def value(self, v):
        self._region.write(0, _encode(self._code, v))

    def __reduce__(self):
        return SharedValue, (self._code, self._region)

    def __repr__(self):
        return f"{_CODES[self._code][1]}({self.value!r})"


class SharedArray:
    """An array of numbers, characters or booleans in a shared region (what RawArray gives)."""

    __slots__ = ("_code", "_size", "_length", "_region", "_format")

    def __init__(self, code, length, region):
        self._code = code
        self._format = _CODES[code][0]
        self._size = struct.calcsize("<" + self._format)
        self._length = length
        self._region = region

    def __len__(self):
        return self._length

    def __reduce__(self):
        return SharedArray, (self._code, self._length, self._region)

    def __repr__(self):
        return f"<{_CODES[self._code][1]}_Array_{self._length} in shared memory>"

    def _index(self, i):
        if not isinstance(i, int):
            raise TypeError("indices must be integers")
        if i < 0:
            i += self._length
        if not 0 <= i < self._length:
            raise IndexError("invalid index")
        return i

    def _read(self, start, count):
        raw = self._region.read(start * self._size, count * self._size)
        if self._code == "c":
            return raw
        values = struct.unpack(f"<{count}{self._format}", raw)
        return "".join(map(chr, values)) if self._code == "u" else list(values)

    def _write(self, start, values):
        if self._code == "c":
            raw = bytes(values)
        elif self._code == "u":
            raw = b"".join(_encode("u", v) for v in values)
        else:
            try:
                raw = struct.pack(f"<{len(values)}{self._format}", *values)
            except struct.error as e:
                raise TypeError(str(e)) from None
        self._region.write(start * self._size, raw)

    def __getitem__(self, key):
        if isinstance(key, slice):
            start, stop, step = key.indices(self._length)
            if step == 1:
                return self._read(start, max(0, stop - start))
            picked = range(start, stop, step)
            if not picked:
                return self._read(0, 0)
            low = min(picked[0], picked[-1])
            whole = self._read(low, max(picked[0], picked[-1]) - low + 1)
            items = [whole[i - low] for i in picked]
            return bytes(items) if self._code == "c" else "".join(items) if self._code == "u" else items
        return _decode(self._code, self._region.read(self._index(key) * self._size, self._size))

    def __setitem__(self, key, value):
        if isinstance(key, slice):
            start, stop, step = key.indices(self._length)
            picked = range(start, stop, step)
            values = list(value) if self._code != "c" else list(bytes(value))
            if len(values) != len(picked):
                raise ValueError("Can only assign sequence of same size")
            if step == 1:
                self._write(start, values)
            else:
                for i, v in zip(picked, values):
                    self._write(i, [v])
            return
        self._region.write(self._index(key) * self._size, _encode(self._code, value))

    def __iter__(self):
        return iter(self[:])

    # A 'c' array is a string of bytes: `value` up to its first NUL, `raw` all of it ('u': `value`, a str).
    @property
    def value(self):
        if self._code not in "cu":
            raise AttributeError("only arrays of 'c' or 'u' have a value")
        whole = self[:]
        end = whole.find(b"\0" if self._code == "c" else "\0")
        return whole if end < 0 else whole[:end]

    @value.setter
    def value(self, v):
        if self._code not in "cu":
            raise AttributeError("only arrays of 'c' or 'u' have a value")
        if len(v) > self._length:
            raise ValueError("string too long")
        items = list(v) if self._code == "u" else list(bytes(v))
        self._write(0, items + ([0 if self._code == "c" else "\0"] if len(v) < self._length else []))

    @property
    def raw(self):
        if self._code != "c":
            raise AttributeError("only arrays of 'c' have raw")
        return self[:]

    @raw.setter
    def raw(self, v):
        if self._code != "c":
            raise AttributeError("only arrays of 'c' have raw")
        if len(v) > self._length:
            raise ValueError("byte string too long")
        self._write(0, bytes(v))


def RawValue(typecode_or_type, *args):
    """A number, character or boolean in shared memory, with no lock."""
    code = _typecode(typecode_or_type)
    obj = SharedValue(code, Region(struct.calcsize("<" + _CODES[code][0])))
    if args:
        obj.value = args[0]
    return obj


def RawArray(typecode_or_type, size_or_initializer):
    """An array in shared memory, with no lock: of that size (zeroed), or holding what the sequence holds."""
    code = _typecode(typecode_or_type)
    size = struct.calcsize("<" + _CODES[code][0])
    if isinstance(size_or_initializer, int):
        return SharedArray(code, size_or_initializer, Region(size * size_or_initializer))
    values = size_or_initializer
    obj = SharedArray(code, len(values), Region(size * len(values)))
    obj[:] = values
    return obj


class SharedLock:
    """A recursive lock held in a shared region, as multiprocessing's RLock is used here: taking it free and
    giving it back with nobody waiting are one atomic call each, with no call to the kernel (a named
    semaphore costs two). Words: 0 the state (0 free, 1 held, 2 held with waiters), 4 the holder's pid,
    8 its thread, 12 how many times it holds it. Like the standard library's, a process that ends
    holding it leaves it held. It pickles as its region, so it may be passed anywhere."""

    __slots__ = ("_region", "__weakref__")

    def __init__(self, region=None):
        self._region = region if region is not None else Region(16)

    def __reduce__(self):
        return SharedLock, (self._region,)

    @staticmethod
    def _me():
        return os.getpid(), threading.get_ident() & 0x7FFFFFFF

    def _swap(self, value):
        r, seen = self._region, self._region.load(0)
        while True:
            before = r.cas(0, seen, value)
            if before == seen:
                return before
            seen = before

    def acquire(self, block=True, timeout=None):
        r = self._region
        pid, tid = self._me()
        if r.load(4) == pid and r.load(8) == tid:
            r.store(12, r.load(12) + 1)
            return True
        state = r.cas(0, 0, 1)
        if state != 0:
            if not block:
                return False
            end = None if timeout is None or timeout < 0 else time.monotonic() + timeout
            if state != 2:
                state = self._swap(2)
            while state != 0:
                left = None if end is None else end - time.monotonic()
                if left is not None and left <= 0:
                    return False
                r.wait(0, 2, left)
                state = self._swap(2)
        r.store(4, pid)
        r.store(8, tid)
        r.store(12, 1)
        return True

    def release(self):
        r = self._region
        pid, tid = self._me()
        if r.load(4) != pid or r.load(8) != tid or r.load(12) <= 0:
            raise AssertionError("attempt to release recursive lock not owned by thread")
        depth = r.load(12) - 1
        r.store(12, depth)
        if depth:
            return
        r.store(4, 0)
        r.store(8, 0)
        if r.add(0, -1) != 1:
            r.store(0, 0)
            r.wake(0, 1)

    def __enter__(self):
        return self.acquire()

    def __exit__(self, *args):
        self.release()

    def __repr__(self):
        return f"<SharedLock {'held' if self._region.load(0) else 'free'}>"


def _lock(lock, ctx):
    if lock in (True, None):
        return SharedLock()
    if not hasattr(lock, "acquire"):
        raise AttributeError(f"{lock!r} has no method 'acquire'")
    return lock


def Value(typecode_or_type, *args, lock=True, ctx=None):
    """A number, character or boolean in shared memory, with a lock (none with lock=False)."""
    obj = RawValue(typecode_or_type, *args)
    return obj if lock is False else synchronized(obj, _lock(lock, ctx), ctx=ctx)


def Array(typecode_or_type, size_or_initializer, *, lock=True, ctx=None):
    """An array in shared memory, with a lock (none with lock=False)."""
    obj = RawArray(typecode_or_type, size_or_initializer)
    return obj if lock is False else synchronized(obj, _lock(lock, ctx), ctx=ctx)


def copy(obj):
    """A new raw object holding what `obj` holds."""
    region = Region(obj._region.size)
    region.write(0, obj._region.read())
    return SharedArray(obj._code, obj._length, region) if isinstance(obj, SharedArray) else SharedValue(obj._code, region)


# synchronized and the Synchronized classes below follow CPython's Lib/multiprocessing/sharedctypes.py,
# Copyright (c) Python Software Foundation, under the PSF License Agreement (version 2).
def synchronized(obj, lock=None, ctx=None):
    assert not isinstance(obj, SynchronizedBase), "object already synchronized"
    if isinstance(obj, SharedValue):
        return Synchronized(obj, lock, ctx)
    if isinstance(obj, SharedArray):
        return (SynchronizedString if obj._code == "c" else SynchronizedArray)(obj, lock, ctx)
    raise TypeError(f"OSSys cannot synchronize {type(obj).__name__} objects")


class SynchronizedBase:
    def __init__(self, obj, lock=None, ctx=None):
        self._obj = obj
        self._lock = lock or SharedLock()
        self.acquire = self._lock.acquire
        self.release = self._lock.release

    def __enter__(self):
        return self._lock.__enter__()

    def __exit__(self, *args):
        return self._lock.__exit__(*args)

    def __reduce__(self):
        # (As the standard library's: through inheritance only, that is while a process is being started.)
        assert_spawning(self)
        return synchronized, (self._obj, self._lock)

    def get_obj(self):
        return self._obj

    def get_lock(self):
        return self._lock

    def __repr__(self):
        return f"<{type(self).__name__} wrapper for {self._obj!r}>"


class Synchronized(SynchronizedBase):
    @property
    def value(self):
        with self._lock:
            return self._obj.value

    @value.setter
    def value(self, v):
        with self._lock:
            self._obj.value = v


class SynchronizedArray(SynchronizedBase):
    def __len__(self):
        return len(self._obj)

    def __getitem__(self, i):
        with self._lock:
            return self._obj[i]

    def __setitem__(self, i, value):
        with self._lock:
            self._obj[i] = value


class SynchronizedString(SynchronizedArray):
    @property
    def value(self):
        with self._lock:
            return self._obj.value

    @value.setter
    def value(self, v):
        with self._lock:
            self._obj.value = v

    @property
    def raw(self):
        with self._lock:
            return self._obj.raw

    @raw.setter
    def raw(self, v):
        with self._lock:
            self._obj.raw = v
