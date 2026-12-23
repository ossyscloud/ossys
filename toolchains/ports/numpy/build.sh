#!/usr/bin/env bash
# NumPy, built from source for /bin/python (the threaded default; ADR 0041's note of 22 Dec 2026),
# installed in /usr/lib/python3.14/site-packages/numpy. BSD-3-Clause (its LICENSE.txt, with those of
# what it bundles, is shipped in its dist-info directory). Its extension modules are libraries built
# with `ossys-cc -dynamic -pthread -shared` and `ossys-c++` (its C++ parts, some with exceptions, name
# /usr/lib/libc++.so as what they need), as any extension module for /bin/python is.
#
# A cross build with NumPy's own Meson (its vendored copy), driven directly, without meson-python or
# pip, with the stand-ins of xenv.sh (the target's Python, Cython, the compilers). No BLAS or LAPACK
# (NumPy's own lapack_lite), no SIMD (WebAssembly's is not among NumPy's targets), no Highway, no
# x86-simd-sort, long double as IEEE quad (clang's on wasm32). Its modules are compiled to .pyc as the
# standard library is (unchecked-hash). Its tests and typing stubs are not shipped.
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

install_stage() {
  mkdir -p "$site"
  rm -rf "$site/numpy" "$site"/numpy-*.dist-info
  cp -a "$stage/numpy" "$stage/numpy-$version.dist-info" "$site/"
}
up_to_date numpy "$(port numpy)/xenv.sh" "$ports/.python.built" "$ports/.libcxx-threads.built" || true
if [ "$(cat "$ports/.numpy.built" 2>/dev/null)" = "$want" ] && [ -d "$stage/numpy" ]; then install_stage; exit 0; fi

src="$(fetch "https://files.pythonhosted.org/packages/4e/3a/8770c288c47f0b5c2a786d3c20e79f66fd245f2d42cd232d7cd5e00e83e5/numpy-$version.tar.gz" "$sha256")"
cython="$(fetch "https://files.pythonhosted.org/packages/98/de/dff7f5fcfd06a947b16bbd66568e3e8f291cd9a17c35fd04b43b5a7ad3bf/cython-$cython_version.tar.gz" "$cython_sha256")"

# ---- The stand-ins: the target's Python, as Meson asks it, Cython, and the compilers (xenv.sh) ------
xenv="$ports/numpy-xenv"
source "$(port numpy)/xenv.sh"
make_xenv "$xenv" "$cython"

# ---- Configure, build, install ---------------------------------------------------------------------
build="$src/build-ossys"
cd "$src"
quietly "$build.setup.log" python3 vendored-meson/meson/meson.py setup "$build" --cross-file "$xenv/cross.ini" --native-file "$xenv/native.ini" \
  --prefix=/usr --buildtype=release -Db_ndebug=if-release -Dpython.install_env=auto \
  -Dblas=none -Dlapack=none -Dallow-noblas=true -Ddisable-optimization=true -Ddisable-highway=true \
  -Ddisable-intel-sort=true -Ddisable-svml=true -Dcpu-baseline=none -Dcpu-dispatch=none
quietly "$build.log" ninja -C "$build" -j"$(nproc)"
rm -rf "$stage" "$build/root"
quietly "$build.install.log" python3 vendored-meson/meson/meson.py install -C "$build" --destdir "$build/root" --tags runtime,python-runtime
installed="$(find "$build/root" -type d -name numpy -path '*site-packages/numpy' | head -1)"
[ -n "$installed" ] || { echo "port: numpy: nothing installed in $build/root" >&2; exit 1; }
mkdir -p "$stage"
cp -a "$installed" "$stage/numpy"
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
unchanged, by OSSys's recipe toolchains/ports/numpy/build.sh (in /usr/share/doc/ossys-source), with
Cython $cython_version ($cython_sha256). Its tests and .pyi files are left out.
EOF
# Compiled as the standard library is (the build-machine Python is the same version). (-f: Meson's install has already
# compiled each module, by its time, and those compileall would otherwise keep as up to date.)
quietly "$build.compile.log" "$build_python" -I -m compileall -f -q -j0 -o 0 --invalidation-mode unchecked-hash -d /usr/lib/python3.14/site-packages/numpy "$stage/numpy"
install_stage
mark_built numpy
echo "port: numpy $version ($(find "$stage/numpy" -name '*.so' | wc -l) extension modules, $(du -sk "$stage/numpy" | cut -f1) KiB)"
