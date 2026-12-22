# Sourced by the recipes that build extension modules for /bin/python with Meson (numpy, matplotlib):
# make_xenv <dir> <cython source> makes in <dir> the stand-ins a cross build needs, and the files
# Meson is given (<dir>/cross.ini, <dir>/native.ini):
#   bin/python   the build-machine Python (python-host-3.14.10, the Python recipe's), reporting the
#                target's configuration: _sysconfigdata__linux_.py from Python's build, its INCLUDEPY
#                pointed at the target's headers, staged in include/python3.14
#   bin/cython   Cython, from its source, on the build machine's python3 (its C serves any Python 3)
#   bin/cc, c++  ossys-cc and ossys-c++ with threads, -dynamic for what is linked -shared (a module);
#                C++ has exceptions unless a file says -fno-exceptions, as with other compilers
#   pkgconfig    python3.pc and python-3.14.pc, the target's headers (nothing to link); a recipe may
#                add its own there
# Meson runs on the build machine's python3. Needs lib.sh's $ports, $repo and $AR.
make_xenv() {
  local xenv="$1" cython="$2"
  local build_python="$ports/python-host-3.14.10/bin/python3.14" pysrc="$ports/Python-3.14.10"
  [ -x "$build_python" ] && [ -f "$pysrc/build/lib.linux-wasm32-3.14/_sysconfigdata__linux_.py" ] \
    || { echo "port: needs Python's build (toolchains/ports/python/build.sh) first" >&2; exit 1; }
  rm -rf "$xenv"
  mkdir -p "$xenv/bin" "$xenv/sysconfig" "$xenv/include/python3.14" "$xenv/pkgconfig"
  cp -r "$pysrc/Include/." "$xenv/include/python3.14/"
  cp "$pysrc/pyconfig.h" "$xenv/include/python3.14/"
  sed "s|'INCLUDEPY': '[^']*'|'INCLUDEPY': '$xenv/include/python3.14'|" \
    "$pysrc/build/lib.linux-wasm32-3.14/_sysconfigdata__linux_.py" > "$xenv/sysconfig/_sysconfigdata__linux_.py"
  cat > "$xenv/bin/python" <<EOF
#!/bin/sh
# The build-machine Python, reporting the target's configuration (OSSys's /bin/python).
_PYTHON_SYSCONFIGDATA_NAME=_sysconfigdata__linux_ _PYTHON_HOST_PLATFORM=linux-wasm32 PYTHONPATH="$xenv/sysconfig\${PYTHONPATH:+:\$PYTHONPATH}" exec "$build_python" "\$@"
EOF
  cat > "$xenv/bin/cython" <<EOF
#!/bin/sh
PYTHONPATH="$cython" exec python3 "$cython/cython.py" "\$@"
EOF
  # (Meson takes wasm-ld for GNU ld, and groups archives, which wasm-ld need not and cannot.)
  local tool
  for tool in cc c++; do
    cat > "$xenv/bin/$tool" <<EOF
#!/usr/bin/env bash
args=() dyn=()
for a in "\$@"; do
  case "\$a" in
    -Wl,--start-group|-Wl,--end-group|-Wl,--as-needed|-Wl,--no-as-needed|-Wl,--allow-shlib-undefined|-Wl,--no-undefined) ;;
    -shared) dyn=(-dynamic); args+=("\$a") ;;
    *) args+=("\$a") ;;
  esac
done
OSSYS_CXX_EXCEPTIONS=1 exec "$repo/toolchains/musl/ossys-$tool" -pthread "\${dyn[@]}" "\${args[@]}"
EOF
  done
  chmod +x "$xenv"/bin/*
  cat > "$xenv/cross.ini" <<EOF
[binaries]
c = '$xenv/bin/cc'
cpp = '$xenv/bin/c++'
ar = '$AR'
strip = 'true'
python = '$xenv/bin/python'
python3 = '$xenv/bin/python'
pkg-config = 'pkg-config'

[host_machine]
system = 'linux'
cpu_family = 'wasm32'
cpu = 'wasm32'
endian = 'little'

[properties]
needs_exe_wrapper = true
longdouble_format = 'IEEE_QUAD_LE'
pkg_config_libdir = ['$xenv/pkgconfig']
EOF
  local pc
  for pc in python3 python-3.14; do
    printf 'Name: Python\nDescription: OSSys /bin/python\nVersion: 3.14\nCflags: -I%s\nLibs:\n' "$xenv/include/python3.14" > "$xenv/pkgconfig/$pc.pc"
  done
  # (Cython runs on the build machine: Meson takes it from the native file.)
  printf "[binaries]\ncython = '%s'\n" "$xenv/bin/cython" > "$xenv/native.ini"
}
