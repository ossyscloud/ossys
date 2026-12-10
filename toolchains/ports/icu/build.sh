#!/usr/bin/env bash
# ICU 79.1 (International Components for Unicode, ICU4C) as static libraries for programs that
# link it: libicuuc (strings, properties, normalisation, break iteration, conversion), libicui18n
# (formatting, time zones; collation has no data here), libicuio and libicudata (the data, compiled in). Licence:
# the Unicode Licence v3 (LICENSE, with the notices of what ICU carries), shipped by a program
# that links it. Threads only, as SDL and the games that use it are: built with ossys-c++
# -pthread into .cache/ports/dev-threads. Nothing in the image.
#
# A cross build: ICU's data is compiled by ICU's own tools (genrb, gencnval, pkgdata, ...), so
# ICU is first built for the build machine with gcc into .cache/ports/icu-host, and the build for
# OSSys is pointed at it (--with-cross-build), as ICU's own cross builds are.
#
# The data is a filtered build (ICU's data filter, filter.json beside this file), from the
# release's data sources (icu4c-79.1-data.zip; the source tarball carries only the prebuilt
# whole .dat): the locales of about forty-five languages, without the break-iteration dictionaries
# (Chinese, Japanese, Thai, ... word breaking falls back to rules), the conversion tables (UTF-8,
# UTF-16, UTF-32, ASCII and Latin-1 are algorithmic and stay), collation (its root table and the
# locales' tailorings: a Collator cannot be made), transliteration, character names,
# spelled-out numbers and the display names of units, currencies, languages, regions and zones.
# The data is a C array (genccode's C form, not the gcc assembly ICU uses on Linux).
#
# A program links -licui18n -licuuc -licudata (the ones it uses), with ossys-c++ -pthread.
source "$(dirname "$0")/../lib.sh"
OSSYS_PORT_THREADS=1 "$(port libcxx)/build.sh"
export OSSYS_CC_THREADS=1
here="$(port icu)"
dev="$ports/dev-threads" version=79.1
# test: the test program, built against the libraries into .cache/programs/icu (for test/run.ts).
test_program() {
  local dir="$repo/.cache/programs/icu"
  mkdir -p "$dir"
  [ -f "$dir/icutest.wasm" ] && [ "$dir/icutest.wasm" -nt "$here/test/icutest.cc" ] && [ "$dir/icutest.wasm" -nt "$dev/lib/libicudata.a" ] && return
  nice "$repo/toolchains/musl/ossys-c++" -pthread -O2 -Wall -Werror -Wl,--strip-all -I"$dev/include" -o "$dir/icutest.wasm" "$here/test/icutest.cc" \
    -L"$dev/lib" -licui18n -licuuc -licudata
  echo "built icu/icutest.wasm ($(( $(stat -c %s "$dir/icutest.wasm") / 1024 )) KiB)"
}
up_to_date icu "$repo/.cache/sysroot-threads/.built-from" "$here/filter.json" && [ -f "$dev/lib/libicudata.a" ] && { test_program; exit 0; }

src="$(fetch "https://github.com/unicode-org/icu/releases/download/release-$version/icu4c-$version-sources.tgz" \
  06fa63ecb521048f8082f12ad988f6b678d90cbd88aafce24cbc94902b191d99)"
data="$ports/icu4c-$version-data.zip"
[ -f "$data" ] || curl -fsSL -o "$data" "https://github.com/unicode-org/icu/releases/download/release-$version/icu4c-$version-data.zip"
echo "b3a430009bb5fab77b1a4b98fab85cc8f887e26d4e4166121724298ae14d7224  $data" | sha256sum -c - >/dev/null
# (The zip's data/ replaces source/data: the same build files, with the sources of every item.)
rm -rf "$src/source/data"
python3 -I -c "
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
for m in z.infolist():
    if m.filename.startswith('/') or '..' in m.filename.split('/'): sys.exit('bad name ' + m.filename)
z.extractall(sys.argv[2])" "$data" "$src/source"
[ -f "$src/source/data/locales/root.txt" ] || { echo "port: icu: the data zip has changed" >&2; exit 1; }
export ICU_DATA_FILTER_FILE="$here/filter.json"

# --- For the build machine: the tools the data is made with. ---
# (Kept between builds of the same version: only its programs and config/icucross.mk are used.)
hostdir="$ports/icu-host"
if [ "$(cat "$hostdir/.version" 2>/dev/null)" != "$version" ] || [ ! -x "$hostdir/bin/pkgdata" ]; then
  rm -rf "$hostdir" && mkdir -p "$hostdir"
  (cd "$hostdir" && quietly configure.log env -u CC -u CXX -u AR -u RANLIB -u PKG_CONFIG CC=gcc CXX=g++ \
    "$src/source/configure" --disable-tests --disable-samples --disable-extras --disable-icuio --disable-layoutex)
  (cd "$hostdir" && quietly build.log nice make -j4)
  echo "$version" > "$hostdir/.version"
fi

# --- For OSSys. ---
build="$ports/icu-build"
rm -rf "$build" && mkdir -p "$build"
cd "$build"
quietly configure.log "$src/source/configure" "${host_args[@]}" --prefix="$dev" --with-cross-build="$hostdir" \
  --enable-static --disable-shared --disable-tools --disable-tests --disable-samples --disable-extras --disable-dyload \
  --with-data-packaging=static \
  CXX="$repo/toolchains/musl/ossys-c++" CFLAGS="-O2 -pthread" CXXFLAGS="-O2 -pthread" CPPFLAGS="-DU_HAVE_MMAP=0"
# pkgdata writes the data as C (-w, --without-assembly), not as gcc assembly or an ELF object, which
# would be for the build machine's CPU.
sed -i 's/^GENCCODE_ASSEMBLY *=.*/GENCCODE_ASSEMBLY =/' icudefs.mk config/Makefile.inc
grep -q '^GENCCODE_ASSEMBLY =$' icudefs.mk || { echo "port: icu: icudefs.mk has changed" >&2; exit 1; }
quietly build.log nice make -j4 PKGDATA_OPTS="-O $build/data/icupkg.inc -w"
rm -rf "$dev"/include/unicode "$dev"/lib/libicu*.a
quietly install.log make install
install -D -m 644 "$src/LICENSE" "$dev/share/doc/icu/LICENSE"
mark_built icu
test_program
echo "port: icu $version (threads) -> data $(( $(stat -c %s "$dev/lib/libicudata.a") / 1024 )) KiB, uc $(( $(stat -c %s "$dev/lib/libicuuc.a") / 1024 )) KiB, i18n $(( $(stat -c %s "$dev/lib/libicui18n.a") / 1024 )) KiB"
