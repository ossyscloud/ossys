#!/usr/bin/env python3
"""The types of a WebAssembly library's functions, for the checks the openblas and scipy recipes make.

  wasm-types.py exports <library>                 prints "name (params) -> (results)" for each exported function
  wasm-types.py check <library> <module>...       fails, naming each, if a module imports a function the library
                                                  exports with another type
  wasm-types.py f2py <library> <module.c>...      the same for the routines an f2py-generated module calls: it
                                                  reaches them through pointers, which no linker checks, so the
                                                  prototype it declares (`extern void F_FUNC(dgesv,DGESV)(...)`)
                                                  is compared with the library's function

WebAssembly has no unprototyped calls: a function called with a type it does not have is a call that
traps (inside one module, where the linker only warns) or a library that will not load (between two).
C translated from Fortran declares the same routine in many places, and they must all agree.
"""
import sys

VALUE = {0x7F: "i32", 0x7E: "i64", 0x7D: "f32", 0x7C: "f64", 0x7B: "v128", 0x70: "funcref", 0x6F: "externref"}


class Reader:
    def __init__(self, data, at=0):
        self.data, self.at = data, at

    def byte(self):
        self.at += 1
        return self.data[self.at - 1]

    def leb(self):
        value = shift = 0
        while True:
            b = self.byte()
            value |= (b & 0x7F) << shift
            shift += 7
            if not b & 0x80:
                return value

    def name(self):
        n = self.leb()
        self.at += n
        return self.data[self.at - n:self.at].decode()

    def limits(self):
        flags = self.leb()
        self.leb()
        if flags & 1:
            self.leb()


def functions(path):
    """(imports, exports): name to type, for the functions a module imports from "env" and those it exports."""
    data = open(path, "rb").read()
    if data[:4] != b"\0asm":
        raise SystemExit(f"{path}: not WebAssembly")
    r = Reader(data, 8)
    types, imported, defined, imports, exports = [], [], [], {}, {}
    while r.at < len(data):
        section, size = r.byte(), r.leb()
        end = r.at + size
        if section == 1:
            for _ in range(r.leb()):
                if r.byte() != 0x60:
                    raise SystemExit(f"{path}: a type that is not a function's")
                params = [VALUE[r.byte()] for _ in range(r.leb())]
                results = [VALUE[r.byte()] for _ in range(r.leb())]
                types.append(f"({', '.join(params)}) -> ({', '.join(results)})")
        elif section == 2:
            for _ in range(r.leb()):
                module, name, kind = r.name(), r.name(), r.byte()
                if kind == 0:
                    index = r.leb()
                    imported.append(index)
                    if module == "env":
                        imports[name] = types[index]
                elif kind == 1:
                    r.byte()
                    r.limits()
                elif kind == 2:
                    r.limits()
                elif kind == 3:
                    r.byte()
                    r.byte()
                elif kind == 4:
                    r.byte()
                    r.leb()
        elif section == 3:
            defined = [r.leb() for _ in range(r.leb())]
        elif section == 7:
            for _ in range(r.leb()):
                name, kind, index = r.name(), r.byte(), r.leb()
                if kind == 0:
                    exports[name] = types[(imported + defined)[index]]
        r.at = end
    return imports, exports


def c_type(prototype):
    """The WebAssembly type of a C function of f2py's making: `ret`, and its comma-separated parameters."""
    def value(t, result=False):
        t = t.strip()
        if "*" in t or "(" in t:
            return "i32"
        if t in ("float", "double"):
            return {"float": "f32", "double": "f64"}[t]
        if t in ("F_INT", "int", "long", "size_t", "char", "npy_intp", "unsigned", "unsigned int"):
            return "i32"
        if t.startswith("complex_") or t.startswith("npy_c"):
            return None if result else "i32"  # (a structure: by address; as a result, through a first parameter)
        raise SystemExit(f"wasm-types: f2py: a type this does not know: {t!r}")
    ret, params = prototype
    out = [value(t) for t in split_top(params) if t.strip() and t.strip() != "void"]
    if ret.strip() == "void":
        results = []
    else:
        r = value(ret, True)
        results = [r] if r else []
        if r is None:
            out.insert(0, "i32")
    return f"({', '.join(out)}) -> ({', '.join(results)})"


def split_top(text):
    parts, depth, start = [], 0, 0
    for i, c in enumerate(text):
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
        elif c == "," and depth == 0:
            parts.append(text[start:i])
            start = i + 1
    parts.append(text[start:])
    return parts


def f2py_prototypes(path):
    """name_ to (result, parameters) for each `extern <result> F_FUNC(name,NAME)(<parameters>);` of a generated module."""
    import re
    found = {}
    for m in re.finditer(r"^extern (\w[\w ]*?) F_FUNC(?:_US)?\((\w+),\w+\)\s*\((.*)\);\s*$", open(path).read(), re.M):
        found[m.group(2) + "_"] = (m.group(1), m.group(3))
    return found


def main(argv):
    if len(argv) >= 4 and argv[1] == "f2py":
        exports = functions(argv[2])[1]
        wrong = used = 0
        for module in argv[3:]:
            for name, prototype in sorted(f2py_prototypes(module).items()):
                if name in exports:
                    used += 1
                    if exports[name] != c_type(prototype):
                        wrong += 1
                        print(f"{module}: {name} called as {c_type(prototype)}, which {argv[2]} has as {exports[name]}", file=sys.stderr)
        print(f"wasm-types: {used} routines of {len(argv) - 3} f2py modules checked against {argv[2].rsplit('/', 1)[-1]}, {wrong} wrong")
        return 1 if wrong else 0
    if len(argv) == 3 and argv[1] == "exports":
        for name, type_ in sorted(functions(argv[2])[1].items()):
            print(name, type_)
        return 0
    if len(argv) >= 4 and argv[1] == "check":
        exports = functions(argv[2])[1]
        wrong = used = 0
        for module in argv[3:]:
            for name, type_ in sorted(functions(module)[0].items()):
                if name in exports:
                    used += 1
                    if exports[name] != type_:
                        wrong += 1
                        print(f"{module}: {name} imported as {type_}, which {argv[2]} exports as {exports[name]}", file=sys.stderr)
        print(f"wasm-types: {used} imports of {len(argv) - 3} modules checked against {argv[2].rsplit('/', 1)[-1]}, {wrong} wrong")
        return 1 if wrong else 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
