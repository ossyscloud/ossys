#!/usr/bin/env bash
# SpeexDSP 1.2.1, Xiph's resampler (and preprocessor, echo canceller, jitter buffer), as a static
# library for DOSBox Staging's mixer (components/ossys-dos), which resamples each emulated device's
# sound to the output's rate with it. Unpatched. Licence: BSD-3-Clause (COPYING).
#
# Threads only, as SDL is (toolchains/ports/sdl2): built with ossys-cc -pthread and installed under
# .cache/ports/dev-threads, with its speexdsp.pc. Floating point, no SIMD, no examples. Nothing of it
# goes in the image. Test: test/resample.c, built here into .cache/programs/speexdsp and run by
# packages/personalities/test/ports.test.ts.
source "$(dirname "$0")/../lib.sh"
here="$(port speexdsp)"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads" version=1.2.1
tests="$repo/.cache/programs/speexdsp"
up_to_date speexdsp "$repo/.cache/sysroot-threads/.built-from" "$here/test/resample.c" && [ -f "$dev/lib/libspeexdsp.a" ] && [ -f "$tests/resample.wasm" ] && exit 0

# (Xiph's SHA256SUMS.txt beside the release names this checksum.)
src="$(fetch "https://downloads.xiph.org/releases/speex/speexdsp-$version.tar.gz" 8c777343e4a6399569c72abc38a95b24db56882c83dbdb6c6424a5f4aeb54d3d)"
cd "$src"
quietly configure.log ./configure "${host_args[@]}" --prefix="$dev" --enable-static --disable-shared --disable-examples \
  --disable-neon --disable-sse CFLAGS="-O2 -pthread"
quietly build.log nice make -j4 -C libspeexdsp libspeexdsp.la
quietly install.log make -C libspeexdsp install
quietly install-headers.log make -C include install
install -D -m 644 speexdsp.pc "$dev/lib/pkgconfig/speexdsp.pc"

mkdir -p "$tests"
"$CC" -pthread -O2 -I"$dev/include" "$here/test/resample.c" -L"$dev/lib" -lspeexdsp -lm -o "$tests/resample.wasm"
mark_built speexdsp
echo "port: speexdsp $version (threads) -> $(( $(stat -c %s "$dev/lib/libspeexdsp.a") / 1024 )) KiB"
