#!/usr/bin/env bash
# qpdf 12.4.3 (Jay Berkenbilt and others; Apache-2.0: LICENSE.txt, NOTICE.md), the PDF transformer: /usr/bin/qpdf
# (merge, split by pages, rotate, encrypt and decrypt, linearise, QDF), /usr/bin/fix-qdf and /usr/bin/zlib-flate.
# A separate program, shipped with its licence and a note of its source in /usr/share/doc/qpdf. Unchanged.
#
# C++ with exceptions (qpdf reports every error by one). Its only setjmp is Pl_DCT's, around libjpeg's
# decompressor (libjpeg reports errors by calling back, and qpdf longjmps out): it never forks, so it is built with
# -ossys-sjlj, its setjmp and longjmp on WebAssembly's exceptions beside C++'s, and no Asyncify. Unthreaded (qpdf
# uses no threads), against the zlib and libjpeg ports in .cache/ports/dev. Crypto is qpdf's own (its native
# provider: RC4, AES, MD5 and SHA-2 written in qpdf), so neither OpenSSL nor GnuTLS is linked; random numbers come
# from /dev/urandom.
#
# Built by its own CMake and ninja (the build machine's) as a cross build, the toolchain file naming ossys-cc and
# ossys-c++; only the three programs, linked statically against libqpdf.
source "$(dirname "$0")/../lib.sh"
"$(port zlib)/build.sh"
"$(port libjpeg)/build.sh"
"$(port libcxx)/build.sh"

version=12.4.3
sha=c65364f01a47bdbbe3347288fcb47974138192b780827ef815fc677429733563
url="https://github.com/qpdf/qpdf/releases/download/v$version/qpdf-$version.tar.gz"
dev="$ports/dev"
up_to_date qpdf "$dev/lib/libz.a" "$dev/lib/libjpeg.a" "$repo/toolchains/musl/dl/sjlj.c" "$repo/toolchains/musl/dl/sjlj-cleanups.ts" && [ -x "$out/usr/bin/qpdf" ] && exit 0
command -v cmake >/dev/null && command -v ninja >/dev/null || { echo "port: qpdf: needs cmake and ninja (scripts/setup-dev.sh installs them)" >&2; exit 1; }

src="$(fetch "$url" "$sha")"
cd "$src"
[ "$(cat libqpdf/*.cc | grep -c 'setjmp(')" = 1 ] || { echo "port: qpdf: a setjmp other than Pl_DCT's; check -ossys-sjlj still fits" >&2; exit 1; }

export OSSYS_CC_SJLJ=1 OSSYS_CXX_EXCEPTIONS=1
build="$src/build-ossys"
mkdir -p "$build"
cat > "$build/ossys.cmake" <<EOF
# Written by toolchains/ports/qpdf/build.sh: OSSys as CMake's target.
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR wasm32)
set(CMAKE_C_COMPILER "$CC")
set(CMAKE_CXX_COMPILER "$repo/toolchains/musl/ossys-c++")
set(CMAKE_AR "$AR")
set(CMAKE_RANLIB "$RANLIB")
set(CMAKE_FIND_ROOT_PATH "$dev")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)
# (CMake learns the size of a pointer by linking with -v, which ossys-c++ hands to clang unchanged: told here.)
set(CMAKE_SIZEOF_VOID_P 4)
set(CMAKE_C_SIZEOF_DATA_PTR 4)
set(CMAKE_CXX_SIZEOF_DATA_PTR 4)
EOF
quietly "$build/configure.log" env -u PKG_CONFIG cmake -S "$src" -B "$build" -G Ninja \
  -DCMAKE_TOOLCHAIN_FILE="$build/ossys.cmake" -DCMAKE_BUILD_TYPE=Release -DCMAKE_SKIP_RPATH=ON \
  -DCMAKE_C_FLAGS="-O2" -DCMAKE_CXX_FLAGS="-O2 -fexceptions" -DCMAKE_EXE_LINKER_FLAGS="-fexceptions -Wl,--gc-sections -Wl,--strip-all" \
  -DBUILD_SHARED_LIBS=OFF -DBUILD_STATIC_LIBS=ON -DBUILD_DOC=OFF -DUSE_IMPLICIT_CRYPTO=OFF -DREQUIRE_CRYPTO_NATIVE=ON \
  -DSTATIC_JPEG=ON -DLIBJPEG_H_PATH="$dev/include" -DLIBJPEG_LIB_PATH="$dev/lib/libjpeg.a" \
  -DZLIB_H_PATH="$dev/include" -DZLIB_LIB_PATH="$dev/lib/libz.a" -DPKG_CONFIG_EXECUTABLE=false \
  -DINSTALL_PKGCONFIG=OFF -DINSTALL_CMAKE_PACKAGE=OFF -DINSTALL_EXAMPLES=OFF
quietly "$build/build.log" nice ninja -C "$build" -j"${QPDF_JOBS:-6}" qpdf fix-qdf zlib-flate

mkdir -p "$out/usr/bin"
for t in qpdf/qpdf qpdf/fix-qdf zlib-flate/zlib-flate; do install -m 755 "$build/$t" "$out/usr/bin/${t#*/}"; done
doc="$out/usr/share/doc/qpdf"
rm -rf "$doc" && mkdir -p "$doc"
install -m 644 -t "$doc" LICENSE.txt NOTICE.md README.md
cat > "$doc/SOURCE" <<EOT
qpdf $version, as built for OSSys: /usr/bin/qpdf, /usr/bin/fix-qdf and /usr/bin/zlib-flate.
Licence: Apache-2.0 (LICENSE.txt; NOTICE.md).
Source: $url
SHA-256: $sha
Built unchanged by toolchains/ports/qpdf/build.sh in OSSys's source tree (its own CMake, a static libqpdf, the
native crypto provider), against zlib and libjpeg (IJG release 10), which are linked in.
EOT
mark_built qpdf
echo "port: qpdf $version: qpdf $(( $(stat -c %s "$out/usr/bin/qpdf") / 1024 )) KiB, fix-qdf $(( $(stat -c %s "$out/usr/bin/fix-qdf") / 1024 )) KiB, zlib-flate $(( $(stat -c %s "$out/usr/bin/zlib-flate") / 1024 )) KiB"
