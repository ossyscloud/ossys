#!/usr/bin/env bash
# llama.cpp 1.2.0: small language models run on the computer itself, by its processor or its graphics card.
# /usr/bin/llama-completion (text in, text out: what /bin/ask runs), /usr/bin/llama-bench (how fast a model is here) and
# /usr/bin/llama-talk (a model held for a conversation, by the processor: what !Angus runs; talk.cpp beside this, OSSys's
# own, BSD-3-Clause). No model is in the image or fetched
# here: docs/ref/ports.md, "llama.cpp".
#
# Licence: MIT; in the programs too: JSON for Modern C++ and cpp-httplib (MIT), subprocess.h (public domain).
#
# With threads and WebAssembly SIMD; the SIMD kernels are upstream's (ggml/src/ggml-cpu/arch/wasm). ossys.patch says
# what is changed. Upstream's llama-cli is not built: since 1.0 it is a client of an HTTP server that it starts in
# itself. Left out with it: the server and its web pages, TLS (so -hf and --model-url reach nothing by https:),
# starting other processes, OpenMP, every back end but the processor's and WebGPU's.
#
# WebGPU's (ADR 0167) is upstream's as it is, shaders and all, on OSSys's libwebgpu.a (toolchains/ports/webgpu): the
# way upstream's own build for WASI does it, with a DawnConfig.cmake that names another library than Dawn. Where
# programs have no graphics card the back end finds no device, and the processor does it all as before.
#
# About two minutes at four jobs.
source "$(dirname "$0")/../lib.sh"
version=1.2.0
here="$(port llama-cpp)"
OSSYS_PORT_THREADS=1 "$(port libcxx)/build.sh"
"$(port webgpu)/build.sh"
export OSSYS_CC_THREADS=1
stage="$out/usr/share/doc/llama-cpp"
up_to_date llama-cpp "$repo/.cache/sysroot-threads/.built-from" "$here/ossys.patch" "$here/talk.cpp" "$ports/dev-threads/lib/libwebgpu.a" && [ -x "$out/usr/bin/llama-talk" ] && exit 0
command -v cmake >/dev/null && command -v ninja >/dev/null || { echo "port: llama-cpp: needs cmake and ninja (scripts/setup-dev.sh installs them)" >&2; exit 1; }

url="https://github.com/ggml-org/llama.cpp/archive/refs/tags/v$version.tar.gz" sha=37b7738ab4410424bc0534720c39b9cfd0157f2ee99f971b2428f512c386f895
file="$ports/llama.cpp-$version.tar.gz" src="$ports/llama.cpp-$version"
[ -f "$file" ] || curl -fsSL -o "$file" "$url"
echo "$sha  $file" | sha256sum -c - >/dev/null
rm -rf "$src" && mkdir -p "$src/build" && tar -xzf "$file" -C "$src" --strip-components=1
patch -s -d "$src" -p1 < "$here/ossys.patch"
# (llama-talk is linked by its CMake, so with whichever back ends the library has; llama-common has the reader of models' templates.)
cp "$here/talk.cpp" "$src/talk.cpp"
cat >> "$src/CMakeLists.txt" <<'END'
add_executable(llama-talk talk.cpp)
target_include_directories(llama-talk PRIVATE vendor common ${CMAKE_FIND_ROOT_PATH}/include)
target_link_libraries(llama-talk PRIVATE llama-common llama)
target_compile_features(llama-talk PRIVATE cxx_std_17)
END
cat > "$src/build/ossys.cmake" <<END
# OSSys: a cross build with ossys-cc.
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR wasm32)
set(CMAKE_C_COMPILER "$CC")
set(CMAKE_CXX_COMPILER "$repo/toolchains/musl/ossys-c++")
set(CMAKE_AR "$AR")
set(CMAKE_RANLIB "$RANLIB")
set(CMAKE_FIND_ROOT_PATH "$ports/dev-threads")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)
END
mkdir -p "$src/build/dawn"
cat > "$src/build/dawn/DawnConfig.cmake" <<END
add_library(dawn::webgpu_dawn STATIC IMPORTED)
set_target_properties(dawn::webgpu_dawn PROPERTIES IMPORTED_LOCATION "$ports/dev-threads/lib/libwebgpu.a" INTERFACE_INCLUDE_DIRECTORIES "$ports/dev-threads/include")
END
# (The build number and commit are given: its CMake would ask git, which would name OSSys's.)
# (Relaxed SIMD, which Chromium has since 114 and Firefox 159 has: 1.7 times as fast with it, 29 Dec 2026.)
simd="-pthread -msimd128 -mrelaxed-simd"
quietly "$src/build/configure.log" cmake -S "$src" -B "$src/build" -G Ninja -DCMAKE_TOOLCHAIN_FILE="$src/build/ossys.cmake" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_SKIP_RPATH=ON -DCMAKE_C_FLAGS="$simd" -DCMAKE_CXX_FLAGS="$simd -fexceptions -Wno-constant-conversion" \
  -DCMAKE_EXE_LINKER_FLAGS="-pthread -Wl,--strip-all" -DBUILD_SHARED_LIBS=OFF \
  -DLLAMA_BUILD_NUMBER=0 -DLLAMA_BUILD_COMMIT="v$version" -DLLAMA_BUILD_IS_DEV=OFF -DLLAMA_ALL_WARNINGS=OFF \
  -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_CCACHE=OFF -DGGML_WEBGPU=ON -DDawn_DIR="$src/build/dawn" -DLLAMA_OPENSSL=OFF -DLLAMA_SUBPROCESS=OFF -DLLAMA_USE_PREBUILT_UI=OFF \
  -DLLAMA_BUILD_SERVER=OFF -DLLAMA_BUILD_APP=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF
quietly "$src/build/build.log" nice cmake --build "$src/build" -j "${LLAMA_JOBS:-4}" --target llama-completion llama-bench llama-talk
for p in llama-completion llama-bench llama-talk; do install -D -m 755 "$src/build/bin/$p" "$out/usr/bin/$p"; done
rm -rf "$stage" && mkdir -p "$stage"
install -m 644 "$src/LICENSE" "$stage/LICENSE"
install -m 644 "$src/licenses/LICENSE-jsonhpp" "$stage/JSON.LICENSE"
install -m 644 "$src/vendor/cpp-httplib/LICENSE" "$stage/cpp-httplib.LICENSE"
cat > "$stage/SOURCE" <<END
llama.cpp $version, as built for OSSys: /usr/bin/llama-completion, /usr/bin/llama-bench and
/usr/bin/llama-talk (OSSys's own program, BSD-3-Clause, on llama.cpp's library: talk.cpp).

  The source:  $url
               SHA-256 $sha

Licence: MIT (LICENSE). The programs also contain JSON for Modern C++ (MIT: JSON.LICENSE), cpp-httplib (MIT:
cpp-httplib.LICENSE) and subprocess.h (public domain), all from the same release, and are linked statically with musl
(MIT), with libwebgpu.a (BSD-3-Clause: /usr/share/doc/webgpuinfo) and with libc++, libc++abi and compiler-rt (Apache-2.0 WITH LLVM-exception).
OSSys changed seven files of the release: toolchains/ports/llama-cpp/ossys.patch, in the archive
/usr/share/doc/ossys-source/ossys-ports.tar.xz. The recipe, toolchains/ports/llama-cpp/build.sh, is there too,
with talk.cpp.
No language model comes with them.
END
mark_built llama-cpp
echo "port: llama-cpp $version: llama-completion $(( $(stat -c %s "$out/usr/bin/llama-completion") / 1024 )) KiB, llama-talk $(( $(stat -c %s "$out/usr/bin/llama-talk") / 1024 )) KiB, llama-bench $(( $(stat -c %s "$out/usr/bin/llama-bench") / 1024 )) KiB"
