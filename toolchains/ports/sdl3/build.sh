#!/usr/bin/env bash
# SDL 3 (3.4.22), as a static library for games and media programs, with an OSSys back end of its own.
# Licence: zlib. It stands beside SDL 2 (toolchains/ports/sdl2), which is another library with other names and
# stays what its programs link. Nothing of it goes in the image: it is installed under .cache/ports/dev-threads,
# beside the threaded C library, for programs to link.
#
#   ossys-cc -pthread -I.cache/ports/dev-threads/include prog.c -L.cache/ports/dev-threads/lib -lSDL3 -lm
#
# or, in a CMake build with dev-threads as its CMAKE_FIND_ROOT_PATH, find_package(SDL3) and SDL3::SDL3. So linked, a
# program has the software renderer alone. OpenGL ES (SDL_GL_*, and SDL's "opengles2" renderer) is had by adding
#   -Wl,-u,eglGetDisplay -lGLESv2 -lEGL
# (SDL's references to EGL are weak, and a weak reference takes nothing from an archive: hence the -u).
#
# Threads only, for the reasons SDL 2's recipe gives.
#
# Built by SDL's own CMake as a cross build (a Linux without a machine's devices). Off: X11, Wayland, KMS/DRM,
# the offscreen (EGL) driver, Vulkan, desktop OpenGL, back ends loaded at run time, power, D-Bus, IBus, udev, io_uring, HIDAPI and
# the virtual joystick, cameras, the tray, every sound server, and the SDL GPU API: it has no back end for OpenGL
# ES, so SDL_CreateGPUDevice answers NULL with "SDL not built with GPU support" (its functions are still there to
# link, and SDL_CreateRenderer("gpu") fails alike). On: SDL_Renderer over OpenGL ES 2 ("opengles2", which
# SDL_CreateRenderer chooses first in a program that links it) and in software; audio drivers "dsp" (SDL's own OSS driver, on our
# /dev/dsp), "disk" and "dummy"; joysticks, haptics and sensors with their dummy drivers; files, storage, timers,
# processes (posix_spawn), pthreads; the dummy video driver; and ours.
#
# What this recipe adds to SDL (all of it in this directory, but for the hop):
#   src/video/ossys/     the OSSys video driver: "ossys" (the desktop) and "ossys_null" (no screen:
#                        SDL_VIDEO_DRIVER=ossys_null).
#   ../sdl2/src/video/ossys/SDL_ossyshop*   the last hop to the screen, which is SDL 2's driver's and is compiled here
#                        as it stands, over SDL_ossyscompat.h.
#   ossys.patch          the driver in SDL's build and its bootstrap table; SDL's dynamic API off (it would
#                        dlopen, and our programs are static); SDL_GetWindowSurface shown through shared
#                        memory and never by a texture; the "dsp" driver one blocking write
#                        a buffer, not a question every 10 ms; a background process started by posix_spawn and
#                        not a fork (so that a program may be linked with -ossys-sjlj).
# and packages/c/ossys.c (the C runtime under the generated bindings) is compiled into libSDL3.a.
#
# The programs in test/ are built into .cache/programs/sdl3; the image has show.c as /bin/posix/sdl3-show, which
# tests/e2e/sdl.spec.ts drives.
source "$(dirname "$0")/../lib.sh"

version=3.4.22
here="$(port sdl3)"
hop="$(port sdl2)/src/video/ossys"
export OSSYS_CC_THREADS=1
dev="$ports/dev-threads"
jobs="${SDL3_JOBS:-4}"
inputs=("$repo/.cache/sysroot-threads/.built-from" "$here/ossys.patch" "$here"/src/video/ossys/* "$hop"/SDL_ossyshop*
  "$repo/packages/c/ossys.c" "$repo/packages/c/include/ossys.h" "$repo/packages/c/include/ossys/abi.h" "$repo/packages/c/include/ossys/surface.h"
  "$dev/lib/libGLESv2.a")

build_tests() {
  local dir="$repo/.cache/programs/sdl3" t out
  mkdir -p "$dir"
  for t in "$here"/test/*.c; do
    out="$dir/$(basename "$t" .c).wasm"
    if [ ! -f "$out" ] || [ "$t" -nt "$out" ] || [ "$dev/lib/libSDL3.a" -nt "$out" ]; then
      "$CC" -pthread -O2 -Wall -Werror -Wl,--strip-all -I"$dev/include" -o "$out" "$t" -L"$dev/lib" -Wl,-u,eglGetDisplay -lSDL3 -lGLESv2 -lEGL -lm
      echo "built sdl3/$(basename "$out")"
    fi
  done
}

if up_to_date sdl3 "${inputs[@]}" && [ -f "$dev/lib/libSDL3.a" ]; then build_tests; exit 0; fi
command -v cmake >/dev/null && command -v ninja >/dev/null || { echo "port: sdl3: needs cmake and ninja (scripts/setup-dev.sh installs them)" >&2; exit 1; }

src="$(fetch "https://github.com/libsdl-org/SDL/releases/download/release-$version/SDL3-$version.tar.gz" 60311d7eb782ba4db8dcf29c01c25e04071973a464a31dd96016dcdbe3ec9427)"
cd "$src"
patch -s -p1 < "$here/ossys.patch"
mkdir -p src/video/ossys build
cp "$here"/src/video/ossys/* "$hop"/SDL_ossyshop* src/video/ossys/
cat > build/ossys.cmake <<END
# OSSys: a cross build with ossys-cc.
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
END
# (HAVE_LSXINTRIN_H, LoongArch's: found in clang's own headers, and nothing here can use it.)
quietly build/configure.log cmake -S . -B build -G Ninja -DCMAKE_TOOLCHAIN_FILE="$src/build/ossys.cmake" \
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS="-pthread -I$dev/include" -DCMAKE_C_FLAGS_RELEASE="-O2 -DNDEBUG" \
  -DCMAKE_INSTALL_PREFIX="$dev" -DCMAKE_INSTALL_LIBDIR=lib -DOSSYS_C="$repo/packages/c" \
  -DSDL_SHARED=OFF -DSDL_STATIC=ON -DSDL_TEST_LIBRARY=OFF -DSDL_TESTS=OFF -DSDL_EXAMPLES=OFF -DSDL_INSTALL_DOCS=OFF \
  -DSDL_DEPS_SHARED=OFF -DSDL_RPATH=OFF -DSDL_CCACHE=OFF -DSDL_ASSEMBLY=OFF -DHAVE_LSXINTRIN_H=OFF \
  -DSDL_UNIX_CONSOLE_BUILD=ON -DSDL_X11=OFF -DSDL_WAYLAND=OFF -DSDL_KMSDRM=OFF -DSDL_OFFSCREEN=OFF \
  -DSDL_VULKAN=OFF -DSDL_RENDER_VULKAN=OFF -DSDL_OPENGL=OFF -DSDL_OPENGLES=OFF -DSDL_GPU=OFF -DSDL_RENDER_GPU=OFF \
  -DSDL_CAMERA=OFF -DSDL_HIDAPI=OFF -DSDL_VIRTUAL_JOYSTICK=OFF -DSDL_POWER=OFF -DSDL_TRAY=OFF \
  -DSDL_LIBUDEV=OFF -DSDL_DBUS=OFF -DSDL_IBUS=OFF -DSDL_LIBURING=OFF \
  -DSDL_OSS=ON -DSDL_DISKAUDIO=ON -DSDL_DUMMYAUDIO=ON -DSDL_ALSA=OFF -DSDL_JACK=OFF -DSDL_PIPEWIRE=OFF -DSDL_PULSEAUDIO=OFF -DSDL_SNDIO=OFF
config="$(find build -name SDL_build_config.h | head -1)"
for want_on in SDL_AUDIO_DRIVER_OSS SDL_THREAD_PTHREAD SDL_VIDEO_DRIVER_OSSYS SDL_VIDEO_RENDER_OGL_ES2; do
  grep -q "^#define $want_on 1" "$config" || { echo "port: sdl3: configured without $want_on (see $src/build/configure.log)" >&2; exit 1; }
done
quietly build/build.log nice cmake --build build -j "$jobs"
quietly build/install.log cmake --install build
# OSSys's own additions (the desktop's menus and pictures), for programs that ask for them.
install -m 644 "$here/src/video/ossys/SDL_ossys.h" "$dev/include/SDL3/SDL_ossys.h"
mark_built sdl3
echo "port: sdl3 $version (threads) -> $dev/lib/libSDL3.a, $(( $(stat -c %s "$dev/lib/libSDL3.a") / 1024 )) KiB"
build_tests
