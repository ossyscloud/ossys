#!/usr/bin/env bash
# matplotlib for /bin/python (the threaded default; ADR 0041's note of 22 Dec 2026), with what it needs
# beside NumPy, all built from source here and installed in /usr/lib/python3.14/site-packages:
#
#   matplotlib 3.11.2  (its licence: PSF-based; with Agg, and the FreeType, HarfBuzz, libraqm, SheenBidi
#                       and Qhull it builds in, each the release its own wrap file pins) C++ with pybind11
#   contourpy 1.4.0    (BSD-3-Clause) C++ with pybind11 3.1.0 (BSD-3-Clause, headers only)
#   kiwisolver 1.5.1   (BSD-3-Clause) C++ with cppy 1.3.1 (BSD-3-Clause, headers only)
#   Pillow 13.0.0      (MIT-CMU) C: its core, _imagingmath and _imagingmorph, with zlib 1.4 built in
#                       (position-independent, from the zlib recipe's tarball); no JPEG, TIFF, WebP,
#                       FreeType, LittleCMS or the rest (Pillow reads and writes PNG, BMP, GIF, PPM...)
#   cycler, fonttools, packaging, pyparsing, python-dateutil, six  (pure Python: their wheels, unpacked)
#
# The modules are built as NumPy's are (numpy/xenv.sh's stand-ins: ossys-cc and ossys-c++ -dynamic
# -pthread, each C++ module naming /usr/lib/libc++.so): matplotlib and contourpy by Meson (NumPy's
# vendored copy, with the subprojects matplotlib pins fetched here and Meson told not to download),
# kiwisolver and Pillow's modules by the compilers directly, from the source lists of their setup.py.
# matplotlib's figures open in desktop windows by default (backend module://ossys.mpl, the ossys
# package's, in its own matplotlibrc, as sci-install does for /bin/python-sci). Every package's
# licence is in its dist-info directory, with a SOURCE note. Modules are compiled to .pyc as the
# standard library is; tests (matplotlib's baseline images among them), typing stubs and the Tk
# backend's compiled part are not shipped.
#
# Python's recipe empties /usr/lib/python3.14 when it builds: the build is kept in
# .cache/ports/matplotlib-stage and copied in at every run.
source "$(dirname "$0")/../lib.sh"

export OSSYS_CC_THREADS=1
"$(port numpy)/build.sh"
build_python="$ports/python-host-3.14.10/bin/python3.14"
stage="$ports/matplotlib-stage"
site="$out/usr/lib/python3.14/site-packages"
pypi=https://files.pythonhosted.org/packages

install_stage() {
  mkdir -p "$site"
  local d
  for d in "$stage"/*; do rm -rf "${site:?}/$(basename "$d")"; cp -a "$d" "$site/"; done
}
up_to_date matplotlib "$(port numpy)/xenv.sh" "$(port matplotlib)/two-params.py" "$(port matplotlib)/fontlist-patch.py" "$ports/.numpy.built" "$ports/.python.built" "$ports/.libcxx-threads.built" || true
if [ "$(cat "$ports/.matplotlib.built" 2>/dev/null)" = "$want" ] && [ -d "$stage/matplotlib" ]; then install_stage; exit 0; fi

# ---- The sources -----------------------------------------------------------------------------------
mpl="$(fetch "$pypi/e7/c8/9aa712a0afb882649424dd8de8ad9aa6235e796e84c6052e8f6dc1598d0d/matplotlib-3.11.2.tar.gz" cec596316640f2b394b8f0daa0ea61a8eae82d017b620b9f202befb972a59ea4)"
contourpy="$(fetch "$pypi/83/5a/a55177dd22553a277388e8a1b3220e92de91bacb28356cdc73caa240121d/contourpy-1.4.0.tar.gz" 20156f5a1ac4f8ce02656e39a61e82164a3d359796dc8026f75b062783d500e1)"
kiwi="$(fetch "$pypi/ba/07/bd78e6a8fae171ea041ef5bba3ed21a003522fa088834b069b1909981f30/kiwisolver-1.5.1.tar.gz" f1303ef2eec81262a4b708c3e858afe58d7c75ad91c1c05266eda7673369859a)"
cppy="$(fetch "$pypi/45/ed/b35645a1b285bce356f30cc0fe77a042375c385660ccd61e0cdc4c1f7c44/cppy-1.3.1.tar.gz" 55b5307c11874f242ea135396f398cb67a5bbde4fab3e3c3294ea5fce43a6d68)"
pybind11="$(fetch "$pypi/76/f3/95b0f40b31df41dbfe6bb0857419c9442c15839cbac4796f1c26ae0b6081/pybind11-3.1.0.tar.gz" a1cc06b524ab3edca51f8ad3895f9c4fa20b8b19283173dff4ae781449dc9639)"
pillow="$(fetch "$pypi/ce/a4/9cc30690a394a8305e8be4c9036aa16d0dfddadd09079860b582f562496d/pillow-13.0.0.tar.gz" cdcd1ba258178f7356d74170c9a81ba4eab6a5d55748bc402a5a2a6fe6be3510)"
zlib="$(fetch https://github.com/madler/zlib/releases/download/v1.4/zlib-1.4.tar.gz 02dd159783677a749c04adbdd02b55b8a2bcc7e054f51b76b549199a916ad584)"
cython="$ports/cython-3.3.2"
[ -f "$cython/cython.py" ] || { echo "port: matplotlib: no Cython in $cython (the numpy recipe fetches it)" >&2; exit 1; }
# The subprojects matplotlib builds in, as its wrap files name them (Meson checks each against the wrap's hash).
subprojects=(
  "https://download.savannah.nongnu.org/releases/freetype/freetype-2.14.3.tar.xz freetype-2.14.3.tar.xz"
  "https://github.com/harfbuzz/harfbuzz/releases/download/14.1.0/harfbuzz-14.1.0.tar.xz harfbuzz-14.1.0.tar.xz"
  "https://github.com/HOST-Oman/libraqm/archive/v0.10.5/libraqm-0.10.5.tar.gz libraqm-0.10.5.tar.gz"
  "https://github.com/qhull/qhull/archive/v8.0.2/qhull-8.0.2.tar.gz qhull-8.0.2.tgz"
  "https://github.com/Tehreer/SheenBidi/archive/refs/tags/v3.0.0/sheenbidi-3.0.0.tar.gz sheenbidi-3.0.0.tar.gz"
)
# The pure-Python packages: their wheels (py3-none-any), unpacked as pip would.
wheels=(
  "$pypi/e7/05/c19819d5e3d95294a6f5947fb9b9629efb316b96de511b418c53d245aae6/cycler-0.12.1-py3-none-any.whl 85cef7cff222d8644161529808465972e51340599459b8ac3ccbac5a854e0d30"
  "$pypi/43/ef/3575cacafe63d7d78b639e815bb3637cd0a66c6365efc5aed636a92cdb12/fonttools-4.69.1-py3-none-any.whl 20e9dfac71694d9eeae48bb53c877bdf43b914794d69a769940728a1929cc835"
  "$pypi/ba/7b/5504f91c9c2733f693d7759e50ede5d27119d4da7e5836c46d3b5ff81d56/packaging-26.4-py3-none-any.whl 81383611a09c1bc0b08b76e0fd5829d7c6824c65b27a6aee339da133f4233ea2"
  "$pypi/ec/8b/ce4d6756098c77d74e9a6d7c9c3f705d72c66f9e05f4af7a0305c6a2dbb3/pyparsing-3.3.4-py3-none-any.whl 908d480b884e4c8418067f47abf4c4a90ac920b2b4e9436d6ca18080337b2dac"
  "$pypi/2f/a9/52b89563d154433d79b51ed1eb4842bf7334cb2696891a7fe135618853d7/python_dateutil-4.0.0-py3-none-any.whl a5e246f79eb80475e691bf93862cead98decd8a498cf53ba0516fcdc0f50dc1c"
  "$pypi/b7/ce/149a00dd41f10bc29e5921b496af8b574d8413afcd5e30dfa0ed46c2cc5e/six-1.17.0-py2.py3-none-any.whl 4721f391ed90541fddacab5acf947aa0d3dc7d27b2e1e8eda2be8970586c3274"
)

xenv="$ports/matplotlib-xenv"
source "$(port numpy)/xenv.sh"
make_xenv "$xenv" "$cython"
printf 'Name: pybind11\nDescription: pybind11\nVersion: 3.1.0\nCflags: -I%s\nLibs:\n' "$pybind11/include" > "$xenv/pkgconfig/pybind11.pc"
# (matplotlib's Meson asks setuptools_scm for its version, which the release's PKG-INFO says.)
mkdir -p "$xenv/scm/setuptools_scm"
echo "print('3.11.2')" > "$xenv/scm/setuptools_scm/__main__.py"
: > "$xenv/scm/setuptools_scm/__init__.py"
# (contourpy's records meson-python's version in its build information: none was used.)
mkdir -p "$xenv/scm/meson_python-0.dist-info"
printf 'Metadata-Version: 2.1\nName: meson-python\nVersion: 0\n' > "$xenv/scm/meson_python-0.dist-info/METADATA"
CC="$xenv/bin/cc" CXX="$xenv/bin/c++"
py_inc="$xenv/include/python3.14"
build="$ports/matplotlib-build"
rm -rf "$stage" "$build"
mkdir -p "$stage" "$build"

# dist_info <stage name> <PKG-INFO> <licence files...>: what importlib.metadata reads, and the licences.
dist_info() {
  local name="$1" info="$2"; shift 2
  local d="$stage/$name.dist-info"
  mkdir -p "$d"
  cp "$info" "$d/METADATA"
  echo ossys > "$d/INSTALLER"
  cp "$@" "$d/"
}
# source_note <dist-info> <what> <url> <sha256> [changes]
source_note() {
  printf '%s, built from its release\n  %s\n  sha256 %s\nby OSSys'"'"'s recipe toolchains/ports/matplotlib/build.sh (in /usr/share/doc/ossys-source).\n%s' "$2" "$3" "$4" "${5:-}" > "$stage/$1/SOURCE"
}

# ---- zlib, position-independent, for Pillow -------------------------------------------------------
mkdir -p "$build/zlib"
# (Not its gz* files: Pillow uses none of them.)
for f in adler32 compress crc32 deflate infback inffast inflate inftrees trees uncompr zutil; do
  "$CC" -O2 -fPIC -c "$zlib/$f.c" -o "$build/zlib/$f.o"
done
"$AR" rcs "$build/zlib/libz.a" "$build/zlib"/*.o

# ---- Pillow ---------------------------------------------------------------------------------------
lists="$(cd "$pillow" && python3 -I -c '
import ast
t = ast.parse(open("setup.py").read())
v = {n.targets[0].id: ast.literal_eval(n.value) for n in t.body if isinstance(n, ast.Assign) and isinstance(n.targets[0], ast.Name) and n.targets[0].id in ("_IMAGING", "_LIB_IMAGING")}
print(" ".join(["src/_imaging.c"] + ["src/%s.c" % f for f in v["_IMAGING"]] + ["src/libImaging/%s.c" % f for f in v["_LIB_IMAGING"]]))')"
# (Mode.c is a library of its own in its setup.py, linked into each module.)
mkdir -p "$stage/PIL"
cp -r "$pillow/src/PIL/." "$stage/PIL/"
(cd "$pillow" && quietly "$build/pillow.log" "$CC" -O2 -fPIC -shared -I"$py_inc" -I"$zlib" -Isrc/libImaging -DHAVE_LIBZ -DPILLOW_VERSION='"13.0.0"' \
  -o "$stage/PIL/_imaging.cpython-314.so" $lists src/libImaging/Mode.c "$build/zlib/libz.a")
for m in _imagingmath _imagingmorph; do
  (cd "$pillow" && quietly "$build/pillow-$m.log" "$CC" -O2 -fPIC -shared -I"$py_inc" -Isrc/libImaging -o "$stage/PIL/$m.cpython-314.so" "src/$m.c" src/libImaging/Mode.c)
done
dist_info pillow-13.0.0 "$pillow/PKG-INFO" "$pillow/LICENSE"
sed -n '/Copyright (C)/,/Mark Adler/p' "$zlib/zlib.h" > "$stage/pillow-13.0.0.dist-info/LICENSE_ZLIB"
source_note pillow-13.0.0.dist-info "Pillow 13.0.0" "$pypi/ce/a4/9cc30690a394a8305e8be4c9036aa16d0dfddadd09079860b582f562496d/pillow-13.0.0.tar.gz" cdcd1ba258178f7356d74170c9a81ba4eab6a5d55748bc402a5a2a6fe6be3510 \
  "Unchanged. Its core (_imaging, the sources its setup.py lists, with HAVE_LIBZ: zlib 1.4, https://github.com/madler/zlib/releases/download/v1.4/zlib-1.4.tar.gz, zlib licence, built in), _imagingmath and _imagingmorph; no other optional library.\n"

# ---- kiwisolver -----------------------------------------------------------------------------------
# (Compiled from a copy whose one-parameter methods and getters take Python's second: two-params.py.)
rm -rf "$build/kiwi-src" && mkdir -p "$build/kiwi-src" && cp -r "$kiwi/py" "$kiwi/kiwi" "$build/kiwi-src/"
python3 -I "$(port matplotlib)/two-params.py" "$build/kiwi-src/py/src"
mkdir -p "$stage/kiwisolver"
cp -r "$kiwi/py/kiwisolver/." "$stage/kiwisolver/"
(cd "$build/kiwi-src" && quietly "$build/kiwisolver.log" "$CXX" -std=c++17 -O2 -fPIC -shared -I"$py_inc" -I. -I"$cppy/cppy/include" \
  -o "$stage/kiwisolver/_cext.cpython-314.so" py/src/kiwisolver.cpp py/src/constraint.cpp py/src/expression.cpp py/src/solver.cpp py/src/strength.cpp py/src/term.cpp py/src/variable.cpp)
dist_info kiwisolver-1.5.1 "$kiwi/PKG-INFO" "$kiwi/LICENSE"
source_note kiwisolver-1.5.1.dist-info "kiwisolver 1.5.1" "$pypi/ba/07/bd78e6a8fae171ea041ef5bba3ed21a003522fa088834b069b1909981f30/kiwisolver-1.5.1.tar.gz" f1303ef2eec81262a4b708c3e858afe58d7c75ad91c1c05266eda7673369859a \
  "Changed by the recipe (two-params.py): its methods that take no arguments, and its getters, are defined with Python's second parameter, unused, which WebAssembly needs. With cppy 1.3.1's headers ($pypi/45/ed/b35645a1b285bce356f30cc0fe77a042375c385660ccd61e0cdc4c1f7c44/cppy-1.3.1.tar.gz, BSD-3-Clause).\n"

# ---- Meson builds: contourpy, matplotlib ---------------------------------------------------------
meson=("$ports/numpy-2.5.5/vendored-meson/meson/meson.py")
[ -f "${meson[0]}" ] || { echo "port: matplotlib: no Meson in ${meson[0]} (the numpy recipe unpacks it)" >&2; exit 1; }
# meson_build <source> <name> <options...>: configured, built, installed into $build/<name>-root.
meson_build() {
  local src="$1" name="$2"; shift 2
  (cd "$src" && PYTHONPATH="$xenv/scm" quietly "$build/$name.setup.log" python3 "${meson[@]}" setup "$build/$name" \
    --cross-file "$xenv/cross.ini" --native-file "$xenv/native.ini" --prefix=/usr --buildtype=release -Db_ndebug=if-release \
    -Dpython.install_env=auto --wrap-mode=nodownload "$@")
  quietly "$build/$name.log" ninja -C "$build/$name" -j"$(nproc)"
  quietly "$build/$name.install.log" python3 "${meson[@]}" install -C "$build/$name" --destdir "$build/$name-root"
}
meson_build "$contourpy" contourpy -Dwerror=false
cp -a "$(find "$build/contourpy-root" -type d -path '*site-packages/contourpy' | head -1)" "$stage/contourpy"
dist_info contourpy-1.4.0 "$contourpy/PKG-INFO" "$contourpy/LICENSE"
source_note contourpy-1.4.0.dist-info "contourpy 1.4.0" "$pypi/83/5a/a55177dd22553a277388e8a1b3220e92de91bacb28356cdc73caa240121d/contourpy-1.4.0.tar.gz" 20156f5a1ac4f8ce02656e39a61e82164a3d359796dc8026f75b062783d500e1 \
  "Unchanged, with pybind11 3.1.0's headers ($pypi/76/f3/95b0f40b31df41dbfe6bb0857419c9442c15839cbac4796f1c26ae0b6081/pybind11-3.1.0.tar.gz, BSD-3-Clause).\n"

mkdir -p "$mpl/subprojects/packagecache"
for s in "${subprojects[@]}"; do
  read -r url file <<< "$s"
  [ -f "$ports/$file" ] || curl -fsSL -o "$ports/$file" "$url"
  cp "$ports/$file" "$mpl/subprojects/packagecache/$file"
done
# (Its figures in desktop windows: its own option writes the backend line of its matplotlibrc, read for
# the defaults; ~/.config/matplotlib/matplotlibrc, MPLBACKEND or matplotlib.use() still choose another.)
meson_build "$mpl" matplotlib -Db_lto=false -Dsystem-freetype=false -Dsystem-qhull=false -Dmacosx=false -DrcParams-backend=module://ossys.mpl
cp -a "$(find "$build/matplotlib-root" -type d -path '*site-packages/matplotlib' | head -1)" "$stage/matplotlib"
for extra in mpl_toolkits pylab.py; do
  found="$(find "$build/matplotlib-root" -path "*site-packages/$extra" | head -1)"
  [ -n "$found" ] && cp -a "$found" "$stage/"
done
rc="$stage/matplotlib/mpl-data/matplotlibrc"
grep -q '^#\{0,1\}backend: module://ossys.mpl$' "$rc" || { echo "port: matplotlib: no backend line in $rc" >&2; exit 1; }
# (A new home takes the image's list of fonts, where matplotlib would open every font to make one: fontlist-patch.py.)
python3 -I "$(port matplotlib)/fontlist-patch.py" "$stage/matplotlib/font_manager.py"
# (Backends that need what OSSys does not have: Tk, Qt, Wx, GTK, macOS. The pure-Python ones stay.)
rm -f "$stage/matplotlib"/_tkagg*.so "$stage/matplotlib/backends"/_tkagg*.so
dist_info matplotlib-3.11.2 "$mpl/PKG-INFO" "$mpl"/LICENSE/LICENSE*
# (Qhull's licence is not among those it ships: it asks for its text to go with the program.)
cp "$mpl/subprojects/qhull-8.0.2/COPYING.txt" "$stage/matplotlib-3.11.2.dist-info/LICENSE_QHULL"
source_note matplotlib-3.11.2.dist-info "matplotlib 3.11.2" "$pypi/e7/c8/9aa712a0afb882649424dd8de8ad9aa6235e796e84c6052e8f6dc1598d0d/matplotlib-3.11.2.tar.gz" cec596316640f2b394b8f0daa0ea61a8eae82d017b620b9f202befb972a59ea4 \
  "Changed by the recipe (fontlist-patch.py): font_manager.py takes the image's list of fonts, /usr/share/matplotlib, where the user has none and the system's font files are those it was made from. With the FreeType, HarfBuzz, libraqm, SheenBidi and Qhull releases its subprojects/*.wrap files name (with their patches, in its source) and pybind11 3.1.0's headers. Its matplotlibrc names module://ossys.mpl as the backend.\n"

# ---- The pure-Python packages ---------------------------------------------------------------------
for w in "${wheels[@]}"; do
  read -r url sha <<< "$w"
  file="$ports/$(basename "$url")"
  [ -f "$file" ] || curl -fsSL -o "$file" "$url"
  echo "$sha  $file" | sha256sum -c - >/dev/null
  python3 -I -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$file" "$stage"
  dist="$(ls -d "$stage/$(basename "$url" | cut -d- -f1-2)".dist-info)"
  echo ossys > "$dist/INSTALLER"
  rm -f "$dist/RECORD"
  printf 'Installed unchanged from its wheel\n  %s\n  sha256 %s\nby OSSys'"'"'s recipe toolchains/ports/matplotlib/build.sh.\n' "$url" "$sha" > "$dist/SOURCE"
done

# ---- What is not shipped, and the .pyc ------------------------------------------------------------
find "$stage" -depth -type d -name tests -exec rm -rf {} +
find "$stage" -name '*.pyi' -delete
for d in "$stage"/*; do
  case "$d" in *.dist-info) continue ;; esac
  [ -d "$d" ] || continue
  # (-f: Meson's install has already compiled each module, by its time, and those compileall would otherwise keep.)
  quietly "$build/compile-$(basename "$d").log" "$build_python" -I -m compileall -f -q -j0 -o 0 --invalidation-mode unchecked-hash -d "/usr/lib/python3.14/site-packages/$(basename "$d")" "$d"
done
install_stage
mark_built matplotlib
echo "port: matplotlib 3.11.2 with contourpy, kiwisolver, Pillow and six pure-Python packages ($(find "$stage" -name '*.so' | wc -l) extension modules, $(du -sk "$stage" | cut -f1) KiB)"
