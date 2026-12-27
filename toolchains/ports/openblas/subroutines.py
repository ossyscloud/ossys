#!/usr/bin/env python3
"""subroutines.py <OpenBLAS source>: makes every Fortran SUBROUTINE in OpenBLAS's C a function returning void.

Most of its LAPACK in C (lapack-netlib/SRC and INSTALL, translated from Fortran) already is, but some fifty
routines are still defined, and many more declared by their callers, as returning int, f2c's old
habit, and OpenBLAS's own LAPACK in interface/lapack (LU, Cholesky, the triangular solves) returns
int too. A machine with registers does not mind. In WebAssembly a call with the wrong type traps, and
a library whose import has the wrong type does not load: SciPy declares them all void, as Fortran has
them.

xerbla_ is left as OpenBLAS defines it (int, with the name's length); a caller that declared it
without the length is given it.
"""
import glob
import os
import re
import sys

src = sys.argv[1]
changed = {"definitions": 0, "declarations": 0, "of OpenBLAS's own": 0, "xerbla calls": 0}


def split_top(text):
    """Splits at the commas outside parentheses."""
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


def define_void(path):
    """The definitions: `/* Subroutine */ int name_(...) { ... return 0; ... } /* name_ */`. Returns the file's subroutines."""
    s = open(path, encoding="latin-1").read()
    out, at = [], 0
    for m in re.finditer(r"^/\* Subroutine \*/ int (\w+)\(", s, re.M):
        close = s.find("} /* %s */" % m.group(1), m.end())
        if close < 0:
            close = s.index("\n}", m.end())
        out.append(s[at:m.start()] + "/* Subroutine */ void " + re.sub(r"\breturn 0;", "return;", s[m.start(1):close]))
        changed["definitions"] += 1
        at = close
    if out:
        s = "".join(out) + s[at:]
        open(path, "w", encoding="latin-1").write(s)
    return set(re.findall(r"^/\* Subroutine \*/ void (\w+)\(", s, re.M))


def declare_void(path, subroutines):
    """The declarations in the callers: `extern [/* Subroutine */] int a_(...), b_(...);`."""
    s = open(path, encoding="latin-1").read()
    out, at, short_xerbla = [], 0, False
    for m in re.finditer(r"\bextern (/\* Subroutine \*/ )?int ", s):
        if m.start() < at:
            continue
        end = s.index(";", m.end())
        void, other, short = [], [], False
        for d in split_top(s[m.end():end]):
            name = re.match(r"\s*(\w+)", d).group(1)
            if name == "xerbla_" and "ftnlen" not in d:
                short, d = True, " xerbla_(char *, integer *, ftnlen)"
            # (One marked as a subroutine is one; an unmarked `extern int` is one if it is defined as one.)
            (void if name in subroutines or (m.group(1) and name != "xerbla_") else other).append(d)
        if not void and not short:
            continue
        short_xerbla = short_xerbla or short
        statements = []
        if void:
            statements.append("extern /* Subroutine */ void " + ",".join(void).lstrip() + ";")
            changed["declarations"] += 1
        if other:
            statements.append("extern int " + ",".join(other).lstrip() + ";")
        out.append(s[at:m.start()] + "\n    ".join(statements))
        at = end + 1
    if not out:
        return
    s = "".join(out) + s[at:]
    if short_xerbla:
        def with_length(m):
            changed["xerbla calls"] += 1
            return "%s, (ftnlen)%d)" % (m.group(0)[:-1], len(m.group(1)))
        s = re.sub(r'xerbla_\("([^"]*)", &\w+\)', with_length, s)
    open(path, "w", encoding="latin-1").write(s)


# OpenBLAS's own LAPACK: one NAME a file, compiled once for each precision.
routines = set()
for path in sorted(glob.glob(os.path.join(src, "interface", "lapack", "*.c"))):
    s = open(path).read()
    if not re.search(r"^int NAME\(", s, re.M):
        continue
    s = re.sub(r"^int NAME\(", "void NAME(", s, flags=re.M)
    s = re.sub(r"\breturn 0;", "return;", s)
    open(path, "w").write(s)
    routines.add(re.sub(r"^z", "", os.path.basename(path)[:-2]))
    changed["of OpenBLAS's own"] += 1
# ... and where the rest of OpenBLAS declares them.
for header in ("common_interface.h", "common_lapack.h"):
    path = os.path.join(src, header)
    s = open(path).read()
    s, n = re.subn(r"^(int|blasint)(\s+BLASFUNC\([sdqcxz](?:%s)\)\s*\()" % "|".join(sorted(routines)), r"void\2", s, flags=re.M)
    changed["declarations"] += n
    open(path, "w").write(s)

# The translated LAPACK: its definitions, then every caller's declarations of those and of OpenBLAS's own.
translated = sorted(glob.glob(os.path.join(src, "lapack-netlib", "SRC", "**", "*.c"), recursive=True) + glob.glob(os.path.join(src, "lapack-netlib", "INSTALL", "*.c")))
subroutines = {p + r + "_" for r in routines for p in "sdcz"}
for path in translated:
    subroutines |= define_void(path)
for path in translated:
    declare_void(path, subroutines)
print("subroutines.py: " + ", ".join("%d %s" % (n, what) for what, n in changed.items()))
