#!/usr/bin/env bash
# pandas for /bin/python (the threaded default), built from source and installed in
# /usr/lib/python3.14/site-packages/pandas. BSD-3-Clause (its LICENSE, with those of what it bundles,
# its LICENSES directory and fast_float's, is shipped in its dist-info directory).
#
# Built as NumPy and matplotlib are (numpy/xenv.sh's stand-ins: ossys-cc and ossys-c++ -dynamic
# -pthread, the modules with C++ in them naming /usr/lib/libc++.so): a cross build with Meson (NumPy's
# vendored copy), driven directly, without meson-python or pip, and Cython, the release NumPy's recipe
# pins. Its Meson asks Python for NumPy's headers and for versioneer: two stand-ins answer (the
# headers are those of NumPy's build; the version is the release's own _version_meson.py). No SIMD
# (its scalar code, as for any processor that is neither x86-64 nor AArch64), and none of its optional
# dependencies (pyarrow, numexpr, bottleneck, the Excel, HDF5 and SQL readers' packages...). It needs
# python-dateutil, which matplotlib's recipe installs, and takes time zones from zoneinfo
# (/usr/share/zoneinfo); no pytz, no tzdata package.
#
# One change to its source (lazy-ctypes.patch): the two modules that import ctypes when pandas is
# imported import it where it is used, as /bin/python has no ctypes. Its modules are compiled to .pyc
# as the standard library is; its tests, conftest.py and typing stubs are not shipped.
#
# Python's recipe empties /usr/lib/python3.14 when it builds: the build is kept in
# .cache/ports/pandas-stage and copied in at every run.
source "$(dirname "$0")/../lib.sh"

version=3.1.2
url="https://files.pythonhosted.org/packages/8e/1c/c72c50f6da0283a55096f004c67ecf8f4523eae4dc97fe2b124332ba58f6/pandas-$version.tar.gz"
sha256=66c6613dbc2b5e47c1e716d8b74e78849e19ec8ef61b60d4752e725bf61e758b

export OSSYS_CC_THREADS=1
# (NumPy, whose headers and Meson this uses, and python-dateutil, which pandas imports.)
"$(port matplotlib)/build.sh"
build_python="$ports/python-host-3.14.10/bin/python3.14"
stage="$ports/pandas-stage"
site="$out/usr/lib/python3.14/site-packages"

install_stage() {
  mkdir -p "$site"
  rm -rf "$site/pandas" "$site"/pandas-*.dist-info
  cp -a "$stage/pandas" "$stage/pandas-$version.dist-info" "$site/"
}
up_to_date pandas "$(port pandas)/lazy-ctypes.patch" "$(port numpy)/xenv.sh" "$ports/.numpy.built" "$ports/.python.built" "$ports/.libcxx-threads.built" || true
if [ "$(cat "$ports/.pandas.built" 2>/dev/null)" = "$want" ] && [ -d "$stage/pandas" ]; then install_stage; exit 0; fi

src="$(fetch "$url" "$sha256")"
cython="$ports/cython-3.3.2"
[ -f "$cython/cython.py" ] || { echo "port: pandas: no Cython in $cython (the numpy recipe fetches it)" >&2; exit 1; }
meson="$ports/numpy-2.5.5/vendored-meson/meson/meson.py"
[ -f "$meson" ] || { echo "port: pandas: no Meson in $meson (the numpy recipe unpacks it)" >&2; exit 1; }
numpy_src="$ports/numpy-2.5.5"
[ -f "$numpy_src/build-ossys/numpy/_core/__multiarray_api.h" ] && [ -f "$ports/numpy-stage/numpy/__init__.pxd" ] \
  || { echo "port: pandas: no NumPy build in $numpy_src/build-ossys (the numpy recipe leaves it)" >&2; exit 1; }
quietly "$src.patch.log" patch -d "$src" -p1 -i "$(port pandas)/lazy-ctypes.patch"

# ---- The stand-ins (xenv.sh), and two of this recipe's own -----------------------------------------
xenv="$ports/pandas-xenv"
source "$(port numpy)/xenv.sh"
make_xenv "$xenv" "$cython"
# (pandas's Meson asks the target's Python for numpy.get_include(): NumPy is built for OSSys, and the
# build machine's Python cannot import it. And its generate_version.py imports versioneer before it
# reads the release's _version_meson.py, which is all it then uses.)
# NumPy's headers for C: those of its source and the three its build generated (NumPy's recipe installs
# what Python runs, which leaves the generated ones out).
numpy_include="$xenv/numpy-include"
mkdir -p "$xenv/stand-ins/numpy" "$numpy_include"
cp -r "$numpy_src/numpy/_core/include/numpy" "$numpy_include/numpy"
cp "$numpy_src/build-ossys/numpy/_core"/{__multiarray_api.h,__ufunc_api.h,_numpyconfig.h} "$numpy_include/numpy/"
printf 'def get_include():\n    return %s\n' "'$numpy_include'" > "$xenv/stand-ins/numpy/__init__.py"
: > "$xenv/stand-ins/versioneer.py"
# (Its generate_pxi.py, run by the same Python, uses Cython's Tempita.)
export PYTHONPATH="$xenv/stand-ins:$cython"
# (Cython is shown NumPy's .pxd files, which pandas cimports, where NumPy's stage has them.)
printf '#!/bin/sh\nPYTHONPATH="%s" exec python3 "%s/cython.py" -I "%s" "$@"\n' "$cython" "$cython" "$ports/numpy-stage" > "$xenv/bin/cython"

# ---- Configure, build, install ---------------------------------------------------------------------
build="$src/build-ossys"
cd "$src"
quietly "$build.setup.log" python3 "$meson" setup "$build" --cross-file "$xenv/cross.ini" --native-file "$xenv/native.ini" \
  --prefix=/usr --buildtype=release -Db_ndebug=if-release -Dpython.install_env=auto --wrap-mode=nodownload
# (-j8: the largest of Cython's files take over a gigabyte each to compile.)
quietly "$build.log" ninja -C "$build" -j"${OSSYS_PANDAS_JOBS:-8}"
rm -rf "$stage" "$build/root"
quietly "$build.install.log" python3 "$meson" install -C "$build" --destdir "$build/root"
installed="$(find "$build/root" -type d -name pandas -path '*site-packages/pandas' | head -1)"
[ -n "$installed" ] || { echo "port: pandas: nothing installed in $build/root" >&2; exit 1; }
mkdir -p "$stage"
cp -a "$installed" "$stage/pandas"
# (Its own tests, with the conftest.py and pyproject.toml that only they read, and the typing stubs,
# are of no use on the system.)
find "$stage/pandas" -depth -type d -name tests -exec rm -rf {} +
find "$stage/pandas" -depth -type d -name __pycache__ -exec rm -rf {} +
find "$stage/pandas" -name '*.pyi' -delete
rm -f "$stage/pandas/conftest.py" "$stage/pandas/pyproject.toml"
# What importlib.metadata and pip read, and the licences.
dist="$stage/pandas-$version.dist-info"
mkdir -p "$dist/LICENSES"
cp PKG-INFO "$dist/METADATA"
echo ossys > "$dist/INSTALLER"
echo pandas > "$dist/top_level.txt"
cp LICENSE "$dist/"
cp LICENSES/* "$dist/LICENSES/"
for f in subprojects/fast_float-*/LICENSE-*; do cp "$f" "$dist/LICENSES/FAST_FLOAT_$(basename "$f")"; done
cat > "$dist/SOURCE" <<EOF
pandas $version, built from its release
  $url
  sha256 $sha256
by OSSys's recipe toolchains/ports/pandas/build.sh (in /usr/share/doc/ossys-source), with Cython 3.3.2
and against NumPy 2.5.5's headers. Changed by the recipe (lazy-ctypes.patch, beside it): pandas/errors
and pandas/core/interchange/from_dataframe.py import ctypes where they use it, not when pandas is
imported. Its tests, conftest.py and .pyi files are left out.
EOF
# Compiled as the standard library is (the build-machine Python is the same version). (-f: Meson's install has already
# compiled each module, by its time, and those compileall would otherwise keep as up to date.)
quietly "$build.compile.log" "$build_python" -I -m compileall -f -q -j0 -o 0 --invalidation-mode unchecked-hash -d /usr/lib/python3.14/site-packages/pandas "$stage/pandas"
install_stage
mark_built pandas
echo "port: pandas $version ($(find "$stage/pandas" -name '*.so' | wc -l) extension modules, $(du -sk "$stage/pandas" | cut -f1) KiB)"
