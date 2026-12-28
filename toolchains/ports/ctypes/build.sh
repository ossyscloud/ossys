#!/usr/bin/env bash
# ctypes for /bin/python: CPython's own _ctypes module (Modules/_ctypes of the Python recipe's source, PSF-2.0),
# built as an extension module the program loads when ctypes is first imported, so that /bin/python itself is the
# program it was and starts as it did, with OSSys's own libffi (toolchains/ports/python-sci/ffi, BSD-3-Clause: types
# and call interfaces in C, the call and a callback's function made by the personality, ossys.ffi_call and
# ossys.ffi_closure). The package ctypes is the standard library's, which the Python recipe installs.
#   /usr/lib/python3.14/lib-dynload/_ctypes.cpython-314.so
# Not there: a variadic callback; a callback called on a thread other than the one that made it (each thread has
# its own function table: docs/ref/languages.md); fork inside a call made through ctypes.
source "$(dirname "$0")/../lib.sh"
name=ctypes
src="$ports/Python-3.14.10"
ffi="$(port python-sci)/ffi"
lib="$out/usr/lib/python3.14/lib-dynload"
module="$lib/_ctypes.cpython-314.so"
[ -f "$src/pyconfig.h" ] || { echo "port: ctypes needs Python's build (toolchains/ports/python/build.sh) first" >&2; exit 1; }
up_to_date "$name" "$ffi/ffi.h" "$ffi/ffi.c" "$ports/.python.built" "$repo/.cache/sysroot-threads/.built-from" && [ -f "$module" ] && exit 0
build="$ports/ctypes-build"
rm -rf "$build"
mkdir -p "$build" "$lib"
cp "$ffi/ffi.h" "$build/"
# (What configure would have found had libffi been there: ffi.h has all three.)
flags=(-pthread -O2 -fPIC -DPy_BUILD_CORE_MODULE -DHAVE_FFI_CLOSURE_ALLOC=1 -DHAVE_FFI_PREP_CIF_VAR=1 -DHAVE_FFI_PREP_CLOSURE_LOC=1
  -I"$build" -I"$src" -I"$src/Include" -I"$src/Include/internal" -I"$src/Modules/_ctypes")
objects=()
for f in _ctypes callbacks callproc stgdict cfield; do
  "$CC" "${flags[@]}" -c "$src/Modules/_ctypes/$f.c" -o "$build/$f.o" 2> "$build/$f.log" || { cat "$build/$f.log" >&2; exit 1; }
  objects+=("$build/$f.o")
done
"$CC" -pthread -O2 -fPIC -Wall -Werror -I"$build" -c "$ffi/ffi.c" -o "$build/ffi.o"
"$CC" -pthread -dynamic -shared "${objects[@]}" "$build/ffi.o" -o "$build/_ctypes.so"
install -m 644 "$build/_ctypes.so" "$module"
mark_built "$name"
echo "port: ctypes for /bin/python ($(stat -c %s "$module") bytes)"
