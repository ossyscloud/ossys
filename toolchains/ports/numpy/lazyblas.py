#!/usr/bin/env python3
"""Writes the C of liblazyblas.so, NumPy's BLAS and LAPACK: every routine NumPy calls, each answered by the library's
own loops (lazyloops.c: the small and the simple) or by OpenBLAS, loaded at the first call that needs it.

  lazyblas.py <suffix> <libopenblas.so> <out.c> <module.so>...

NumPy is built to call each routine by its name with <suffix> (cblas_dgemm<suffix>, dgesv<suffix>_: its own
BLAS_SYMBOL_SUFFIX), so no name here is one of OpenBLAS's and nothing that names OpenBLAS itself (SciPy's modules)
ever finds these instead. For each such function a module imports, this writes one of that name and that module's
type which, the first time it is called, looks the real routine up in libopenblas.so (loaded then, once in the
process, by dlopen: the same copy SciPy's modules name as what they need) and from then on calls it through the
pointer it kept. So `import numpy` loads this small library and never OpenBLAS; the first large product of two
matrices does. A routine NAME for which lazyloops.c (beside this file, put into the C whole) has a function own_NAME
calls that first, with its own arguments (a value returned comes through a pointer given first), and goes to OpenBLAS
only when it returns 0: what is answered there, and why, is said in that file. The compiler checks each own_NAME
against the type NumPy calls NAME by, and one that NumPy no longer calls stops the build.

The types are WebAssembly's, read from the modules and the library (wasm-types.py, the openblas recipe's): a call
whose type is not the function's traps, so each stub has exactly the type its caller imports, and calls a pointer of
exactly the type OpenBLAS exports. They may differ in one way only: NumPy declares LAPACK's subroutines as
returning int (f2c's convention, the value never used) where this tree's OpenBLAS has them return nothing
(subroutines.py); the stub then returns 0. Any other difference, a routine OpenBLAS does not have, or two modules
importing one name with two types, stops the build naming it.
"""
import importlib.util
import os
import re
import sys

C = {"i32": "int", "i64": "long long", "f32": "float", "f64": "double"}


def wasm_types():
    here = os.path.dirname(os.path.abspath(__file__))
    spec = importlib.util.spec_from_file_location("wasm_types", os.path.join(here, "..", "openblas", "wasm-types.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def parse(text):
    """"(i32, f64) -> (i32)" as (["i32", "f64"], ["i32"])."""
    m = re.fullmatch(r"\((.*)\) -> \((.*)\)", text)
    return [[t for t in part.split(", ") if t] for part in m.groups()]


def own_names(text):
    """The routines lazyloops.c answers: own_NAME written out, and those its macros of (T, s) make for each letter s."""
    names, lines, i = set(), text.split("\n"), 0
    macros = {}
    while i < len(lines):
        m = re.match(r"#define (\w+)\(T, s\)", lines[i])
        if m:
            body = [lines[i]]
            while lines[i].endswith("\\"):
                i += 1
                body.append(lines[i])
            macros[m.group(1)] = re.findall(r"static int own_(\w*)##s##(\w+)\(", "\n".join(body))
        else:
            names.update(re.findall(r"^static int own_(\w+)\(", lines[i]))
            m = re.match(r"(\w+)\(\w+, (\w)\)$", lines[i])
            if m and m.group(1) in macros:
                names.update(before + m.group(2) + after for before, after in macros[m.group(1)])
        i += 1
    return names


def main():
    if len(sys.argv) < 5:
        raise SystemExit(__doc__)
    suffix, library, out, modules = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
    functions = wasm_types().functions
    _, exported = functions(library)
    wanted, problems = {}, []
    for path in modules:
        imports, exports = functions(path)
        for name, kind in imports.items():
            m = re.fullmatch(rf"(\w+?){re.escape(suffix)}(_?)", name)
            if not m or name in exports:
                continue
            if wanted.setdefault(name, (m.group(1) + m.group(2), kind))[1] != kind:
                problems.append(f"{name}: imported as {wanted[name][1]} and, by {os.path.basename(path)}, as {kind}")
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "lazyloops.c")) as f:
        loops = f.read()
    own, answered = own_names(loops), []
    lines = [
        "// Made by toolchains/ports/numpy/lazyblas.py (OSSys, BSD-3-Clause): NumPy's BLAS and LAPACK, each routine loading",
        "// OpenBLAS (/usr/lib/libopenblas.so) at its first call, but for what its own loops answer (lazyloops.c, below).",
        "// Do not edit: the recipe writes it at every build.",
        "#include <dlfcn.h>",
        "#include <pthread.h>",
        "#include <stdatomic.h>",
        "#include <stdlib.h>",
        "#include <string.h>",
        "#include <unistd.h>",
        "",
        "static void *library;",
        "static pthread_once_t once = PTHREAD_ONCE_INIT;",
        "static void say(const char *a, const char *b) {",
        "  static const char who[] = \"numpy: liblazyblas: \";",
        "  (void)!write(2, who, sizeof who - 1); (void)!write(2, a, strlen(a)); (void)!write(2, b, strlen(b)); (void)!write(2, \"\\n\", 1);",
        "}",
        "static void load(void) {",
        "  library = dlopen(\"libopenblas.so\", RTLD_NOW | RTLD_GLOBAL);",
        "  if (!library) { const char *why = dlerror(); say(\"cannot load libopenblas.so, NumPy's BLAS and LAPACK: \", why ? why : \"no reason given\"); abort(); }",
        "}",
        "// The routine `name` of OpenBLAS: found once for each stub (two threads at once find the same, and either keeps it).",
        "__attribute__((noinline)) static void *bind(_Atomic(void *) *kept, const char *name) {",
        "  pthread_once(&once, load);",
        "  void *f = dlsym(library, name);",
        "  if (!f) { say(\"libopenblas.so has no \", name); abort(); }",
        "  atomic_store_explicit(kept, f, memory_order_release);",
        "  return f;",
        "}",
        "#define REAL(name) ({ void *f_ = atomic_load_explicit(&kept, memory_order_acquire); f_ ? f_ : bind(&kept, name); })",
        "",
        "// ---- lazyloops.c " + "-" * 100,
        loops,
        "// ---- The routines " + "-" * 99,
    ]
    for name in sorted(wanted):
        real, kind = wanted[name]
        if real not in exported:
            problems.append(f"{name}: libopenblas.so has no {real}")
            continue
        params, results = parse(kind)
        real_params, real_results = parse(exported[real])
        adapts = results == ["i32"] and real_results == []
        if params != real_params or (results != real_results and not adapts) or len(results) > 1:
            problems.append(f"{name}: imported as {kind}, and libopenblas.so's {real} is {exported[real]}")
            continue
        ret = C[results[0]] if results else "void"
        real_ret = C[real_results[0]] if real_results else "void"
        takes = ", ".join(f"{C[t]} a{i}" for i, t in enumerate(params)) or "void"
        types = ", ".join(C[t] for t in params) or "void"
        gives = ", ".join(f"a{i}" for i in range(len(params)))
        call = f"(({real_ret} (*)({types}))REAL(\"{real}\"))({gives})"
        body = f"{call}; return 0;" if adapts else f"return {call};" if results else f"{call};"
        first = ""
        if real in own:
            answered.append(real)
            given = bool(results) and not adapts
            lines.append(f"_Static_assert(__builtin_types_compatible_p(__typeof__(own_{real}), int({', '.join(([ret + ' *'] if given else []) + [C[t] for t in params])})), \"own_{real} is not of the type NumPy calls {real} by\");")
            first = f"{ret} r; if (own_{real}(&r, {gives})) return r; " if given else f"if (own_{real}({gives})) return{' 0' if adapts else ''}; "
        lines.append(f"{ret} {name}({takes}) {{ {first}static _Atomic(void *) kept; {body} }}")
    problems += [f"own_{name} (lazyloops.c): NumPy calls no {name}" for name in sorted(own - set(answered))]
    if problems:
        raise SystemExit("lazyblas: NumPy and OpenBLAS do not agree:\n  " + "\n  ".join(problems))
    if not wanted:
        raise SystemExit(f"lazyblas: no module imports a routine named with {suffix}: was NumPy built with -Dblas-symbol-suffix={suffix}?")
    with open(out, "w") as f:
        f.write("\n".join(lines) + "\n")
    print(f"{len(wanted)} routines, {len(answered)} of them with loops of its own")


if __name__ == "__main__":
    main()
