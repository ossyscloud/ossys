#!/usr/bin/env bash
# NumPy, built from source for /bin/python (the threaded default; ADR 0041's note of 22 Dec 2026),
# installed in /usr/lib/python3.14/site-packages/numpy. BSD-3-Clause (its LICENSE.txt, with those of
# what it bundles, is shipped in its dist-info directory). Its extension modules are libraries built
# with `ossys-cc -dynamic -pthread -shared` and `ossys-c++` (its C++ parts, some with exceptions, name
# /usr/lib/libc++.so as what they need), as any extension module for /bin/python is.
#
# A cross build with NumPy's own Meson (its vendored copy), driven directly, without meson-python or
# pip, with the stand-ins of xenv.sh (the target's Python, Cython, the compilers). No SIMD
# (WebAssembly's is not among NumPy's targets), no Highway, no x86-simd-sort, long double as IEEE quad
# (clang's on wasm32). Its modules are compiled to .pyc as the standard library is (unchecked-hash).
# Its tests and typing stubs are not shipped.
#
# Its BLAS and LAPACK are OpenBLAS's (the openblas recipe, which this runs: the library SciPy's modules
# name), reached through a library of this recipe's own, /usr/lib/liblazyblas.so (BSD-3-Clause), so
# that `import numpy` does not load OpenBLAS's 13 MB: NumPy is built to call each routine by its name
# with _np in it (cblas_dgemm_np, dgesv_np_: its own -Dblas-symbol-suffix), and liblazyblas.so, which
# NumPy's modules name as what they need, has exactly those, each loading libopenblas.so at its first
# call (dlopen: once in a process, the copy SciPy uses) and calling the routine from then on.
# What OpenBLAS does no faster than a plain loop the library answers itself, with NumPy's own results
# bit for bit (lazyloops.c, beside this, which says what and why): products of vectors and of a
# matrix by a vector at any size, products of small matrices and dgesv of a small one, so that a
# program which only draws a figure (matplotlib's 3 by 3 transforms) never loads OpenBLAS.
# lazyblas.py (beside this) writes it after NumPy is built, from what the modules import and what
# OpenBLAS exports, and stops the build where the two do not agree. (NumPy declares LAPACK's
# subroutines as returning int and never reads it; this tree's OpenBLAS has them return nothing, and
# in WebAssembly the two could not be linked directly: the stubs return 0.)
# One change to NumPy's source for it: `import numpy` ended with a dot product of two float32s
# (numpy/__init__.py's _sanity_check, "to catch a wrong BLAS ABI early"), the one BLAS call of an
# import, which would load OpenBLAS there after all. It is not called: the ABI is checked when the
# library is made.
#
# Python's recipe empties /usr/lib/python3.14 when it builds: the build is kept in
# .cache/ports/numpy-stage and copied in at every run.
source "$(dirname "$0")/../lib.sh"

version=2.5.5
sha256=5cddc243c75114ba845f01b1f87aca1572dbf7b6c2d88636ed3e1d2bccd7f1bf
cython_version=3.3.2
cython_sha256=e789d9fd939b74fb8c572fc2b689e3b14bd141ba95243693a546064c8179a1d3

export OSSYS_CC_THREADS=1
build_python="$ports/python-host-3.14.10/bin/python3.14"
stage="$ports/numpy-stage"
site="$out/usr/lib/python3.14/site-packages"
[ -f "$repo/.cache/sysroot-threads/lib/shared/libc++.so" ] || "$(port libcxx)/build.sh"
"$(port openblas)/build.sh"
openblas="$ports/openblas-stage"
suffix=_np

install_stage() {
  mkdir -p "$site"
  rm -rf "$site/numpy" "$site"/numpy-*.dist-info
  cp -a "$stage/numpy" "$stage/numpy-$version.dist-info" "$site/"
  mkdir -p "$out/usr/lib"
  cp "$stage/lib/liblazyblas.so" "$out/usr/lib/liblazyblas.so"
}
up_to_date numpy "$(port numpy)/xenv.sh" "$(port numpy)/lazyblas.py" "$(port numpy)/lazyloops.c" "$(port openblas)/wasm-types.py" "$ports/.openblas.built" "$ports/.python.built" "$ports/.libcxx-threads.built" || true
if [ "$(cat "$ports/.numpy.built" 2>/dev/null)" = "$want" ] && [ -d "$stage/numpy" ] && [ -f "$stage/lib/liblazyblas.so" ]; then install_stage; exit 0; fi

src="$(fetch "https://files.pythonhosted.org/packages/4e/3a/8770c288c47f0b5c2a786d3c20e79f66fd245f2d42cd232d7cd5e00e83e5/numpy-$version.tar.gz" "$sha256")"
cython="$(fetch "https://files.pythonhosted.org/packages/98/de/dff7f5fcfd06a947b16bbd66568e3e8f291cd9a17c35fd04b43b5a7ad3bf/cython-$cython_version.tar.gz" "$cython_sha256")"

# (The one BLAS call of `import numpy`: see above.)
sed -i 's/^    _sanity_check()$/    # (OSSys: _sanity_check is not called. Its dot product would load OpenBLAS at import; the recipe checks the BLAS ABI.)/' "$src/numpy/__init__.py"
grep -q '^    # (OSSys: _sanity_check is not called\.' "$src/numpy/__init__.py" || { echo "port: numpy: numpy/__init__.py has changed: its call of _sanity_check was not found" >&2; exit 1; }

# ---- The stand-ins: the target's Python, as Meson asks it, Cython, and the compilers (xenv.sh) ------
xenv="$ports/numpy-xenv"
source "$(port numpy)/xenv.sh"
make_xenv "$xenv" "$cython"

# ---- Its BLAS and LAPACK: liblazyblas.so, empty until NumPy's modules say what they call --------------
# (Under a name of its own in pkg-config: for "openblas" this Meson links a program against it as a test.)
lazy="$src/lazyblas"
mkdir -p "$lazy"
echo 'void ossys_lazyblas_empty(void) {}' > "$lazy/empty.c"
"$CC" -pthread -dynamic -shared -fPIC -O2 -o "$lazy/liblazyblas.so" "$lazy/empty.c"
printf 'Name: ossys-lazyblas\nDescription: OpenBLAS for NumPy, loaded at the first call\nVersion: 1\nCflags:\nLibs: %s\n' "$lazy/liblazyblas.so" > "$xenv/pkgconfig/ossys-lazyblas.pc"

# ---- Configure, build, install ---------------------------------------------------------------------
build="$src/build-ossys"
cd "$src"
quietly "$build.setup.log" python3 vendored-meson/meson/meson.py setup "$build" --cross-file "$xenv/cross.ini" --native-file "$xenv/native.ini" \
  --prefix=/usr --buildtype=release -Db_ndebug=if-release -Dpython.install_env=auto \
  -Dblas=ossys-lazyblas -Dlapack=ossys-lazyblas -Dblas-symbol-suffix="$suffix" -Dallow-noblas=false -Ddisable-optimization=true -Ddisable-highway=true \
  -Ddisable-intel-sort=true -Ddisable-svml=true -Dcpu-baseline=none -Dcpu-dispatch=none
quietly "$build.log" ninja -C "$build" -j"${OSSYS_NUMPY_JOBS:-$(nproc)}"
# The library itself, now that the modules say which routines they call and with what types; then every function a
# module takes from it has there the type the module gives it (and lazyblas.py has left none out).
find "$build/numpy" -name '*.so' -print0 | xargs -0 python3 -I "$(port numpy)/lazyblas.py" "$suffix" "$openblas/lib/libopenblas.so" "$lazy/lazyblas.c" > "$lazy/routines"
"$CC" -pthread -dynamic -shared -fPIC -O2 -o "$lazy/liblazyblas.so" -Wl,--fatal-warnings "$lazy/lazyblas.c"
find "$build/numpy" -name '*.so' -print0 | xargs -0 python3 -I "$(port openblas)/wasm-types.py" check "$lazy/liblazyblas.so"
rm -rf "$stage" "$build/root"
quietly "$build.install.log" python3 vendored-meson/meson/meson.py install -C "$build" --destdir "$build/root" --tags runtime,python-runtime
installed="$(find "$build/root" -type d -name numpy -path '*site-packages/numpy' | head -1)"
[ -n "$installed" ] || { echo "port: numpy: nothing installed in $build/root" >&2; exit 1; }
mkdir -p "$stage/lib"
cp -a "$installed" "$stage/numpy"
cp "$lazy/liblazyblas.so" "$stage/lib/liblazyblas.so"
# (Its own tests, and the typing stubs, are of no use on the system.)
find "$stage/numpy" -depth -type d -name tests -exec rm -rf {} +
find "$stage/numpy" -name '*.pyi' -delete
# What importlib.metadata and pip read, and the licences.
dist="$stage/numpy-$version.dist-info"
mkdir -p "$dist"
cp PKG-INFO "$dist/METADATA"
echo ossys > "$dist/INSTALLER"
echo numpy > "$dist/top_level.txt"
cp LICENSE.txt "$dist/"
cat > "$dist/SOURCE" <<EOF
NumPy $version, built from its release
  https://files.pythonhosted.org/packages/4e/3a/8770c288c47f0b5c2a786d3c20e79f66fd245f2d42cd232d7cd5e00e83e5/numpy-$version.tar.gz
  sha256 $sha256
by OSSys's recipe toolchains/ports/numpy/build.sh (in /usr/share/doc/ossys-source), with
Cython $cython_version ($cython_sha256). Its tests and .pyi files are left out. Changed by the recipe:
numpy/__init__.py does not call its _sanity_check (a dot product at every import, to catch a wrong BLAS ABI).
Its BLAS and LAPACK are OpenBLAS's (/usr/lib/libopenblas.so, /usr/share/doc/openblas), called through
/usr/lib/liblazyblas.so ($(cat "$lazy/routines"), each named with $suffix and loading OpenBLAS at the
first call it does not answer itself): OSSys's own, BSD-3-Clause, written by lazyblas.py (here) from
lazyloops.c (here) as lazyblas.c (here).
EOF
install -m 644 "$(port numpy)/lazyblas.py" "$(port numpy)/lazyloops.c" "$lazy/lazyblas.c" "$dist/"
# Compiled as the standard library is (the build-machine Python is the same version). (-f: Meson's install has already
# compiled each module, by its time, and those compileall would otherwise keep as up to date.)
quietly "$build.compile.log" "$build_python" -I -m compileall -f -q -j0 -o 0 --invalidation-mode unchecked-hash -d /usr/lib/python3.14/site-packages/numpy "$stage/numpy"
install_stage
mark_built numpy
echo "port: numpy $version ($(find "$stage/numpy" -name '*.so' | wc -l) extension modules, $(du -sk "$stage/numpy" | cut -f1) KiB; liblazyblas.so $(cat "$lazy/routines"), $(( $(stat -c %s "$stage/lib/liblazyblas.so") / 1024 )) KiB)"
