#!/usr/bin/env bash
# SQLite 3.54.1 (public domain), from its amalgamation: a static library for Python's sqlite3 module,
# and the sqlite3 shell, /usr/bin/sqlite3 in the image (with libedit's line editing). Unpatched.
#
# Two flavours, as zlib's: the unthreaded one (SQLITE_THREADSAFE=0) in .cache/ports/dev, for
# /bin/python-sci and the shell; OSSYS_PORT_THREADS=1, the threaded one (SQLITE_THREADSAFE=1, built with
# ossys-cc -pthread) in .cache/ports/dev-threads, for /bin/python, with a stamp of its own.
#
# Locking is the unix VFS's fcntl record locks, which are real between processes in OSSys (FileSwitch's).
# What needs memory shared between processes is left out, as OSSys has none (a MAP_SHARED
# mapping of a file is a copy, written back at msync): WAL (its -shm index is such a mapping; with
# SQLITE_OMIT_WAL, `PRAGMA journal_mode=WAL` leaves the rollback journal in place and answers "delete"),
# and memory-mapped reads (SQLITE_MAX_MMAP_SIZE=0). Loadable extensions are left out too.
source "$(dirname "$0")/../lib.sh"
dev="$ports/dev" name=sqlite threads=""
if [ -n "${OSSYS_PORT_THREADS:-}" ] && [ "${OSSYS_PORT_THREADS}" != 0 ]; then
  export OSSYS_CC_THREADS=1
  dev="$ports/dev-threads" name=sqlite-threads threads=1
  up_to_date sqlite "$repo/.cache/sysroot-threads/.built-from" || true
  [ "$(cat "$ports/.$name.built" 2>/dev/null)" = "$want" ] && exit 0
else
  # (The shell's line editing.)
  "$(port libedit)/build.sh"
  up_to_date sqlite "$ports/.libedit.built" && [ -x "$out/usr/bin/sqlite3" ] && exit 0
fi

# (sqlite.org gives SHA3-256: b6ced585c750916b1052667239a12c25a7ff34e7f06e1e6e01ecb0427657d9c4.)
src="$(fetch https://www.sqlite.org/2026/sqlite-autoconf-3540100.tar.gz 926ef8d3eab93fbf6e06011901273eec076b25594a4e1cdadd50c987f4f6d64e)"
cd "$src"
options=(-O2 -DSQLITE_THREADSAFE=${threads:-0} -DSQLITE_OMIT_WAL=1 -DSQLITE_MAX_MMAP_SIZE=0 -DSQLITE_OMIT_LOAD_EXTENSION=1
  -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_ENABLE_FTS5=1 -DSQLITE_ENABLE_RTREE=1 -DSQLITE_ENABLE_MATH_FUNCTIONS=1
  -DSQLITE_ENABLE_DBSTAT_VTAB=1 -DSQLITE_ENABLE_COLUMN_METADATA=1 -DHAVE_USLEEP=1 -DHAVE_LOCALTIME_R=1 -DHAVE_GMTIME_R=1
  -DHAVE_FDATASYNC=1 -DHAVE_STRCHRNUL=1 -DHAVE_ISNAN=1 -DHAVE_MALLOC_USABLE_SIZE=1 -DHAVE_POSIX_FALLOCATE=1 -DUSE_PREAD=1)
"$CC" "${options[@]}" -c sqlite3.c -o sqlite3.o
rm -f libsqlite3.a; "$AR" rcs libsqlite3.a sqlite3.o
install -D -m 644 libsqlite3.a "$dev/lib/libsqlite3.a"
install -D -m 644 -t "$dev/include" sqlite3.h sqlite3ext.h
if [ -z "$threads" ]; then
  "$CC" "${options[@]}" -DHAVE_EDITLINE=1 -I"$dev/include" -I"$dev/include/ncursesw" shell.c sqlite3.o \
    -L"$dev/lib" -ledit -lncursesw -lm -o sqlite3
  install -D -m 755 sqlite3 "$out/usr/bin/sqlite3"
fi
mark_built "$name"
echo "port: $name 3.54.1"
