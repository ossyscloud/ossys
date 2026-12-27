#!/usr/bin/env bash
# scikit-learn for /bin/python (the threaded default), built from source and installed in
# /usr/lib/python3.14/site-packages/sklearn, with the pure-Python packages it needs beside NumPy and
# SciPy: joblib (and cloudpickle, which joblib needs), threadpoolctl and narwhals (their wheels,
# unpacked). scikit-learn, joblib, cloudpickle and threadpoolctl are BSD-3-Clause, narwhals MIT (each licence in its dist-info directory, with a SOURCE
# note).
#
# Built as SciPy is (numpy/xenv.sh's stand-ins: ossys-cc and ossys-c++ -dynamic -pthread, the modules
# with C++ in them naming /usr/lib/libc++.so): a cross build with Meson (NumPy's vendored copy), driven
# directly, without meson-python or pip, and Cython, the release NumPy's recipe pins, shown NumPy's
# and SciPy's .pxd files. Its BLAS is SciPy's (scipy.linalg.cython_blas): nothing here is linked with
# libopenblas.so.
#
# Without OpenMP: the tree's libomp (the openmp recipe) is a static library for programs, not
# position-independent, and one copy in each of some fifty modules would be fifty runtimes. So the
# compiler's stand-in refuses -fopenmp, scikit-learn's Meson finds no OpenMP and builds its loops to
# run in the calling thread, as upstream does on such a system (its estimators say n_jobs and threads
# through joblib's threading backend still work).
#
# As /bin/python has no ctypes, two changes to the pure-Python packages (the patches beside this):
# threadpoolctl, which asks loaded libraries for their thread pools through ctypes, lists none without
# it (threadpool_info() is empty and threadpool_limits changes nothing: there is no pool to limit, as
# OpenBLAS here has one thread and there is no OpenMP); and joblib's loky imports ctypes on Windows
# alone, where alone it uses it.
#
# Modules are compiled to .pyc as the standard library is; tests, typing stubs, and the Cython
# sources and Meson files scikit-learn's install copies are not shipped (its .pxd files are).
#
# Python's recipe empties /usr/lib/python3.14 when it builds: the build is kept in
# .cache/ports/scikit-learn-stage and copied in at every run.
source "$(dirname "$0")/../lib.sh"

version=1.10.0
pypi=https://files.pythonhosted.org/packages
url="$pypi/6a/da/b51443e5b14fa8958d7b48adf27efd7f81b6086a30531ba38b04d03d36ef/scikit_learn-$version.tar.gz"
sha256=e69db5781da26e02a7b626538ca35738036431239ca29b45ce7c37a9bdc2c219
# The pure-Python packages: their wheels (py3-none-any), unpacked as pip would.
wheels=(
  "$pypi/18/53/84099323c2ec4be98d935f63c033ac4151ee83836ca1050ede3b3aadf155/joblib-1.6.0-py3-none-any.whl 3dbbf9f6e4b592a2357b854608e980fe6390d131d7a82f011a377ef2ebef7aba"
  "$pypi/54/1b/831f2de4840a25db1dd7b1afea433ccafe6bb10aca07e13264f2079462d0/threadpoolctl-3.8.0-py3-none-any.whl f1b49c82704d50f13ffae019c727b0fa4f6791a58f48f06a09c45face1be66da"
  "$pypi/a4/42/3b121b42b114919ffc6195a81c1c7065a465f62f46477fbdb87a07699e51/cloudpickle-3.1.3-py3-none-any.whl 1654f4f18e416447210a63c5c25a135d65a292156aa5fa519dfa4baf7726dddb"
  "$pypi/c5/2f/297c88698964b0d8453bd95848228729418334c2754fdeecb0f1de3a4e44/narwhals-2.31.0-py3-none-any.whl 0c24d825592f8dee23e9fc869d7a129456481f6e7708def3091d04f68efafde6"
)

export OSSYS_CC_THREADS=1
# (SciPy, whose .pxd files this cimports, and with it NumPy and the rest.)
"$(port scipy)/build.sh"
here="$(port scikit-learn)"
build_python="$ports/python-host-3.14.10/bin/python3.14"
stage="$ports/scikit-learn-stage"
site="$out/usr/lib/python3.14/site-packages"

install_stage() {
  mkdir -p "$site"
  local d
  for d in "$stage"/*; do rm -rf "${site:?}/$(basename "$d")"; cp -a "$d" "$site/"; done
}
up_to_date scikit-learn "$here/threadpoolctl-no-ctypes.patch" "$here/joblib-no-ctypes.patch" "$(port scipy)/response-files.py" "$(port numpy)/xenv.sh" \
  "$ports/.scipy.built" "$ports/.numpy.built" "$ports/.python.built" "$ports/.libcxx-threads.built" || true
if [ "$(cat "$ports/.scikit-learn.built" 2>/dev/null)" = "$want" ] && [ -d "$stage/sklearn" ]; then install_stage; exit 0; fi

src="$(fetch "$url" "$sha256")"
cython="$ports/cython-3.3.2"
[ -f "$cython/cython.py" ] || { echo "port: scikit-learn: no Cython in $cython (the numpy recipe fetches it)" >&2; exit 1; }
numpy_src="$ports/numpy-2.5.5"
meson="$numpy_src/vendored-meson/meson/meson.py"
[ -f "$meson" ] || { echo "port: scikit-learn: no Meson in $meson (the numpy recipe unpacks it)" >&2; exit 1; }
numpy_include="$ports/scipy-xenv/stand-ins/numpy/_core/include"
[ -f "$numpy_include/numpy/__multiarray_api.h" ] || { echo "port: scikit-learn: no NumPy headers in $numpy_include (the scipy recipe puts them together)" >&2; exit 1; }
[ -f "$ports/scipy-stage/scipy/linalg/cython_blas.pxd" ] || { echo "port: scikit-learn: no SciPy in $ports/scipy-stage" >&2; exit 1; }

# ---- The stand-ins (xenv.sh), and this recipe's own -------------------------------------------------
xenv="$ports/scikit-learn-xenv"
source "$(port numpy)/xenv.sh"
make_xenv "$xenv" "$cython"
python3 -I "$(port scipy)/response-files.py" "$xenv/bin/cc" "$xenv/bin/c++"
# (No OpenMP: see above. Meson asks the compiler whether it takes -fopenmp.)
for tool in cc c++; do
  sed -i '2i for a in "$@"; do [ "$a" != -fopenmp ] || { echo "no OpenMP for a Python module here" >\&2; exit 1; }; done' "$xenv/bin/$tool"
done
# (Cython is shown NumPy's and SciPy's .pxd files where their stages have them; its Tempita is used by
# scikit-learn's own tempita.py, on the build machine's Python.)
printf '#!/bin/sh\nPYTHONPATH="%s" exec python3 "%s/cython.py" -I "%s" -I "%s" "$@"\n' "$cython" "$cython" "$ports/numpy-stage" "$ports/scipy-stage" > "$xenv/bin/cython"
export PYTHONPATH="$cython"
sed -i "s|^\[properties\]$|[properties]\nnumpy-include-dir = '$numpy_include'|" "$xenv/cross.ini"

# ---- Configure, build, install ---------------------------------------------------------------------
build="$src/build-ossys"
cd "$src"
quietly "$build.setup.log" python3 "$meson" setup "$build" --cross-file "$xenv/cross.ini" --native-file "$xenv/native.ini" \
  --prefix=/usr --buildtype=release -Db_ndebug=if-release -Dpython.install_env=auto --wrap-mode=nodownload
grep -q 'Run-time dependency OpenMP for c found: NO' "$build.setup.log" || { echo "port: scikit-learn: its Meson did not report building without OpenMP" >&2; exit 1; }
quietly "$build.log" ninja -C "$build" -j"${OSSYS_SKLEARN_JOBS:-8}"
rm -rf "$stage" "$build/root"
quietly "$build.install.log" python3 "$meson" install -C "$build" --destdir "$build/root"
installed="$(find "$build/root" -type d -name sklearn -path '*site-packages/sklearn' | head -1)"
[ -n "$installed" ] || { echo "port: scikit-learn: nothing installed in $build/root" >&2; exit 1; }
mkdir -p "$stage"
cp -a "$installed" "$stage/sklearn"
# (Its install copies its source directory whole: the tests, the Cython sources and templates, and the
# Meson files are of no use on the system. The .pxd files are what another package would cimport.)
find "$stage/sklearn" -depth -type d \( -name tests -o -name __pycache__ \) -exec rm -rf {} +
find "$stage/sklearn" \( -name '*.pyi' -o -name '*.pyx' -o -name '*.pyx.tp' -o -name '*.pxd.tp' -o -name '*.pxi' -o -name '*.pxi.tp' -o -name 'meson.build' \
  -o -name '*.c' -o -name '*.cpp' -o -name '*.h' \) -delete
rm -f "$stage/sklearn/conftest.py"
dist="$stage/scikit_learn-$version.dist-info"
mkdir -p "$dist"
cp PKG-INFO "$dist/METADATA"
echo ossys > "$dist/INSTALLER"
echo sklearn > "$dist/top_level.txt"
cp COPYING "$dist/"
cat > "$dist/SOURCE" <<EOF
scikit-learn $version, built from its release
  $url
  sha256 $sha256
unchanged, by OSSys's recipe toolchains/ports/scikit-learn/build.sh (in /usr/share/doc/ossys-source), with
Cython 3.3.2 and against NumPy 2.5.5's headers and SciPy's Cython interfaces, without OpenMP. Its tests,
conftest.py, .pyi files and Cython sources are left out.
EOF

# ---- The pure-Python packages ---------------------------------------------------------------------
for w in "${wheels[@]}"; do
  read -r wurl sha <<< "$w"
  file="$(fetch_file "$wurl" "$sha")"
  python3 -I -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$file" "$stage"
  name="$(basename "$wurl" | cut -d- -f1)"
  d="$(ls -d "$stage/$(basename "$wurl" | cut -d- -f1-2)".dist-info)"
  echo ossys > "$d/INSTALLER"
  rm -f "$d/RECORD"
  changed="unchanged"
  if [ -f "$here/$name-no-ctypes.patch" ]; then
    quietly "$build.$name.patch.log" patch -d "$stage" -p1 -i "$here/$name-no-ctypes.patch"
    install -m 644 "$here/$name-no-ctypes.patch" "$d/"
    changed="changed by $name-no-ctypes.patch (here): it does not import ctypes, which /bin/python lacks, where it has no use for it"
  fi
  printf 'Installed from its wheel\n  %s\n  sha256 %s\nby OSSys'"'"'s recipe toolchains/ports/scikit-learn/build.sh, %s. Its tests are left out.\n' "$wurl" "$sha" "$changed" > "$d/SOURCE"
done
find "$stage" -depth -type d \( -name tests -o -name test \) -exec rm -rf {} +
find "$stage" -name '*.pyi' -delete

# ---- The .pyc ---------------------------------------------------------------------------------------
# Compiled as the standard library is (the build-machine Python is the same version). (-f: Meson's install has already
# compiled each module, by its time, and those compileall would otherwise keep as up to date.)
for d in sklearn joblib narwhals cloudpickle; do
  quietly "$build.compile-$d.log" "$build_python" -I -m compileall -f -q -j0 -o 0 --invalidation-mode unchecked-hash -d "/usr/lib/python3.14/site-packages/$d" "$stage/$d"
done
quietly "$build.compile-threadpoolctl.log" "$build_python" -I -m compileall -f -q -o 0 --invalidation-mode unchecked-hash -d /usr/lib/python3.14/site-packages "$stage/threadpoolctl.py"
install_stage
mark_built scikit-learn
echo "port: scikit-learn $version with joblib, cloudpickle, threadpoolctl and narwhals ($(find "$stage/sklearn" -name '*.so' | wc -l) extension modules, $(du -sk "$stage" | cut -f1) KiB)"
