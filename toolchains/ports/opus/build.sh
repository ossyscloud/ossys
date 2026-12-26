#!/usr/bin/env bash
# Opus 1.6.1, the audio codec, as a static library for opusfile (toolchains/ports/opusfile), which DOSBox Staging
# (components/ossys-dos) uses for CD audio tracks kept as Opus files beside a CD image's .cue. Unpatched. Licence:
# BSD-3-Clause (COPYING), with the patent licences its COPYING names.
#
# Threads only, as SDL is (toolchains/ports/sdl2): built with ossys-cc -pthread and installed under
# .cache/ports/dev-threads, with its opus.pc. Floating point, no intrinsics (WebAssembly has none it knows), no
# programs, no documentation. Nothing of it goes in the image. Tested through opusfile's test.
source "$(dirname "$0")/../lib.sh"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=1.6.1
up_to_date opus "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libopus.a" ] && exit 0

# (Xiph's SHA256SUMS.txt beside the release names this checksum.)
src="$(fetch "https://downloads.xiph.org/releases/opus/opus-$version.tar.gz" 6ffcb593207be92584df15b32466ed64bbec99109f007c82205f0194572411a1)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared --disable-extra-programs \
  --disable-doc --disable-intrinsics --disable-rtcd --disable-asm --disable-stack-protector CFLAGS="-O2 -pthread"
quietly build.log nice make -j4 libopus.la
quietly install.log make install-libLTLIBRARIES install-pkgincludeHEADERS install-pkgconfigDATA
mark_built opus
echo "port: opus $version (threads) -> $(( $(stat -c %s "$dev/lib/libopus.a") / 1024 )) KiB"
