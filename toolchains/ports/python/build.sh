#!/usr/bin/env bash
# CPython 3.14.10, installed as /bin/python with its standard library in /usr/lib/python3.14.
# The patches of patches.py (below), and venv's launcher where no link can be made (venv.py). One module of ours (_ossys, the bridge to interface calls)
# is compiled in, the zlib module is built with the zlib port's library, ssl and _hashlib
# with the openssl port's, _sqlite3 with the sqlite port's and readline with libedit's (BSD; GNU
# readline is GPL-3.0, and linked in would make Python a GPL program). ensurepip and the pip wheel it
# carries are shipped.
#
# A cross-build of CPython needs a build-machine Python of the same version to run its own
# build steps, and the dev image has 3.12: so one is built first from the same source, with the
# host's compiler, into .cache/ports/python-host-3.14.10 (once; it is not part of the image).
#
# As 3.12 was built: GIL (no --disable-gil), no JIT, pymalloc (--without-mimalloc), every module
# static. With IPv6 (socket.has_ipv6; ::1 and :: reach programs here as 127.0.0.1 and 0.0.0.0 do). Also left out: remote debugging (it reads another process's memory), and _zstd (no zstd library).
#
# Not built: ctypes, curses.
#
# The standard library is shipped as source and compiled: each module's
# __pycache__/name.cpython-314.pyc, made by the build-machine Python (the same version, so the same
# bytecode and magic number) with --invalidation-mode unchecked-hash, so that the image's times do not
# matter and an import reads the .pyc alone, never the source. They are made here, with the sources
# they belong to, and are the only __pycache__ directories the image builder keeps.
#
# Extension modules: python is linked with `ossys-cc -dynamic`
# (LINKFORSHARED), so it exports its C API and the whole C library, and imports a module built with
# `ossys-cc -dynamic -pthread -fPIC -shared` (LDSHARED, as sysconfig reports it) as name.cpython-314.so.
# The standard library's own modules stay built in (configure keeps them static on wasm32).
#
# With threads
# (decided by measurement): built with ossys-cc -pthread against the threaded flavours of zlib and OpenSSL,
# which this recipe builds first (their recipes with OSSYS_PORT_THREADS=1, into
# .cache/ports/dev-threads). Same configuration otherwise: the GIL, no JIT, no debug build.
# OSSYS_PORT_THREADS=0: the build without threads, as Python was until then, against the
# unthreaded libraries, staged in .cache/ports/out-unthreaded (to compare; not in the image).
source "$(dirname "$0")/../lib.sh"
# OSSYS_PYTHON_STAGE=dir: build into dir instead of .cache/ports/out, to try a build out (the tests take
# OSSYS_PYTHON_OUT=dir) before it replaces the one in use.
stage="${OSSYS_PYTHON_STAGE:-}"
if [ "${OSSYS_PORT_THREADS:-1}" = 0 ]; then
  unset OSSYS_CC_THREADS
  dev="$ports/dev" name=python-unthreaded flavour="" out="$ports/out-unthreaded"
  "$(port libedit)/build.sh"
  "$(port sqlite)/build.sh"
  mkdir -p "$out/bin"
else
  OSSYS_PORT_THREADS=1 "$(port zlib)/build.sh"
  OSSYS_PORT_THREADS=1 "$(port openssl)/build.sh"
  OSSYS_PORT_THREADS=1 "$(port libedit)/build.sh"
  OSSYS_PORT_THREADS=1 "$(port sqlite)/build.sh"
  export OSSYS_CC_THREADS=1
  dev="$ports/dev-threads" name=python flavour=-threads
fi
if [ -n "$stage" ]; then out="$stage" name="$name-staged"; mkdir -p "$out/bin"; fi
[ -f "$dev/lib/libz.a" ] || { echo "port: python needs zlib; run toolchains/ports/zlib/build.sh first" >&2; exit 1; }
[ -f "$dev/lib/libssl.a" ] || { echo "port: python needs openssl; run toolchains/ports/openssl/build.sh first" >&2; exit 1; }
# (up_to_date works out the stamp, with the libraries' and the threaded libc's; each build keeps its own.)
up_to_date python "$(port python)/patches.py" "$(port python)/venv.py" "$repo/packages/python/_ossysmodule.c" "$ports/.zlib$flavour.built" "$ports/.openssl$flavour.built" "$ports/.libedit$flavour.built" "$ports/.sqlite$flavour.built" "$repo/.cache/sysroot-threads/.built-from" || true
[ "$(cat "$ports/.$name.built" 2>/dev/null)" = "$want" ] && exit 0

src="$(fetch https://www.python.org/ftp/python/3.14.10/Python-3.14.10.tgz 9e4996c19ae5a3df31f10c37723661f71d3455d73bd005f79df7098e5cc13192)"
build_python="$ports/python-host-3.14.10/bin/python3.14"
if [ ! -x "$build_python" ]; then
  host="$ports/python-host-src"
  rm -rf "$host"; cp -r "$src" "$host"
  (cd "$host" && quietly configure.log env CC=gcc AR=ar RANLIB=ranlib ./configure --prefix="$ports/python-host-3.14.10" \
     --without-ensurepip --disable-test-modules && quietly build.log make -j"$(nproc)" && quietly install.log make install)
  rm -rf "$host"
fi
cd "$src"

# Two patches, shared with the scientific Python (patches.py says what they do).
python3 -I "$(port python)/patches.py"
# And venv's launcher where no link can be made (venv.py): the standard library is this recipe's alone.
python3 -I "$(port python)/venv.py"

cp "$repo/packages/python/_ossysmodule.c" Modules/_ossysmodule.c
echo "_ossys _ossysmodule.c" >> Modules/Setup.local

# Answers configure cannot find out when cross-compiling. dlopen is libossys_dl.a's, in a -dynamic program.
# sem_getvalue works (named semaphores: in the
# threaded libc, and from libossys_sem.a, which LIBS names, without threads).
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
  LIBEDIT_CFLAGS="-I$dev/include" LIBEDIT_LIBS="-L$dev/lib -ledit -lncursesw" CFLAGS="-O2" LDFLAGS="-Wl,--strip-all" LIBS="-lossys_sem" \
  LDSHARED="\$(CC) -dynamic${OSSYS_CC_THREADS:+ -pthread} -shared" BLDSHARED="\$(CC) -dynamic${OSSYS_CC_THREADS:+ -pthread} -shared"
quietly build.log make -j"$(nproc)" LINKFORSHARED="-Xlinker -export-dynamic -dynamic"
# (The modules that need a library are left out quietly when it is missing: these must not be.)
for m in _ssl _hashlib zlib _sqlite3 readline; do grep -q "^MODULE_$(echo "$m" | tr a-z A-Z)_STATE=yes" Makefile || { echo "port: python: $m was not built" >&2; exit 1; }; done
grep -q "^DYNLOADFILE=.*dynload_shlib.o" Makefile || { echo "port: python: built without dynamic loading" >&2; exit 1; }

install -m 755 python "$out/bin/python"
cp "$out/bin/python" "$out/bin/python3"
# The standard library, as source, without what a running system has no use for.
lib="$out/usr/lib/python3.14"
rm -rf "$lib"
mkdir -p "$lib/lib-dynload" "$lib/site-packages"
( cd Lib && find . -type d \( -name test -o -name tests -o -name __pycache__ -o -name idlelib -o -name tkinter \
      -o -name turtledemo -o -name lib2to3 -o -name site-packages \) -prune -o -type f -print \
  | while read -r f; do install -D -m 644 "$f" "$lib/$f"; done )
: > "$lib/lib-dynload/.keep"
# The build's configuration as sysconfig reads it (venv and sysconfig.get_paths need it).
install -m 644 build/lib.linux-wasm32-3.14/_sysconfigdata__linux_.py build/lib.linux-wasm32-3.14/_sysconfig_vars__linux_.json "$lib/"
# Compiled, as named at the top. (The files that are not Python 3, data for tests elsewhere, are none of
# these: every one must compile.) -d gives each code object its path in the image.
quietly compileall.log "$build_python" -I -m compileall -q -j0 -o 0 --invalidation-mode unchecked-hash -d /usr/lib/python3.14 "$lib"
mark_built "$name"
echo "port: $name 3.14.10 ($(find "$lib" -name '*.py' | wc -l) library modules, $(find "$lib" -name '*.pyc' | wc -l) compiled)"
