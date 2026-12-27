#!/usr/bin/env bash
# SymPy for /bin/python, with mpmath, which it needs: pure Python, their wheels unpacked as pip would
# into /usr/lib/python3.14/site-packages. Both BSD-3-Clause (each licence in its dist-info directory,
# with a SOURCE note). Nothing is compiled but the .pyc files, made as the standard library's are.
# Their tests and benchmarks are not shipped (sympy.testing, which SymPy itself imports, is), nor is
# isympy's manual page. One change (no-ctypes.patch): sympy.external.gmpy, which every import of SymPy
# reads, asked ctypes for the size of a C long, and /bin/python has no ctypes: it asks struct.
#
# Python's recipe empties /usr/lib/python3.14 when it builds: the packages are kept in
# .cache/ports/sympy-stage and copied in at every run.
source "$(dirname "$0")/../lib.sh"

pypi=https://files.pythonhosted.org/packages
wheels=(
  "$pypi/a2/09/77d55d46fd61b4a135c444fc97158ef34a095e5681d0a6c10b75bf356191/sympy-1.14.0-py3-none-any.whl e091cc3e99d2141a0ba2847328f5479b05d94a6635cb96148ccb3f34671bd8f5"
  "$pypi/13/f2/abeec3db71d221ccd3cd89d206be1fabf5a3ee7178862f5fba23a59607e0/mpmath-1.4.1-py3-none-any.whl dc4f0ea2304480d4a9a48a94c1020571558ade522b44a6912efac63a586e140f"
)
build_python="$ports/python-host-3.14.10/bin/python3.14"
[ -x "$build_python" ] || { echo "port: sympy needs the build-machine Python: run toolchains/ports/python/build.sh first" >&2; exit 1; }
stage="$ports/sympy-stage"
site="$out/usr/lib/python3.14/site-packages"

install_stage() {
  mkdir -p "$site"
  local d
  for d in "$stage"/*; do rm -rf "${site:?}/$(basename "$d")"; cp -a "$d" "$site/"; done
}
up_to_date sympy "$(port sympy)/no-ctypes.patch" || true
if [ "$(cat "$ports/.sympy.built" 2>/dev/null)" = "$want" ] && [ -d "$stage/sympy" ]; then install_stage; exit 0; fi

rm -rf "$stage"; mkdir -p "$stage"
for w in "${wheels[@]}"; do
  read -r url sha <<< "$w"
  file="$(fetch_file "$url" "$sha")"
  python3 -I -c 'import sys, zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])' "$file" "$stage"
  dist="$(ls -d "$stage/$(basename "$url" | cut -d- -f1-2)".dist-info)"
  echo ossys > "$dist/INSTALLER"
  rm -f "$dist/RECORD" "$dist/entry_points.txt"
  printf 'Installed from its wheel\n  %s\n  sha256 %s\nby OSSys'"'"'s recipe toolchains/ports/sympy/build.sh, unchanged but for its tests and benchmarks, which are left out.\n' "$url" "$sha" > "$dist/SOURCE"
done
quietly "$ports/sympy-patch.log" patch -d "$stage" -p1 -i "$(port sympy)/no-ctypes.patch"
printf 'Changed by the recipe (no-ctypes.patch, beside it): sympy/external/gmpy.py takes the size of a C long from struct, not ctypes.\n' >> "$stage/sympy-1.14.0.dist-info/SOURCE"
# (A wheel's .data directory holds what goes outside site-packages: isympy's manual page.)
rm -rf "$stage"/*.data
find "$stage" -depth -type d \( -name tests -o -name benchmarks \) -exec rm -rf {} +
find "$stage" -name '*.pyi' -delete
for d in sympy mpmath; do
  quietly "$ports/sympy-compile-$d.log" "$build_python" -I -m compileall -f -q -j0 -o 0 --invalidation-mode unchecked-hash -d "/usr/lib/python3.14/site-packages/$d" "$stage/$d"
done
quietly "$ports/sympy-compile-isympy.log" "$build_python" -I -m compileall -f -q -o 0 --invalidation-mode unchecked-hash -d /usr/lib/python3.14/site-packages "$stage/isympy.py"
install_stage
mark_built sympy
echo "port: sympy 1.14.0 with mpmath 1.4.1 ($(du -sk "$stage" | cut -f1) KiB)"
