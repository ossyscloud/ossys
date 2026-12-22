#!/usr/bin/env bash
# The C++ runtime: libc++, libc++abi and (for exceptions) the WebAssembly part of libunwind, from
# LLVM 23.1.0, the release the pinned wasi-sdk's clang is (wasi-sdk 34.0 is 28 commits before the
# tag; none of them touches these three directories). Static libraries and the headers, installed
# beside the C library, for `ossys-c++` (toolchains/musl/ossys-c++) to use. Nothing goes in the
# image. Licence: Apache-2.0 with LLVM exceptions.
#
#   STATUS: both flavours, unthreaded and threaded, are built by this script (part of `pnpm
#   ports`: the unthreaded run runs the threaded one too) and proved by the programs in test/ (run
#   inside OSSys by packages/personalities/test/ports.test.ts, and by test/run.ts on its own):
#   threads.cpp and threads-eh.cpp are the threaded flavour's, without and with exceptions.
#
# No CMake (this needs neither it nor ninja): the sources are
# compiled one by one with ossys-cc, the lists below taken from the release's own
# libcxx/src/CMakeLists.txt, libcxxabi/src/CMakeLists.txt and libunwind/src/CMakeLists.txt, and
# __config_site written here. If the pinned version changes, read those three files again.
#
# Flavours, each a pair of archives (and one more for the unwinder):
#   noeh   compiled -fno-exceptions: lib/libc++.a, lib/libc++abi.a. A program built this way goes
#          through ossys-cc's steps after linking (poll-loops, Asyncify) as any C program does.
#   eh     compiled -fwasm-exceptions, the legacy instructions (try/catch): lib/eh/libc++.a,
#          lib/eh/libc++abi.a, lib/eh/libunwind.a. Legacy because Binaryen 133's Asyncify takes
#          them and fails on the newer try_table ("unexpected expr type", Flatten.cpp).
#   eh-pic (threaded only) the eh flavour compiled -fPIC as well, into lib/eh-pic, and linked whole
#          into lib/shared/libc++.so (`ossys-cc -dynamic -shared -pthread`): the C++ runtime as a
#          library, for a program with threads that is not C++ itself (Python) and loads C++
#          libraries, which name it as what they need (ossys-c++ -dynamic -shared -pthread). One
#          copy, loaded once, whatever loads it. It is installed in the image as /usr/lib/libc++.so.
#          A C++ program built -dynamic has the runtime in it instead, linked whole and exported, and
#          the loader then does not load libc++.so for a library that needs it.
#   eh-atomics  (unthreaded only) the eh flavour compiled with atomics and bulk memory as well, into
#          lib/eh-atomics, for the image alone: clang inside OSSys compiles every object so (llvm/clang.cfg),
#          which keeps thread-local variables, among them the one every catch writes
#          (__wasm_lpad_context, libunwind's); the libraries must have it thread-local too.
#          llvm/package.sh ships it as the image's lib/eh. ossys-c++ never uses it.
# LIBCXX_FLAVOURS chooses ("noeh eh eh-atomics" if unset; "noeh eh eh-pic" with threads, which have atomics).
#
# OSSYS_PORT_THREADS=1: the same for programs with threads, built with
# ossys-cc -pthread and installed beside the threaded C library, with a stamp of its own
# (libcxx-threads), where `ossys-c++ -pthread` finds it. The unthreaded libraries are not touched.
# Our libc has no pthread_cond_clockwait, which libc++ uses only on glibc (a wait on the steady
# clock is a timed wait on the real-time one, converted); musl has no __cxa_thread_atexit_impl, so
# libc++abi's own list of thread_local destructors is used (cxa_thread_atexit.cpp).
#
# What is installed, under the sysroot (or LIBCXX_PREFIX, for trying the recipe out elsewhere):
#   include/c++/v1      libc++'s headers, with __config_site, __assertion_handler and cxxabi.h
#   lib, lib/eh         the archives
#
# size_t must be what clang has for wasm32, unsigned long (`operator new(size_t)` is refused
# otherwise, and names are mangled differently): the musl overlay's bits/alltypes.h.in says so.
#
# Left out: libc++experimental, the time zone database (<chrono>'s tzdb: there are no zone files
# in the image), module maps and the std module, an unthreaded libc++.so, the parallel algorithms'
# thread back end (they run serially, in both flavours: a thread costs a worker here).
#
# LIBCXX_JOBS: how many files to compile at once (the number of processors if unset).
# LIBCXX_PARTS: "abi unwind cxx" if unset; fewer, to try part of the recipe.
source "$(dirname "$0")/../lib.sh"

version=23.1.0
sha256=ab1f0e3ec52448c33e8782eaf0422504b87c7b016b22514653ee0d8fcee479ff
flavours="${LIBCXX_FLAVOURS:-noeh eh eh-atomics}"
parts="${LIBCXX_PARTS:-abi unwind cxx}"
jobs_max="${LIBCXX_JOBS:-$(nproc)}"

threads="" name=libcxx sysroot="${OSSYS_SYSROOT:-$repo/.cache/sysroot}"
if [ -n "${OSSYS_PORT_THREADS:-}" ]; then
  export OSSYS_CC_THREADS=1
  threads=1 name=libcxx-threads sysroot="${OSSYS_SYSROOT_THREADS:-$repo/.cache/sysroot-threads}"
  flavours="${LIBCXX_FLAVOURS:-noeh eh eh-pic}"
  # (up_to_date works out the stamp, this recipe's and the threaded libc's; the flavour keeps its own.)
  up_to_date libcxx "$repo/.cache/sysroot-threads/.built-from" || true
else
  up_to_date libcxx || true
fi
prefix="${LIBCXX_PREFIX:-$sysroot}"
want="$want $flavours $parts"
# The programs in test/ (a "// build: <flags>" first line gives ossys-c++ more flags), compiled into
# .cache/programs/cxx for the whole-stack tests to run inside OSSys (packages/personalities/test/
# ports.test.ts, and test/run.ts on its own), and libcxxdyn.so, the library dyn.cpp loads (built
# with -shared); the exceptions one is also /bin/posix/cxxtest in the
# image, for the browser tests. Stripped, as a program that is shipped would be.
build_tests() {
  [ -z "$threads" ] && [ -z "${LIBCXX_PREFIX:-}" ] || return 0
  # (The threaded flavour first, for the tests built with -pthread: it does nothing when up to date.)
  OSSYS_PORT_THREADS=1 "$(port libcxx)/build.sh"
  local dir="$repo/.cache/programs/cxx" cxx="$repo/toolchains/musl/ossys-c++" src test flags lib inc newer
  mkdir -p "$dir" "$repo/.cache/programs/posix"
  for src in "$repo"/toolchains/ports/libcxx/test/*.cpp; do
    test="$dir/$(basename "$src" .cpp).wasm"
    flags=()
    if head -1 "$src" | grep -q '^// build: '; then read -r -a flags <<< "$(head -1 "$src" | sed 's|^// build: ||')"; fi
    # (A library, built -shared: lib<name>.so, loaded by dyn.cpp and by programs/posix/cxxdltest.c.)
    case " ${flags[*]-} " in *" -shared "*) test="$dir/$(basename "$src" .cpp).so" ;; esac
    lib="$prefix/lib"; case " ${flags[*]-} " in *" -pthread "*) lib="${OSSYS_SYSROOT_THREADS:-$repo/.cache/sysroot-threads}/lib" ;; esac
    # (A test that includes another, as threads-eh.cpp includes threads.cpp, is rebuilt when that changes.)
    newer=""
    for inc in $(sed -n 's/^#include "\([^"]*\)".*/\1/p' "$src"); do if [ "$(dirname "$src")/$inc" -nt "$test" ]; then newer=1; fi; done
    if [ ! -f "$test" ] || [ -n "$newer" ] || [ "$src" -nt "$test" ] || [ "$cxx" -nt "$test" ] || [ "$lib/libc++.a" -nt "$test" ] || [ "$lib/eh/libc++.a" -nt "$test" ]; then
      "$cxx" -std=c++20 -O2 -Wall -Werror -Wl,--strip-all ${flags[@]+"${flags[@]}"} -o "$test" "$src"
      echo "built cxx/$(basename "$test")"
    fi
  done
  cmp -s "$dir/except.wasm" "$repo/.cache/programs/posix/cxxtest.wasm" || cp "$dir/except.wasm" "$repo/.cache/programs/posix/cxxtest.wasm"
}

# (The archives live in the sysroot, which a rebuild of the C library empties: look for one too.)
first="${flavours%% *}"; probe="$prefix/lib/libc++abi.a"; [ "$first" = eh ] && probe="$prefix/lib/eh/libc++abi.a"
if [ -z "${LIBCXX_PREFIX:-}" ] && [ "$(cat "$ports/.$name.built" 2>/dev/null)" = "$want" ] && [ -f "$probe" ]; then build_tests; exit 0; fi

# ---- The source: the three runtime directories of the release tarball, and what they include ----
# The release is published only as the whole project (179 MB, .tar.xz; Python's tarfile streams
# it, so that only what is needed is unpacked):
# 65 MB of 1.2 GB. `libc` is there because libc++'s <charconv> uses LLVM libc's shared headers.
url="https://github.com/llvm/llvm-project/releases/download/llvmorg-$version/llvm-project-$version.src.tar.xz"
file="$ports/$(basename "$url")"
[ -f "$file" ] || curl -fsSL -o "$file" "$url"
echo "$sha256  $file" | sha256sum -c - >/dev/null
src="$ports/llvm-project-$version.src"
if [ ! -f "$src/.unpacked" ]; then
  rm -rf "$src"
  mkdir -p "$src"
  python3 -I -c "
import tarfile, sys
keep = ('libcxx/', 'libcxxabi/', 'libunwind/', 'libc/', 'runtimes/', 'cmake/', 'LICENSE.TXT')
skip = ('/test/', '/docs/', '/benchmarks/', '/unittests/', '/fuzzing/')
with tarfile.open(sys.argv[1], 'r|xz') as t:
    for m in t:
        rel = m.name.split('/', 1)[1] if '/' in m.name else ''
        if not rel.startswith(keep) or any(s in '/' + rel for s in skip): continue
        if not (m.isfile() or m.isdir()): continue
        m.name = rel
        t.extract(m, sys.argv[2], filter='data')" "$file" "$src"
  touch "$src/.unpacked"
fi
for f in libcxx/src/locale.cpp libcxxabi/src/cxa_guard.cpp libunwind/src/Unwind-wasm.c libc/shared/str_to_float.h; do
  [ -f "$src/$f" ] || { echo "port: libcxx: $f is not in the source: unpack again (remove $src)" >&2; exit 1; }
done

# ---- The source lists (from the release's CMakeLists.txt files) -------------------------------
abi_common=(cxa_aux_runtime cxa_default_handlers cxa_demangle cxa_exception_storage cxa_guard cxa_handlers
  cxa_vector cxa_virtual stdlib_exception stdlib_stdexcept stdlib_typeinfo abort_message fallback_malloc
  private_typeinfo stdlib_new_delete)
abi_eh=(cxa_exception cxa_personality)
abi_noeh=(cxa_noexception)
abi_threads=(cxa_thread_atexit)
cxx_common=(algorithm any bind call_once charconv chrono error_category exception expected
  filesystem/filesystem_clock filesystem/filesystem_error filesystem/path functional hash memory
  memory_resource new_handler new_helpers optional print random_shuffle ryu/d2fixed ryu/d2s ryu/f2s
  stdexcept string system_error typeinfo valarray variant vector verbose_abort
  random
  fstream ios ios.instantiations iostream locale ostream regex strstream text_encoding
  filesystem/directory_entry filesystem/directory_iterator filesystem/operations filesystem/int128_builtins)
cxx_threads=(atomic barrier condition_variable_destructor condition_variable future mutex_destructor mutex
  shared_mutex thread)

# ---- The headers ------------------------------------------------------------------------------
build="$ports/libcxx-build${threads:+-threads}"
rm -rf "$build"
mkdir -p "$build/private/linux"
inc="$build/include/c++"
mkdir -p "$inc"
cp -r "$src/libcxx/include" "$inc/v1"
rm -f "$inc/v1/CMakeLists.txt" "$inc/v1"/*.in "$inc/v1/__cxx03"/*.in
cp "$src/libcxx/vendor/llvm/default_assertion_handler.in" "$inc/v1/__assertion_handler"
cp "$src/libcxxabi/include/cxxabi.h" "$src/libcxxabi/include/__cxxabi_config.h" "$inc/v1/"
# __config_site, as CMake would have written it from __config_site.in. ABI version 2 (as wasi-sdk
# and Emscripten choose: nothing older has to be linked with), musl, no vendor availability, the
# hardening mode "none" (2) and the assertion semantic that follows it (2), serial algorithms.
has_threads=0; [ -n "$threads" ] && has_threads=1
cat > "$inc/v1/__config_site" <<SITE
// Written by OSSys's libcxx recipe (toolchains/ports/libcxx/build.sh) in place of CMake.
#ifndef _LIBCPP___CONFIG_SITE
#define _LIBCPP___CONFIG_SITE

#define _LIBCPP_ABI_VERSION 2
#define _LIBCPP_ABI_NAMESPACE __2
#define _LIBCPP_ABI_FORCE_ITANIUM 0
#define _LIBCPP_ABI_FORCE_MICROSOFT 0
#define _LIBCPP_HAS_THREADS $has_threads
#define _LIBCPP_HAS_MONOTONIC_CLOCK 1
#define _LIBCPP_HAS_MUSL_LIBC 1
#define _LIBCPP_HAS_THREAD_API_PTHREAD $has_threads
#define _LIBCPP_HAS_THREAD_API_EXTERNAL 0
#define _LIBCPP_HAS_THREAD_API_WIN32 0
#define _LIBCPP_HAS_THREAD_API_C11 0
#define _LIBCPP_HAS_VENDOR_AVAILABILITY_ANNOTATIONS 0
#define _LIBCPP_HAS_FILESYSTEM 1
#define _LIBCPP_HAS_RANDOM_DEVICE 1
#define _LIBCPP_HAS_LOCALIZATION 1
#define _LIBCPP_HAS_UNICODE 1
#define _LIBCPP_HAS_WIDE_CHARACTERS 1
#define _LIBCPP_HAS_TIME_ZONE_DATABASE 0
#define _LIBCPP_INSTRUMENTED_WITH_ASAN 0

#define _LIBCPP_PSTL_BACKEND_SERIAL

#define _LIBCPP_HARDENING_MODE_DEFAULT 2
#define _LIBCPP_ASSERTION_SEMANTIC_DEFAULT 2

#define _LIBCPP_LIBC_PICOLIBC 0
#define _LIBCPP_LIBC_NEWLIB 0
#define _LIBCPP_LIBC_LLVM_LIBC 0

#endif // _LIBCPP___CONFIG_SITE
SITE
# size_t as the compiler has it (see the top of this file).
grep -q '^#define _Addr long$' "$sysroot/include/bits/alltypes.h" \
  || { echo "port: libcxx: the C library's size_t is not clang's (bits/alltypes.h: _Addr)" >&2; exit 1; }
# libc++'s atomic.cpp, seeing __linux__, wants the kernel's futex numbers from <linux/futex.h>,
# which a C library does not have. These five are the Linux ABI's; the header is for this build only.
cat > "$build/private/linux/futex.h" <<'FUTEX'
#define FUTEX_WAIT 0
#define FUTEX_WAKE 1
#define FUTEX_PRIVATE_FLAG 128
#define FUTEX_WAIT_PRIVATE (FUTEX_WAIT | FUTEX_PRIVATE_FLAG)
#define FUTEX_WAKE_PRIVATE (FUTEX_WAKE | FUTEX_PRIVATE_FLAG)
FUTEX

# ---- Compiling ----------------------------------------------------------------------------------
# compile <object> <source> <flags...>: in the background, at most $jobs_max at once; a failure
# is kept in $build/failed and reported by finish.
compile() {
  local obj="$1" from="$2"; shift 2
  while [ "$(jobs -rp | wc -l)" -ge "$jobs_max" ]; do wait -n || true; done
  mkdir -p "$(dirname "$obj")"
  ( "$CC" -c "$@" "$from" -o "$obj" >"$obj.log" 2>&1 || echo "$obj" >> "$build/failed" ) &
}
finish() {
  wait
  if [ -s "$build/failed" ]; then
    while read -r obj; do echo "port: libcxx: failed: $obj" >&2; grep -m 12 -E "error" "$obj.log" >&2 || tail -12 "$obj.log" >&2; done < "$build/failed"
    exit 1
  fi
}
has() { case " $parts " in *" $1 "*) return 0 ;; esac; return 1; }

include=(-I"$inc/v1")
warnings=(-Wno-pragma-clang-attribute -Wno-ignored-attributes -Wno-user-defined-literals -Wno-unused-command-line-argument)
for flavour in $flavours; do
  case "$flavour" in
    noeh) eh=(-fno-exceptions) libdir="$prefix/lib" ;;
    # (Legacy is clang 23's default, said here so that a later clang's change of mind is not ours.)
    eh)   eh=(-fwasm-exceptions -mllvm -wasm-use-legacy-eh=true) libdir="$prefix/lib/eh" ;;
    eh-atomics) eh=(-fwasm-exceptions -mllvm -wasm-use-legacy-eh=true -matomics -mbulk-memory) libdir="$prefix/lib/eh-atomics" ;;
    eh-pic) eh=(-fwasm-exceptions -mllvm -wasm-use-legacy-eh=true -fPIC) libdir="$prefix/lib/eh-pic" ;;
    *) echo "port: libcxx: unknown flavour $flavour (noeh, eh, eh-pic, eh-atomics)" >&2; exit 1 ;;
  esac
  obj="$build/$flavour"
  rm -f "$build/failed"

  # libc++abi. (CMake: -D_LIBCXXABI_BUILDING_LIBRARY -D_LIBCPP_BUILDING_LIBRARY, C++23, and
  # _LIBCXXABI_HAS_NO_THREADS without threads. No __cxa_thread_atexit_impl in musl: its own is used.)
  if has abi; then
    list=("${abi_common[@]}")
    if [ "$flavour" != noeh ]; then list+=("${abi_eh[@]}"); else list+=("${abi_noeh[@]}"); fi
    flags=(-std=c++23 -O2 -DNDEBUG "${eh[@]}" "${include[@]}" -I"$src/libcxxabi/include" -I"$src/libcxx/src"
           -D_LIBCXXABI_BUILDING_LIBRARY -D_LIBCPP_BUILDING_LIBRARY -fstrict-aliasing -fvisibility=hidden "${warnings[@]}")
    if [ -n "$threads" ]; then list+=("${abi_threads[@]}"); else flags+=(-D_LIBCXXABI_HAS_NO_THREADS); fi
    for f in "${list[@]}"; do compile "$obj/abi/$f.o" "$src/libcxxabi/src/$f.cpp" "${flags[@]}"; done
  fi

  # The unwinder: for WebAssembly's exceptions it is one file (the engine does the unwinding).
  if has unwind && [ "$flavour" != noeh ]; then
    flags=(-O2 -DNDEBUG "${eh[@]}" -D_LIBUNWIND_HIDE_SYMBOLS -I"$src/libunwind/include" -I"$src/libunwind/src")
    [ -n "$threads" ] || flags+=(-D_LIBUNWIND_HAS_NO_THREADS)
    compile "$obj/unwind/Unwind-wasm.o" "$src/libunwind/src/Unwind-wasm.c" "${flags[@]}"
  fi

  # libc++. (CMake: C++26, -D_LIBCPP_BUILDING_LIBRARY, LIBCXX_BUILDING_LIBCXXABI from the ABI
  # library's headers, hidden visibility, and LLVM libc's shared headers under their namespace.)
  if has cxx; then
    list=("${cxx_common[@]}")
    flags=(-std=c++26 -O2 -DNDEBUG "${eh[@]}" "${include[@]}" -I"$src/libcxx/src" -I"$src/libc" -I"$build/private"
           -D_LIBCPP_BUILDING_LIBRARY -DLIBCXX_BUILDING_LIBCXXABI -DLIBC_NAMESPACE=__llvm_libc_common_utils
           -fvisibility-inlines-hidden -fvisibility=hidden -faligned-allocation -fsized-deallocation "${warnings[@]}")
    if [ -n "$threads" ]; then list+=("${cxx_threads[@]}"); else flags+=(-DLIBC_THREAD_MODE=LIBC_THREAD_MODE_SINGLE); fi
    for f in "${list[@]}"; do compile "$obj/cxx/$f.o" "$src/libcxx/src/$f.cpp" "${flags[@]}"; done
  fi
  finish

  mkdir -p "$libdir"
  archive() { # archive <name> <directory of objects>
    rm -f "$libdir/$1"
    find "$2" -name '*.o' | sort | xargs "$AR" rcs "$libdir/$1"
  }
  if has abi; then archive libc++abi.a "$obj/abi"; fi
  if has unwind && [ "$flavour" != noeh ]; then archive libunwind.a "$obj/unwind"; fi
  if has cxx; then archive libc++.a "$obj/cxx"; fi
  # The runtime as a library (see eh-pic above): every member, its default-visibility symbols exported
  # (what a real libc++.so exports) and the personality routine (hidden in libc++abi for WebAssembly;
  # a library's catch handlers call it), the C library and the rest imported from the program.
  if [ "$flavour" = eh-pic ] && has abi && has unwind && has cxx; then
    mkdir -p "$prefix/lib/shared"
    "$CC" -pthread -dynamic -shared -fwasm-exceptions -O2 -o "$prefix/lib/shared/libc++.so" \
      -Wl,--whole-archive "$libdir/libc++.a" "$libdir/libc++abi.a" "$libdir/libunwind.a" -Wl,--no-whole-archive \
      -Wl,--export=__gxx_personality_wasm0
    mkdir -p "$ports/out/usr/lib"
    cp "$prefix/lib/shared/libc++.so" "$ports/out/usr/lib/libc++.so"
  fi
done

# The headers go in last, so that a failed build leaves the old ones.
mkdir -p "$prefix/include"
rm -rf "$prefix/include/c++"
cp -r "$inc" "$prefix/include/c++"

sizes=""
for a in lib/libc++.a lib/libc++abi.a lib/eh/libc++.a lib/eh/libc++abi.a lib/eh/libunwind.a lib/eh-atomics/libc++.a lib/shared/libc++.so; do
  [ -f "$prefix/$a" ] && sizes="$sizes ${a#lib/} $(( $(stat -c %s "$prefix/$a") / 1024 )) KiB,"
done
[ -n "${LIBCXX_PREFIX:-}" ] || mark_built "$name"
echo "port: $name $version ->${sizes%,} in $prefix"
build_tests
