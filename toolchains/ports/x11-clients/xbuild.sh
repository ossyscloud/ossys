# Shared by the X client library and program recipes
# (xcb-proto, libxcb, libx11, libxext, ... twm, xkbcomp, x11-clients). Source it after lib.sh and
# ../xorgproto/x11.sh. (It could join x11.sh; it is kept apart so that the server's recipes stay as they are.)
#
# Libraries are static, installed with headers and .pc files under .cache/ports/dev, as the server's
# libraries are; nothing of them goes in the image. What would go in the image (programs, and the data
# they read under /usr/share/X11) is staged under .cache/ports/x11/root, laid out as the image would
# have it: the test (x11-clients/test/run.ts) installs it from there. Nothing goes to .cache/ports/out,
# so `pnpm image` does not pick any of it up.
#
# Paths compiled into the libraries and programs are the image's (/usr/share/X11/...), not the cache's:
# a library is configured with --datadir=/usr/share and its data moved to the staging tree after
# installing (x_install); a program is configured with --prefix=/usr and installed with DESTDIR.
xroot="$ports/x11/root"
mkdir -p "$xroot/usr/bin" "$xroot/usr/share/X11"
xb="$(port x11-clients)/xbuild.sh"

# x_up_to_date <name> <dep...>: up_to_date with the shared files and the named recipes as inputs (an
# argument with a slash in it is a file, such as a patch).
x_up_to_date() {
  local name="$1"; shift
  local d files=("$x11/x11.sh" "$x11/pkg-config" "$xb")
  for d in "$@"; do
    case "$d" in */*) files+=("$d") ;; *) files+=("$(port "$d")/build.sh") ;; esac
  done
  x_stamp "$name" "${files[@]}"
}

# x_need <file...>: fails unless each library or .pc file named is in dev (a dependency is built).
x_need() {
  local f
  for f in "$@"; do
    [ -f "$xdev/lib/$f" ] || [ -f "$xdev/lib/pkgconfig/$f" ] || [ -f "$xdev/share/pkgconfig/$f" ] ||
      { echo "port: needs $f: build the X recipes in order (x11-clients/build-all.sh)" >&2; exit 1; }
  done
}

# x_library <configure args...>: configures, builds and installs an autotools X library from
# the current source directory: static only, its compiled-in data paths the image's. X_CPPFLAGS adds to
# the preprocessor's flags; X_MAKE is one argument given to make (to build only some subdirectories).
x_library() {
  quietly configure.log ./configure "${host_args[@]}" --prefix="$xdev" --datadir=/usr/share \
    --enable-static --disable-shared --disable-specs --without-xmlto --without-fop --without-xsltproc \
    "$@" CFLAGS="-O2" CPPFLAGS="-I$xdev/include ${X_CPPFLAGS:-}" LDFLAGS="-L$xdev/lib"
  quietly build.log make -j4 ${X_MAKE:+"$X_MAKE"}
  x_install
}

# x_install: `make install` into a scratch DESTDIR, then what landed under the dev prefix goes to dev and
# what landed under /usr/share to the staging tree. (configure writes the data paths into the Makefiles
# already expanded, so they cannot be redirected at install time; a plain install would write into the
# build machine's own /usr/share.)
x_install() {
  local stage="$PWD/.stage"
  rm -rf "$stage"
  quietly install.log make install DESTDIR="$stage" ${X_MAKE:+"$X_MAKE"}
  cp -a "$stage$xdev/." "$xdev/"
  # (The threaded flavour's data is the same as the other's, which put it in the staging tree.)
  if [ -d "$stage/usr/share" ] && [ -z "$xflavour" ]; then
    rm -rf "$stage/usr/share/man" "$stage/usr/share/doc"
    cp -a "$stage/usr/share/." "$xroot/usr/share/"
  fi
  rm -rf "$stage"
}

# x_program <configure args...>: configures and builds an autotools X program from the current source
# directory, linked statically against the libraries in dev, and installs it into the staging tree.
# X_CPPFLAGS adds to the preprocessor's flags.
x_program() {
  quietly configure.log ./configure "${host_args[@]}" --prefix=/usr "$@" \
    CFLAGS="-O2" CPPFLAGS="-I$ports/dev/include ${X_CPPFLAGS:-}" LDFLAGS="-L$ports/dev/lib"
  quietly build.log make -j4
  quietly install.log make install DESTDIR="$xroot"
  rm -rf "$xroot/usr/share/man" "$xroot/usr/share/doc" "$xroot/usr/share/pkgconfig" "$xroot/usr/lib/pkgconfig"
  rmdir "$xroot/usr/lib" 2>/dev/null || true
}
