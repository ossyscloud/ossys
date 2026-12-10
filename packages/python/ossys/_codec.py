"""The OSSys wire format, in Python. It mirrors packages/abi/src/codec.ts byte for byte:
little-endian, packed, driven by the interface descriptions in _abi.py."""

import struct

_INTS = {
    "u8": "<B", "u16": "<H", "u32": "<I", "u64": "<Q",
    "s8": "<b", "s16": "<h", "s32": "<i", "s64": "<q",
    "f32": "<f", "f64": "<d",
}


class CodecError(Exception):
    """A value does not fit its declared type, or a message is malformed."""


class Reader:
    def __init__(self, data):
        self.data = data
        self.pos = 0

    def take(self, n):
        if self.pos + n > len(self.data):
            raise CodecError("message is truncated")
        chunk = self.data[self.pos:self.pos + n]
        self.pos += n
        return chunk

    def unpack(self, fmt):
        return struct.unpack(fmt, self.take(struct.calcsize(fmt)))[0]

    @property
    def done(self):
        return self.pos == len(self.data)


def encode(t, value, out, handles):
    """Appends `value`, of type `t`, to the bytearray `out`. `handles` turns handle objects into numbers."""
    if isinstance(t, str):
        if t == "bool":
            out.append(1 if value else 0)
        elif t == "string":
            if not isinstance(value, str):
                raise CodecError(f"expected str, got {type(value).__name__}")
            data = value.encode("utf-8")
            out += struct.pack("<I", len(data)) + data
        elif t == "char":
            out += struct.pack("<I", ord(value))
        else:
            try:
                out += struct.pack(_INTS[t], value)
            except struct.error as e:
                raise CodecError(f"expected {t}, got {value!r}") from e
        return
    kind = t[0]
    if kind == "list":
        if t[1] == "u8":
            data = bytes(value)
            out += struct.pack("<I", len(data)) + data
        else:
            out += struct.pack("<I", len(value))
            for item in value:
                encode(t[1], item, out, handles)
    elif kind == "option":
        if value is None:
            out.append(0)
        else:
            out.append(1)
            encode(t[1], value, out, handles)
    elif kind == "result":
        ok = "error" not in value
        out.append(0 if ok else 1)
        inner = t[1] if ok else t[2]
        if inner is not None:
            encode(inner, value["value" if ok else "error"], out, handles)
    elif kind == "tuple":
        if len(value) != len(t[1]):
            raise CodecError(f"expected a tuple of {len(t[1])}")
        for inner, item in zip(t[1], value):
            encode(inner, item, out, handles)
    elif kind == "record":
        for name, inner in t[1]:
            # (An option field may be left out: none. Records grow so in a minor version.)
            encode(inner, value.get(name) if inner[0] == "option" else value[name], out, handles)
    elif kind == "enum":
        try:
            index = t[1].index(value)
        except ValueError:
            raise CodecError(f"{value!r} is not one of {', '.join(t[1])}") from None
        out += struct.pack("<I", index) if len(t[1]) > 256 else bytes([index])
    elif kind == "flags":
        # Either a number, or the names of the flags that are set.
        bits = value if isinstance(value, int) else sum(1 << t[1].index(name) for name in value)
        out += struct.pack("<I", bits)
    elif kind in ("own", "borrow"):
        out += struct.pack("<I", handles.give(value, kind == "own"))
    else:
        raise CodecError(f"unknown type {t!r}")


def decode(t, r, handles):
    """Reads a value of type `t` from the Reader `r`. `handles` turns handle numbers into objects."""
    if isinstance(t, str):
        if t == "bool":
            return r.take(1)[0] != 0
        if t == "string":
            try:
                return r.take(r.unpack("<I")).decode("utf-8")
            except UnicodeDecodeError as e:
                raise CodecError("string is not valid UTF-8") from e
        if t == "char":
            return chr(r.unpack("<I"))
        return r.unpack(_INTS[t])
    kind = t[0]
    if kind == "list":
        n = r.unpack("<I")
        if t[1] == "u8":
            return bytes(r.take(n))
        return [decode(t[1], r, handles) for _ in range(n)]
    if kind == "option":
        return decode(t[1], r, handles) if r.take(1)[0] else None
    if kind == "result":
        ok = r.take(1)[0] == 0
        inner = t[1] if ok else t[2]
        value = decode(inner, r, handles) if inner is not None else None
        return {"value": value} if ok else {"error": value}
    if kind == "tuple":
        return tuple(decode(inner, r, handles) for inner in t[1])
    if kind == "record":
        return {name: decode(inner, r, handles) for name, inner in t[1]}
    if kind == "enum":
        index = r.unpack("<I") if len(t[1]) > 256 else r.take(1)[0]
        if index >= len(t[1]):
            raise CodecError(f"enum case {index} is out of range")
        return t[1][index]
    if kind == "flags":
        return r.unpack("<I")
    if kind in ("own", "borrow"):
        return handles.take(t[1], r.unpack("<I"))
    raise CodecError(f"unknown type {t!r}")
