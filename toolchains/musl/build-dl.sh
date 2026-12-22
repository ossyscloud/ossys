#!/usr/bin/env bash
# Builds what dynamic linking adds to both sysroots:
#   lib/libossys_dl.a  dlopen and its family for a program built with `ossys-cc -dynamic` (dl/dl.c)
#   lib/dlpoll.o       linked into every library `ossys-cc -dynamic -shared` builds (dl/dlpoll.c)
#   lib/libossys_cxxlpad.a  linked into a C++ library built with exceptions by `ossys-c++ -dynamic -shared`:
#                      the catch handlers' context and _Unwind_CallPersonality, its own (dl/cxx-lpad.c)
#   lib/libc.exports   what such a program exports of the C library: every global symbol it defines
#                      (a response file for wasm-ld, --export-if-defined=NAME a line)
#   lib/libossys_sjlj.a  setjmp and longjmp on WebAssembly exceptions, for a program built with
#                      `ossys-cc -ossys-sjlj` (dl/sjlj.c; it is here, not in a script of its own, so
#                      that build.sh, whose stamp covers toolchains/musl but dl/, need not change;
#                      dl/sjlj-cleanups.ts, through which ossys-cc compiles C++ for it, is here so too)
# Neither libc is changed: a program not built for dynamic linking (or setjmp on exceptions) links none of these. Run by
# build.sh after both libcs; its own stamp, so that work on it rebuilds neither libc nor any port.
set -euo pipefail
cd "$(dirname "$0")/../.."

want="$(cat .cache/sysroot/.built-from .cache/sysroot-threads/.built-from) $(sha256sum toolchains/musl/dl/* toolchains/musl/build-dl.sh | sha256sum | cut -d' ' -f1)"
stamp=.cache/sysroot/.dl-built-from
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$want" ]; then exit 0; fi

ar="$WASI_SDK_PATH/bin/llvm-ar"
tmp=.cache/toolchains/dl-build
rm -rf "$tmp"
mkdir -p "$tmp"
for flavour in "" -threads; do
  sysroot=$PWD/.cache/sysroot$flavour
  flags=(--target=wasm32-unknown-unknown --sysroot="$sysroot" -nostdinc -isystem "$sysroot/include"
         -isystem "$(ls -d "$WASI_SDK_PATH"/lib/clang/*/include | head -1)" -O2 -fno-trapping-math -Wall -Werror)
  [ -n "$flavour" ] && flags+=(-matomics -mbulk-memory -D_REENTRANT)
  "$WASI_SDK_PATH/bin/clang" "${flags[@]}" -c toolchains/musl/dl/dl.c -o "$tmp/dl$flavour.o"
  rm -f "$sysroot/lib/libossys_dl.a"
  "$ar" rcs "$sysroot/lib/libossys_dl.a" "$tmp/dl$flavour.o"
  "$WASI_SDK_PATH/bin/clang" "${flags[@]}" -mexception-handling -c toolchains/musl/dl/sjlj.c -o "$tmp/sjlj$flavour.o"
  rm -f "$sysroot/lib/libossys_sjlj.a"
  "$ar" rcs "$sysroot/lib/libossys_sjlj.a" "$tmp/sjlj$flavour.o"
  "$WASI_SDK_PATH/bin/clang" "${flags[@]}" -fPIC -c toolchains/musl/dl/dlpoll.c -o "$sysroot/lib/dlpoll.o"
  "$WASI_SDK_PATH/bin/clang" "${flags[@]}" -fPIC -c toolchains/musl/dl/cxx-lpad.c -o "$tmp/cxx-lpad$flavour.o"
  rm -f "$sysroot/lib/libossys_cxxlpad.a"
  "$ar" rcs "$sysroot/lib/libossys_cxxlpad.a" "$tmp/cxx-lpad$flavour.o"
  "$WASI_SDK_PATH/bin/llvm-nm" --defined-only --extern-only -j "$sysroot/lib/libc.a" "$sysroot/lib/libossys_dl.a" 2>/dev/null \
    | grep -v -e ':$' -e '^$' | sort -u | sed 's/^/--export-if-defined=/' > "$sysroot/lib/libc.exports"
done
echo "$want" > "$stamp"
echo "sysroot: dynamic linking (libossys_dl.a, dlpoll.o, libossys_cxxlpad.a, libc.exports) and libossys_sjlj.a in both sysroots"
