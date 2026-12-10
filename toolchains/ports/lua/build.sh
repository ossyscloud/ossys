#!/usr/bin/env bash
# Lua 5.2.4: the library mpv's scripts (its on-screen controller among them) are written for, and the standalone
# interpreter, /usr/bin/lua. The library is unpatched; the interpreter has one change of OSSys's, below. Licence: MIT
# (the notice at the end of lua.h, installed with our patch and a note of the source in /usr/share/doc/lua). No luac.
#
# Lua raises its errors by longjmp, so both are built with ossys-cc -ossys-sjlj (setjmp and longjmp on WebAssembly
# exceptions, no Asyncify). Not LUA_USE_POSIX itself: that would choose _setjmp and _longjmp, which the option does
# not lower; the rest of what it chooses is named one by one (the same for both).
#
# The library is for programs linked with -ossys-sjlj and threads: threaded, into .cache/ports/dev-threads-sjlj beside
# the libpng and FreeType of that flavour (toolchains/ports/sjlj-libs, which is built first, as it clears the directory
# when it is built again).
#
# The interpreter is compiled again from the same sources without threads (a program of its own needs none), into
# src/program. Line editing: plain fgets, Lua's own when LUA_USE_READLINE is not set (libedit forks for vi mode's
# editor and keeps a setjmp of its own, either of which needs Asyncify), so the terminal edits the line and there is
# no history. No C modules by require (no LUA_USE_DLOPEN); Lua modules by require work. One change,
# prompt-outside-pcall.patch (lua.c only, so nothing of the library): the prompt's lines are read outside any protected
# call (main runs the prompt's loop after pmain, and only what is done with a line is protected), so that waiting there
# lua has none of the call machinery on its stack that every Lua call goes through, and its wait-path list need not
# name it (named, it cost up to 6% in use). The prompt behaves as before.
#
# lua at its prompt can be frozen at its wait for a suspended session: it is linked keeping its
# function names (src/program/lua), and packages/cli/src/freeze-build.ts makes the installed one with the wait-path
# list lua.freeze beside this file (Asyncify on those functions only: the prompt's reader, none of Lua's). The
# list is recorded again with packages/cli/src/freeze-list.ts on src/program/lua, as its header says.
source "$(dirname "$0")/../lib.sh"
"$(port sjlj-libs)/build.sh"
to="$ports/dev-threads-sjlj"
linked="$ports/lua-5.2.4/src/program/lua"
finish() { mkdir -p "$out/usr/bin"; node "$repo/packages/cli/src/freeze-build.ts" "$linked" "$(port lua)/lua.freeze" "$out/usr/bin/lua"; }
up_to_date lua "$repo/.cache/sysroot-threads/.built-from" "$ports/.sjlj-libs.built" "$(port lua)/prompt-outside-pcall.patch" && [ -f "$to/lib/liblua5.2.a" ] && [ -f "$linked" ] && { finish; exit 0; }

src="$(fetch https://www.lua.org/ftp/lua-5.2.4.tar.gz b9e2e4aad6789b3b63a056d442f7b39f0ecfca3ae0f1fc0ae4e9614401b69f4b)"
cd "$src"
patch -p1 -s < "$(port lua)/prompt-outside-pcall.patch"
cd src
defs=(-DNDEBUG -DLUA_COMPAT_ALL -DLUA_USE_MKSTEMP -DLUA_USE_ISATTY -DLUA_USE_POPEN -DLUA_USE_GMTIME_R -DLUA_USE_STRTODHEX)
names=(lapi lcode lctype ldebug ldo ldump lfunc lgc llex lmem lobject lopcodes lparser lstate lstring ltable ltm lundump lvm lzio
  lauxlib lbaselib lbitlib lcorolib ldblib liolib lmathlib loslib lstrlib ltablib loadlib linit)

# The interpreter, without threads.
mkdir -p program
pobjs=()
for f in "${names[@]}" lua; do
  nice "$CC" -ossys-sjlj -O2 "${defs[@]}" -c "$f.c" -o "program/$f.o" &
  pobjs+=("program/$f.o")
done
wait
"$CC" -ossys-sjlj -O2 -o "$linked" "${pobjs[@]}" -lm

# The library, threaded.
export OSSYS_CC_THREADS=1
objs=()
for f in "${names[@]}"; do
  nice "$CC" -pthread -ossys-sjlj -O2 "${defs[@]}" -c "$f.c" -o "$f.o" &
  objs+=("$f.o")
done
wait
rm -f liblua5.2.a && "$AR" rcs liblua5.2.a "${objs[@]}"
grep -q -a "$(printf '\006setjmp')" liblua5.2.a && { echo "port: lua: a setjmp of the C library is left in it" >&2; exit 1; }
install -D -m 644 liblua5.2.a "$to/lib/liblua5.2.a"
mkdir -p "$to/include/lua5.2"
install -m 644 -t "$to/include/lua5.2" lua.h luaconf.h lualib.h lauxlib.h lua.hpp
mkdir -p "$to/lib/pkgconfig"
cat > "$to/lib/pkgconfig/lua5.2.pc" <<EOT
prefix=$to
libdir=\${prefix}/lib
includedir=\${prefix}/include/lua5.2
Name: Lua
Description: Lua 5.2 (OSSys: threads, built with -ossys-sjlj)
Version: 5.2.4
Libs: -L\${libdir} -llua5.2 -lm
Cflags: -I\${includedir}
EOT

finish
rm -rf "$out/usr/share/doc/lua" && mkdir -p "$out/usr/share/doc/lua/ossys"
install -m 644 "$(port lua)/prompt-outside-pcall.patch" "$out/usr/share/doc/lua/ossys/"
sed -n '/^\* Copyright (C) 1994-2015 Lua.org/,/^\*\//p' lua.h > "$out/usr/share/doc/lua/LICENSE"
cat > "$out/usr/share/doc/lua/SOURCE" <<'EOT'
Lua 5.2.4, by R. Ierusalimschy, L. H. de Figueiredo and W. Celes, PUC-Rio (https://www.lua.org/).
Source: https://www.lua.org/ftp/lua-5.2.4.tar.gz
SHA-256: b9e2e4aad6789b3b63a056d442f7b39f0ecfca3ae0f1fc0ae4e9614401b69f4b
Licence: MIT (LICENSE, the notice at the end of lua.h).
Built for OSSys by toolchains/ports/lua/build.sh in the OSSys source tree: the interpreter lua, with plain line
input (no readline), and one change to lua.c, ossys/prompt-outside-pcall.patch (the prompt's lines are read outside
any protected call; the prompt behaves as before).
EOT
mark_built lua
echo "port: lua 5.2.4: library (threads, sjlj) $(( $(stat -c %s "$to/lib/liblua5.2.a") / 1024 )) KiB, /usr/bin/lua $(( $(stat -c %s "$out/usr/bin/lua") / 1024 )) KiB"
