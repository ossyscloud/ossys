#!/usr/bin/env bash
# opusfile 0.12, Xiph's library for reading Ogg Opus files, as a static library for DOSBox Staging
# (components/ossys-dos), whose CD audio may be Opus files beside a CD image's .cue. Unpatched. Licence:
# BSD-3-Clause (COPYING).
#
# Threads only, as SDL is (toolchains/ports/sdl2): built with ossys-cc -pthread over libogg (toolchains/ports/libogg)
# and Opus (toolchains/ports/opus), and installed under .cache/ports/dev-threads with its opusfile.pc. No HTTP
# (opusurl, which wants OpenSSL), no examples, no documentation. Nothing of it goes in the image. Test: test/opus.c,
# built here into .cache/programs/opusfile and run by packages/personalities/test/ports.test.ts: a tone encoded by
# libopus into an Ogg stream by libogg, read back by opusfile.
source "$(dirname "$0")/../lib.sh"
here="$(port opusfile)"
"$(port libogg)/build.sh"
"$(port opus)/build.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=0.12
tests="$repo/.cache/programs/opusfile"
up_to_date opusfile "$repo/.cache/sysroot-threads/.built-from" "$here/test/opus.c" "$dev/lib/libopus.a" "$dev/lib/libogg.a" \
  && [ -f "$dev/lib/libopusfile.a" ] && [ -f "$tests/opus.wasm" ] && exit 0

# (Xiph's SHA256SUMS.txt beside the release names this checksum.)
src="$(fetch "https://downloads.xiph.org/releases/opus/opusfile-$version.tar.gz" 118d8601c12dd6a44f52423e68ca9083cc9f2bfe72da7a8c1acb22a80ae3550b)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared --disable-http \
  --disable-examples --disable-doc CFLAGS="-O2 -pthread" \
  DEPS_CFLAGS="-I$dev/include -I$dev/include/opus" DEPS_LIBS="-L$dev/lib -lopus -logg"
quietly build.log nice make -j4 libopusfile.la
quietly install.log make install-libLTLIBRARIES install-opusincludeHEADERS
# (Static only: a program asking pkg-config for opusfile, without --static, is given Opus and libogg too.)
sed 's/^Requires.private:/Requires:/' opusfile.pc | install -D -m 644 /dev/stdin "$dev/lib/pkgconfig/opusfile.pc"

mkdir -p "$tests"
"$CC" -pthread -O2 -I"$dev/include" -I"$dev/include/opus" "$here/test/opus.c" -L"$dev/lib" -lopusfile -lopus -logg -lm -o "$tests/opus.wasm"
mark_built opusfile
echo "port: opusfile $version (threads) -> $(( $(stat -c %s "$dev/lib/libopusfile.a") / 1024 )) KiB"
