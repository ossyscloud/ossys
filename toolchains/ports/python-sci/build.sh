#!/usr/bin/env bash
# The scientific Python: a second build of CPython 3.14.10, installed as /bin/python-sci, that loads
# Pyodide's prebuilt wheels (numpy, scipy, pandas, matplotlib...) as ordinary libraries.
#
# It differs from /bin/python (toolchains/ports/python) in what those wheels need:
#   - no threads: a wheel imports a memory that is not shared, so it can be loaded only into a
#     program whose memory is not (built against the unthreaded zlib and OpenSSL in .cache/ports/dev);
#   - the C++ runtime (libc++, libc++abi and the unwinder, with WebAssembly exceptions: the "eh"
#     flavour of toolchains/ports/libcxx) linked in whole and exported, as is every compiler
#     built-in, zlib, and the exception tags __cpp_exception and __c_longjmp: Emscripten's wheels
#     take all of these from the program that loads them. Our libc++ has the same ABI version (2)
#     and the same layout of `long double` and `size_t` as Emscripten's;
#   - _ossys_em (emcompat.c): what an Emscripten-built library needs that our C library does not
#     have under the same name or meaning (errno's numbers, struct stat, setjmp on exceptions,
#     printf's small variants), and CPython's call trampoline (PY_CALL_TRAMPOLINE, as on
#     Emscripten), which the wheels rely on: methods declared with fewer parameters than Python
#     passes;
#   - ctypes (pandas imports it), with OSSys's own libffi (ffi/): types and call interfaces in C,
#     and the call itself made by the personality (ossys.ffi_call); no closures yet;
#   - extension modules are named as Pyodide's are (SOABI cpython-314-wasm32-emscripten), so
#     neither Python ever tries to load the other's;
#   - named semaphores (multiprocessing's locks): a -dynamic program links the whole C library, whose
#     own sem_open family would collide with libossys_sem.a's, so this build is given a sysroot of its
#     own (links to the real one) whose libc.a has libossys_sem.a's members in place of musl's;
#   - sqlite3 and readline as /bin/python has them, against the unthreaded flavours of the sqlite and
#     libedit ports;
#   - its own user site-packages (~/.local/lib/python3.14-sci/site-packages: `site` is frozen
#     into the program, so the patched copy is this program's alone), where `sci-install` puts
#     the wheels.
# It shares the standard library in /usr/lib/python3.14 with /bin/python (the same source), and
# adds only its own _sysconfigdata__linux_wasm32-emscripten.py there.
#
# Output: bin/python-sci and that file, under OSSYS_PYTHON_SCI_OUT (default .cache/ports/out).
source "$(dirname "$0")/../lib.sh"
here="$(cd "$(dirname "$0")" && pwd)"
unset OSSYS_CC_THREADS
dev="$ports/dev"
out="${OSSYS_PYTHON_SCI_OUT:-$ports/out}"
sysroot="${OSSYS_SYSROOT:-$repo/.cache/sysroot}"
mkdir -p "$out/bin"
[ -f "$dev/lib/libz.a" ] || "$(port zlib)/build.sh"
[ -f "$dev/lib/libssl.a" ] || "$(port openssl)/build.sh"
[ -f "$sysroot/lib/eh/libc++.a" ] || "$(port libcxx)/build.sh"
"$(port libedit)/build.sh"
"$(port sqlite)/build.sh"
up_to_date python-sci "$(port python)/patches.py" "$here/emcompat.c" "$here/ffi/ffi.h" "$here/ffi/ffi.c" "$repo/packages/python/_ossysmodule.c" "$ports/.zlib.built" "$ports/.openssl.built" "$ports/.libcxx.built" "$ports/.libedit.built" "$ports/.sqlite.built" || true
# (Its two sysconfig files are kept beside the stamp too: /bin/python's recipe empties the standard
# library's directory when it runs, and they are put back from here.)
kept="$ports/python-sci-sysconfig"
if [ "$(cat "$ports/.python-sci.built" 2>/dev/null)" = "$want" ] && [ -x "$out/bin/python-sci" ] && [ -d "$kept" ]; then
  mkdir -p "$out/usr/lib/python3.14"
  cp "$kept"/* "$out/usr/lib/python3.14/"
  exit 0
fi

# The source: our own copy (the main recipe's directory is rebuilt under it by that recipe).
tarball="$ports/Python-3.14.10.tgz"
sha=9e4996c19ae5a3df31f10c37723661f71d3455d73bd005f79df7098e5cc13192
[ -f "$tarball" ] || curl -fsSL -o "$tarball" https://www.python.org/ftp/python/3.14.10/Python-3.14.10.tgz
echo "$sha  $tarball" | sha256sum -c - >/dev/null
src="$ports/python-sci-src"
rm -rf "$src"; mkdir -p "$src"
tar -xzf "$tarball" -C "$src" --strip-components=1
build_python="$ports/python-host-3.14.10/bin/python3.14"
[ -x "$build_python" ] || { echo "port: python-sci needs the build-machine Python: run toolchains/ports/python/build.sh first" >&2; exit 1; }
cd "$src"

# The patches /bin/python has (patches.py, shared), then this program's own.
python3 -I "$(port python)/patches.py"
python3 -I - <<'PATCH'
def patch(path, old, new, count=1):
    s = open(path).read()
    assert s.count(old) == count, (path, old)
    open(path, "w").write(s.replace(old, new))

# The call trampoline, as on Emscripten (its implementation is emcompat.c's).
patch("Include/internal/pycore_emscripten_trampoline.h", "#if defined(__EMSCRIPTEN__) && defined(PY_CALL_TRAMPOLINE)",
      "#if (defined(__EMSCRIPTEN__) || defined(__ossys__)) && defined(PY_CALL_TRAMPOLINE)")
patch("Include/internal/pycore_object.h", "#if !(defined(__EMSCRIPTEN__) && defined(PY_CALL_TRAMPOLINE))",
      "#if !((defined(__EMSCRIPTEN__) || defined(__ossys__)) && defined(PY_CALL_TRAMPOLINE))")

# Its own user site-packages: python3.14-sci, beside /bin/python's python3.14.
patch("Lib/site.py", "return f'{userbase}/lib/python{version[0]}.{version[1]}{abi_thread}/site-packages'",
      "return f'{userbase}/lib/python{version[0]}.{version[1]}{abi_thread}-sci/site-packages'")
PATCH

cp "$repo/packages/python/_ossysmodule.c" Modules/_ossysmodule.c
cp "$here/emcompat.c" Modules/_ossys_em.c
cat >> Modules/Setup.local <<'SETUP'
_ossys _ossysmodule.c
_ossys_em _ossys_em.c -fwasm-exceptions
SETUP

# OSSys's libffi, for ctypes (configure finds it by LIBFFI_CFLAGS and LIBFFI_LIBS).
mkdir -p ffi-build
"$CC" -O2 -Wall -Werror -c "$here/ffi/ffi.c" -o ffi-build/ffi.o
"$AR" rcs ffi-build/libffi.a ffi-build/ffi.o
cp "$here/ffi/ffi.h" ffi-build/

# A sysroot of its own: the real one but for libc.a, whose semaphores are OSSys's (libossys_sem.a's
# members replace musl's of the same names), as the threaded C library's are.
mine="$PWD/sysroot"
mkdir -p "$mine/lib" sem
for f in "$sysroot"/*; do [ "$(basename "$f")" = lib ] || ln -s "$f" "$mine/"; done
for f in "$sysroot"/lib/*; do [ "$(basename "$f")" = libc.a ] || ln -s "$f" "$mine/lib/"; done
cp "$sysroot/lib/libc.a" "$mine/lib/libc.a"
(cd sem && "$AR" x "$sysroot/lib/libossys_sem.a" && "$AR" r "$mine/lib/libc.a" ./*.o)
[ "$(cd sem && ls)" ] || { echo "port: python-sci: libossys_sem.a is empty" >&2; exit 1; }
export OSSYS_SYSROOT="$mine"

cat > config.site <<'SITE'
ac_cv_file__dev_ptmx=no
ac_cv_file__dev_ptc=no
ac_cv_func_dlopen=yes
ac_cv_buggy_getaddrinfo=no
ac_cv_broken_sem_getvalue=no
py_cv_module__remote_debugging=n/a
SITE
export CONFIG_SITE="$PWD/config.site" READELF=true
quietly configure.log ./configure "${host_args[@]}" --prefix=/usr --with-build-python="$build_python" \
  --enable-ipv6 --without-ensurepip --disable-shared --disable-test-modules --with-openssl="$dev" \
  --without-mimalloc --without-remote-debug --disable-experimental-jit --with-readline=editline \
  ZLIB_CFLAGS="-I$dev/include" ZLIB_LIBS="-L$dev/lib -lz" LIBSQLITE3_CFLAGS="-I$dev/include" LIBSQLITE3_LIBS="-L$dev/lib -lsqlite3" \
  LIBEDIT_CFLAGS="-I$dev/include" LIBEDIT_LIBS="-L$dev/lib -ledit -lncursesw" LIBFFI_CFLAGS="-I$PWD/ffi-build" LIBFFI_LIBS="-L$PWD/ffi-build -lffi" \
  CFLAGS="-O2 -DPY_CALL_TRAMPOLINE" LDFLAGS="-Wl,--strip-all" \
  LDSHARED="\$(CC) -dynamic -shared" BLDSHARED="\$(CC) -dynamic -shared"
# Extension modules named as Pyodide's are (and the platform as they report it).
sed -i -E 's/^SOABI=.*/SOABI=\t\tcpython-314-wasm32-emscripten/; s/^EXT_SUFFIX=.*/EXT_SUFFIX=\t.cpython-314-wasm32-emscripten.so/;
  s/^MULTIARCH=.*/MULTIARCH=\twasm32-emscripten/; s/^MULTIARCH_CPPFLAGS *=.*/MULTIARCH_CPPFLAGS = -DMULTIARCH=\\"wasm32-emscripten\\"/' Makefile.pre Makefile

# libc++'s threads API (std::thread, mutex, condition_variable, future): Emscripten's libc++ has it even
# without threads, on its single-threaded pthreads, and the wheels use it; ours leaves it out of the
# unthreaded flavour. So its sources are compiled here as Emscripten's are, with the API on, against our
# unthreaded C library, whose pthreads are single-threaded too (a thread cannot be started: EAGAIN).
llvm="$ports/llvm-project-23.1.0.src"
[ -f "$llvm/libcxx/src/thread.cpp" ] || { echo "port: python-sci needs the libc++ source: run toolchains/ports/libcxx/build.sh first" >&2; exit 1; }
cxx="$PWD/cxx-threads"
rm -rf "$cxx"; mkdir -p "$cxx/include"
cp -r "$sysroot/include/c++/v1" "$cxx/include/v1"
sed -i -E 's/^#define _LIBCPP_HAS_THREADS 0$/#define _LIBCPP_HAS_THREADS 1/; s/^#define _LIBCPP_HAS_THREAD_API_PTHREAD 0$/#define _LIBCPP_HAS_THREAD_API_PTHREAD 1/' "$cxx/include/v1/__config_site"
grep -q '^#define _LIBCPP_HAS_THREADS 1$' "$cxx/include/v1/__config_site" || { echo "port: python-sci: could not turn libc++'s threads API on" >&2; exit 1; }
for f in thread mutex mutex_destructor condition_variable condition_variable_destructor future; do
  "$CC" -c -std=c++26 -O2 -DNDEBUG -fwasm-exceptions -mllvm -wasm-use-legacy-eh=true -I"$cxx/include/v1" -I"$llvm/libcxx/src" \
    -D_LIBCPP_BUILDING_LIBRARY -DLIBCXX_BUILDING_LIBCXXABI -fvisibility-inlines-hidden -fvisibility=hidden \
    -Wno-unused-command-line-argument "$llvm/libcxx/src/$f.cpp" -o "$cxx/$f.o"
done
"$AR" rcs "$cxx/libc++threads.a" "$cxx"/*.o

# What the wheels take from the program: the C++ runtime whole, the compiler's built-ins whole, zlib,
# the exception tags and the unwinder's two names the compiler's landing pads use. (-fwasm-exceptions
# tells ossys-cc that the program has exceptions.)
nm="$WASI_SDK_PATH/bin/llvm-nm"
exports() { "$nm" --defined-only -g "$@" 2>/dev/null | awk '$2 ~ /^[TDBR]$/ { print "-Wl,--export-if-defined=" $3 }' | sort -u; }
# (The built-ins are pulled in by name, not whole: libc++ has its own copy of one, __muloti4.)
pull() { "$nm" --defined-only -g "$@" 2>/dev/null | awk '$2 == "T" { print "-Wl,-u," $3 }' | sort -u; }
builtins="$sysroot/lib/libclang_rt.builtins.a"
link=(-Wl,--whole-archive "$cxx/libc++threads.a" "$sysroot/lib/eh/libc++.a" "$sysroot/lib/eh/libc++abi.a" "$sysroot/lib/eh/libunwind.a" -Wl,--no-whole-archive $(pull "$builtins")
  -Wl,--export=__c_longjmp -Wl,--export=__wasm_lpad_context -Wl,--export=_Unwind_CallPersonality
  $(exports "$builtins") $(exports "$dev/lib/libz.a"))
printf '%s\n' "${link[@]}" > link.rsp
quietly build.log make -j"${OSSYS_PORT_JOBS:-4}" python pybuilddir.txt LINKFORSHARED="-Xlinker -export-dynamic -dynamic -fwasm-exceptions @$PWD/link.rsp"
for m in _ssl _hashlib zlib _ctypes _sqlite3 readline; do grep -q "^MODULE_$(echo "$m" | tr a-z A-Z)_STATE=yes" Makefile || { echo "port: python-sci: $m was not built" >&2; exit 1; }; done

install -m 755 python "$out/bin/python-sci"
lib="$out/usr/lib/python3.14"
mkdir -p "$lib"
install -m 644 build/lib.linux-wasm32-3.14/_sysconfigdata__linux_wasm32-emscripten.py build/lib.linux-wasm32-3.14/_sysconfig_vars__linux_wasm32-emscripten.json "$lib/"
rm -rf "$kept"; mkdir -p "$kept"
cp "$lib"/*wasm32-emscripten* "$kept/"
mark_built python-sci
echo "port: python-sci 3.14.10 ($(( $(stat -c %s "$out/bin/python-sci") / 1024 )) KiB)"
