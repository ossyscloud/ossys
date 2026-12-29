#!/usr/bin/env bash
# WebGPU's computing for programs (ADR 0167): the standard webgpu.h, Dawn's C++ over it (webgpu_cpp.h, which
# llama.cpp is written to), and libwebgpu.a, into .cache/ports/dev-threads (include/webgpu, lib, lib/pkgconfig/webgpu.pc);
# and /usr/bin/webgpuinfo, which says what graphics card programs have. With threads only: the helper that has the
# device shares the program's memory. The work is the POSIX personality's (packages/personalities/src/webgpu.ts).
#
# Licence: ours BSD-3-Clause; webgpu.h (the WebGPU-Native developers) and webgpu_cpp.h (the Dawn and Tint authors)
# BSD-3-Clause, both unchanged. gen.py writes the functions of webgpu.h that ossys_webgpu.c does not.
source "$(dirname "$0")/../lib.sh"
here="$(port webgpu)"
# (The commit of webgpu-headers that this release of Dawn's C++ is written to, as llama.cpp's own build for WASI pairs them.)
headers_commit=91beced212c8f9d3fa163b861851da5ebec741ad
header_url="https://raw.githubusercontent.com/webgpu-native/webgpu-headers/91beced212c8f9d3fa163b861851da5ebec741ad/webgpu.h" header_sha=7c97390ad50753259109fa5afdf26d6a586a3bad456133be3eb2ab3ac299b180
dawn_url="https://github.com/google/dawn/releases/download/v20260908.214631/dawn-headers-94c3c9cc0d5fb2e85aebb370fa8d37b71aa34655.tar.gz" dawn_sha=b8fad919ef0fe396aff97d0910844884d73f4dc8ab139da59623a7fadefa9b76
dev="$ports/dev-threads"
stage="$out/usr/share/doc/webgpuinfo"
up_to_date webgpu "$here"/*.c "$here"/*.h "$here/gen.py" "$repo/.cache/sysroot-threads/.built-from" && [ -f "$dev/lib/libwebgpu.a" ] && [ -x "$out/usr/bin/webgpuinfo" ] && exit 0

work="$ports/webgpu-build"
rm -rf "$work" && mkdir -p "$work/include/webgpu" "$work/dawn"
header="$ports/webgpu-${headers_commit:0:12}.h" dawn="$ports/$(basename "$dawn_url")"
[ -f "$header" ] || curl -fsSL -o "$header" "$header_url"
[ -f "$dawn" ] || curl -fsSL -o "$dawn" "$dawn_url"
printf '%s  %s\n' "$header_sha" "$header" "$dawn_sha" "$dawn" | sha256sum -c - >/dev/null
tar -xzf "$dawn" -C "$work/dawn" --strip-components=3 dawn-headers/include/webgpu_upstream/webgpu
cp "$header" "$work/include/webgpu/webgpu.h"
cp "$work"/dawn/webgpu/webgpu_{cpp,cpp_chained_struct,cpp_print,enum_class_bitmasks}.h "$here/ossys.h" "$work/include/webgpu/"

python3 -I "$here/gen.py" "$work/include/webgpu/webgpu.h" "$here/ossys_webgpu.c" "$work/gen.c"
flags=(-pthread -O2 -Wall -Wextra -Werror -I"$work/include" -I"$here")
"$CC" "${flags[@]}" -c "$here/ossys_webgpu.c" -o "$work/ossys_webgpu.o"
"$CC" "${flags[@]}" -c "$work/gen.c" -o "$work/gen.o"
mkdir -p "$dev/include" "$dev/lib/pkgconfig"
rm -f "$dev/lib/libwebgpu.a"
"$AR" rcs "$dev/lib/libwebgpu.a" "$work/ossys_webgpu.o" "$work/gen.o"
rm -rf "$dev/include/webgpu" && cp -r "$work/include/webgpu" "$dev/include/webgpu"
cat > "$dev/lib/pkgconfig/webgpu.pc" <<END
prefix=$dev
includedir=\${prefix}/include
libdir=\${prefix}/lib

Name: webgpu
Description: WebGPU's computing for OSSys, by the browser
Version: 1.0
Cflags: -I\${includedir}
Libs: -L\${libdir} -lwebgpu
END
mkdir -p "$out/usr/bin"
"$CC" "${flags[@]}" -Wl,--strip-all -o "$out/usr/bin/webgpuinfo" "$here/webgpuinfo.c" "$dev/lib/libwebgpu.a"
rm -rf "$stage" && mkdir -p "$stage"
{
  echo "webgpu.h (in /usr/bin/webgpuinfo and what else is linked with libwebgpu.a): Copyright 2019-2023 WebGPU-Native developers."
  echo "webgpu_cpp.h (in the llama.cpp programs, which are written to it): Copyright 2017-2026 The Dawn & Tint Authors."
  echo "Both under the BSD-3-Clause licence; the library itself is OSSys's own, under the same."
  sed -n '2,/^$/{s,^// \{0,1\},,;p}' "$work/include/webgpu/webgpu_cpp.h"
} > "$stage/LICENSE"
mark_built webgpu
echo "port: webgpu -> $dev/lib/libwebgpu.a ($(( $(stat -c %s "$dev/lib/libwebgpu.a") / 1024 )) KiB), webgpuinfo $(( $(stat -c %s "$out/usr/bin/webgpuinfo") / 1024 )) KiB"
