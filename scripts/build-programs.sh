#!/usr/bin/env bash
# Compiles programs/*.c with the pinned wasi-sdk into .cache/programs/ (a container volume).
# `pnpm image` then packs them into the system image as /bin/<name>.
set -euo pipefail
cd "$(dirname "$0")/.."

: "${WASI_SDK_PATH:?WASI_SDK_PATH is not set: source the env.sh scripts/setup-dev.sh wrote}"
out=.cache/programs
mkdir -p "$out"

for src in programs/*.c; do
  name="$(basename "$src" .c)"
  if [ ! -f "$out/$name.wasm" ] || [ "$src" -nt "$out/$name.wasm" ]; then
    "$WASI_SDK_PATH/bin/clang" --target=wasm32-wasip1 -O2 -Wall -Wextra -Werror -Wl,--strip-all -o "$out/$name.wasm" "$src"
    echo "built $name.wasm"
  fi
done

# The same sources again as POSIX programs, against our musl port. Not in the image yet:
# the tests run them to exercise the POSIX personality.
mkdir -p "$out/posix"
# A source whose first line is "// build: <flags>" is built with those flags: -pthread for a program
# with threads, -lossys_sem for named semaphores in one without.
# Both come from the threaded libc's build.
# (-dynamic, for a program that loads libraries, comes from build-dl.sh.)
# A source may #include another (dltest-threads.c is dltest.c with threads): it is rebuilt when that changes.
for src in programs/*.c programs/posix/*.c; do
  [ -f "$src" ] || continue
  name="$(basename "$src" .c)"
  flags=()
  stamp=.cache/sysroot/.built-from
  if head -1 "$src" | grep -q '^// build: '; then read -r -a flags <<< "$(head -1 "$src" | sed 's|^// build: ||')"; stamp=.cache/sysroot/.dl-built-from; fi
  included="$(sed -n 's|^#include "\(.*\.c\)"$|\1|p' "$src")"
  # (One built with the C bindings is rebuilt when they change: a method is bound by its interface's whole version.)
  bindings=0
  if [[ " ${flags[*]-} " == *packages/c/* ]]; then
    for dep in packages/c/*.c packages/c/*.h packages/c/include/*.h packages/c/include/ossys/*.h; do [ "$dep" -nt "$out/posix/$name.wasm" ] && bindings=1; done
  fi
  # (A wait-path list beside it, <name>.freeze or <name>-<variant>.freeze: built once with each, as <name>.wasm or <name>-<variant>.wasm.)
  lists=("")
  for list in "${src%.c}".freeze "${src%.c}"-*.freeze; do [ -f "$list" ] && lists+=("$list"); done
  [ ${#lists[@]} -gt 1 ] && [ -f "${src%.c}.freeze" ] && lists=("${lists[@]:1}")
  for list in "${lists[@]}"; do
    bin="$out/posix/$name.wasm"
    [ -n "$list" ] && bin="$out/posix/$(basename "$list" .freeze).wasm"
  if [ ! -f "$bin" ] || [ "$src" -nt "$bin" ] || [ "$stamp" -nt "$bin" ] || [ toolchains/musl/revision -nt "$bin" ] || [ "$bindings" = 1 ] || { [ -n "$list" ] && [ "$list" -nt "$bin" ]; } \
     || { [ -n "$included" ] && [ "$(dirname "$src")/$included" -nt "$bin" ]; }; then
    OSSYS_CC_FREEZE_LIST="$list" ./toolchains/musl/ossys-cc -O2 -Wall -Wextra -Werror -Wl,--strip-all ${flags[@]+"${flags[@]}"} -o "$bin" "$src"
    echo "built posix/$(basename "$bin")"
  fi
  done
done

# The libraries the dynamic-linking test loads, from programs/posix/dl:
# built with `ossys-cc -dynamic -fPIC -shared`, without threads and with (-threads.so). libdltest needs libdlbase,
# libdllate libdlnext.
mkdir -p "$out/posix/lib"
for flavour in "" -threads; do
  for name in libdlbase libdltest libdlnext libdllate libdlother; do
    src=programs/posix/dl/$name.c lib="$out/posix/lib/$name$flavour.so"
    if [ ! -f "$lib" ] || [ "$src" -nt "$lib" ] || [ .cache/sysroot/.dl-built-from -nt "$lib" ] || [ toolchains/musl/revision -nt "$lib" ]; then
      flags=()
      [ -n "$flavour" ] && flags+=(-pthread)
      [ "$name" = libdltest ] && flags+=(-L"$out/posix/lib" "-ldlbase$flavour")
      [ "$name" = libdllate ] && flags+=(-L"$out/posix/lib" "-ldlnext$flavour")
      ./toolchains/musl/ossys-cc -O2 -Wall -Wextra -Werror -dynamic -fPIC -shared ${flags[@]+"${flags[@]}"} -o "$lib" "$src"
      echo "built posix/lib/$name$flavour.so"
    fi
  done
done

# Programs that belong to the system itself (not tests): POSIX programs installed in /bin.
mkdir -p "$out/system"
for src in programs/system/*.c; do
  name="$(basename "$src" .c)"
  # (A "// build: <flags>" first line as above: fetchd has threads and the C bindings.)
  flags=()
  stamp=.cache/sysroot/.built-from
  if head -1 "$src" | grep -q '^// build: '; then read -r -a flags <<< "$(head -1 "$src" | sed 's|^// build: ||')"; stamp=.cache/sysroot/.dl-built-from; fi
  newer=0
  for dep in "$src" "$stamp" toolchains/musl/revision programs/system/*.h $([ ${#flags[@]} -gt 0 ] && echo packages/c/*.c packages/c/*.h packages/c/include/*.h packages/c/include/ossys/*.h); do [ "$dep" -nt "$out/system/$name.wasm" ] && newer=1; done
  if [ ! -f "$out/system/$name.wasm" ] || [ "$newer" = 1 ]; then
    ./toolchains/musl/ossys-cc -O2 -Wall -Wextra -Werror -Wl,--strip-all ${flags[@]+"${flags[@]}"} -o "$out/system/$name.wasm" "$src"
    echo "built system/$name.wasm"
  fi
done

# Applications written in C (packages/apps/!Name/!Run.c): compiled with the C
# bindings and their runtime (packages/c) into .cache/apps/!Name/!Run, which `pnpm image` installs
# as the application's !Run in place of the source. A large application is several files: every
# other .c beside its !Run.c is compiled with it, and its own .h files are among what it is built from.
# An application whose !Run is a script that runs its program has !RunImage.c in
# place of !Run.c, and is built the same way into its !RunImage.
# (Applications in a plain directory of Apps, such as Internet, are built under its name.)
for src in packages/apps/*/'!Run.c' packages/apps/*/'!RunImage.c' packages/apps/*/*/'!Run.c' packages/apps/*/*/'!RunImage.c'; do
  [ -f "$src" ] || continue
  app="$(dirname "$src")"
  app="${app#packages/apps/}"
  mkdir -p ".cache/apps/$app"
  bin=".cache/apps/$app/$(basename "$src" .c)"
  newer=0
  dir="$(dirname "$src")"
  # (A wait-path list beside it, !RunImage.freeze: its waits can be frozen.)
  list="${src%.c}.freeze"
  [ -f "$list" ] || list=""
  for dep in "$dir"/*.c "$dir"/*.h "$dir"/*.freeze packages/c/*.c packages/c/*.h packages/c/include/*.h packages/c/include/ossys/*.h .cache/sysroot/.built-from toolchains/musl/revision; do [ -f "$dep" ] && [ "$dep" -nt "$bin" ] && newer=1; done
  if [ ! -f "$bin" ] || [ "$newer" = 1 ]; then
    OSSYS_CC_FREEZE_LIST="$list" ./toolchains/musl/ossys-cc -O2 -Wall -Wextra -Werror -Wl,--strip-all -Ipackages/c/include -o "$bin" "$dir"/*.c packages/c/ossys.c packages/c/wimp.c packages/c/templates.c packages/c/toolbox.c
    echo "built apps/$app/$(basename "$bin")"
  fi
done
