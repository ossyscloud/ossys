#!/usr/bin/env bash
# OpenBLAS: BLAS and LAPACK for SciPy in /bin/python (ADR 0147), as one library, /usr/lib/libopenblas.so,
# which the extension modules that call it name as what they need (as those in C++ name libc++.so):
# one copy in a process, loaded when the first of them is imported and never before. BSD-3-Clause, and
# LAPACK's modified BSD licence (both in /usr/share/doc/openblas).
#
# All of it is C: OpenBLAS's own BLAS and its own LU, Cholesky and triangular routines, with the rest
# of LAPACK from the C that OpenBLAS ships translated from Reference LAPACK's Fortran (NOFORTRAN=1,
# its C_LAPACK), and CBLAS; no LAPACKE. Its WebAssembly target (WASM128_GENERIC) with the generic C
# kernels in place of that target's four SIMD ones (ossys-cc's passes are not told of SIMD), one
# thread (USE_THREAD=0), with locks, so that Python's threads may call it at once (USE_LOCKING=1).
#
# Four changes to its source. ctest.c takes any WebAssembly compiler for its WebAssembly target, not
# Emscripten's alone; common_linux.h's my_mbind (a NUMA policy for its buffers) does nothing, as on the
# systems OpenBLAS already leaves it out for; the translated SGELSD no longer prints its progress (left
# in the release); and, for WebAssembly, where a function called with a type it does not have traps,
# and a library does not load if an import's type is not the export's:
#   - subroutines.py (beside this) makes every Fortran SUBROUTINE a C function returning void, in the
#     definitions that still returned int and in their callers' declarations.
# The link is then made with warnings fatal: wasm-ld reports every function declared in two ways, so a
# build that ends has none.
#
# The scipy recipe runs this. Output: usr/lib/libopenblas.so and usr/share/doc/openblas in
# .cache/ports/out, copied at every run from .cache/ports/openblas-stage, which also has what a
# recipe links against (lib/libopenblas.so, include/, openblas.pc).
source "$(dirname "$0")/../lib.sh"

version=0.3.34
url="https://github.com/OpenMathLib/OpenBLAS/releases/download/v$version/OpenBLAS-$version.tar.gz"
sha256=cd7e129868320cc2d033afa920e31202dfe0b8066a5b66661900ccc0f197dfed

export OSSYS_CC_THREADS=1
here="$(port openblas)"
stage="$ports/openblas-stage"

install_stage() {
  mkdir -p "$out/usr/lib"
  cp "$stage/lib/libopenblas.so" "$out/usr/lib/libopenblas.so"
  rm -rf "$out/usr/share/doc/openblas"; mkdir -p "$out/usr/share/doc"
  cp -a "$stage/doc" "$out/usr/share/doc/openblas"
}
up_to_date openblas "$here/subroutines.py" "$here/wasm-types.py" || true
if [ "$(cat "$ports/.openblas.built" 2>/dev/null)" = "$want" ] && [ -f "$stage/lib/libopenblas.so" ]; then install_stage; exit 0; fi

src="$(fetch "$url" "$sha256")"
cd "$src"
sed -i 's/^#if defined(__EMSCRIPTEN__)$/#if defined(__EMSCRIPTEN__) || defined(__wasm__)/' ctest.c
grep -q '^#if defined(__EMSCRIPTEN__) || defined(__wasm__)$' ctest.c || { echo "port: openblas: ctest.c has changed: its test for WebAssembly was not found" >&2; exit 1; }
# (Its Linux code binds its buffers to a NUMA node by a system call OSSys does not have, and says so each time.)
sed -i 's/^#if defined (__LSB_VERSION__) || defined(ARCH_ZARCH) || defined(__PIZLONATOR_WAS_HERE__)$/#if 1 \/\/ OSSys: no mbind/' common_linux.h
grep -q '^#if 1 // OSSys: no mbind$' common_linux.h || { echo "port: openblas: common_linux.h has changed: my_mbind was not found" >&2; exit 1; }
# (The release's translated SGELSD still prints its author's notes of its progress on standard output, 19 lines of them.)
sed -i 's/fprintf(stdout,/(void)sizeof(/' lapack-netlib/SRC/sgelsd.c
if grep -l '^[^/]*printf *(std\(out\|err\)' lapack-netlib/SRC/*.c | grep -v '/xerbla'; then echo "port: openblas: these routines of LAPACK print" >&2; exit 1; fi
quietly "$src/subroutines.log" python3 -I "$here/subroutines.py" "$src"

# The compiler: ossys-cc with threads, what it compiles visible to other modules (-dynamic). OpenBLAS's
# WebAssembly target asks for SIMD in every file; and its configuration compiles a file to assembly
# (-S), which ossys-cc takes for a link (it has what it reads by then).
cc="$src/ossys-cc"
cat > "$cc" <<EOF
#!/usr/bin/env bash
args=() asm=
for a in "\$@"; do case "\$a" in -msimd128) ;; -S) asm=1; args+=("\$a") ;; *) args+=("\$a") ;; esac; done
if [ -n "\$asm" ]; then "$CC" -pthread -dynamic "\${args[@]}" 2>/dev/null; exit 0; fi
exec "$CC" -pthread -dynamic "\${args[@]}"
EOF
chmod +x "$cc"
# (The target's kernels for real GEMM and TRSM are written with SIMD: the generic ones, of the same 2 by 2 unrolling.)
kernels=(SGEMMKERNEL=../generic/gemmkernel_2x2.c DGEMMKERNEL=../generic/gemmkernel_2x2.c)
for p in S D; do for v in LN LT RN RT; do kernels+=("${p}TRSMKERNEL_$v=../generic/trsm_kernel_$v.c"); done; done
quietly "$src/build.log" make -j"$(nproc)" CC="$cc" HOSTCC=gcc AR="$AR" RANLIB="$RANLIB" TARGET=WASM128_GENERIC BINARY=32 CROSS=1 \
  NOFORTRAN=1 USE_THREAD=0 USE_LOCKING=1 NUM_THREADS=1 NO_SHARED=1 NO_LAPACKE=1 COMMON_OPT="-O2 -fPIC" "${kernels[@]}" libs netlib
[ -f libopenblas.a ] || { echo "port: openblas: no libopenblas.a" >&2; exit 1; }

rm -rf "$stage"; mkdir -p "$stage/lib" "$stage/include" "$stage/doc"
quietly "$src/link.log" "$CC" -pthread -dynamic -shared -O2 -o "$stage/lib/libopenblas.so" -Wl,--fatal-warnings \
  -Wl,--whole-archive libopenblas.a -Wl,--no-whole-archive
# (What is left returning an integer is a function: the index of a maximum, LSAME, ILAENV and their like, and xerbla_.)
functions='^(i[sdcz]a?(max|min)1?_|[sd]isnan_|[sd]laisnan_|[sd]laneg_|ieeeck_|ila[a-z0-9]+_|iparam2stage_|iparmq_|lsamen?_|xerbla_)$'
strays="$(python3 -I "$here/wasm-types.py" exports "$stage/lib/libopenblas.so" | awk -v ok="$functions" '$1 ~ /^[a-z0-9]+_$/ && $NF == "(i32)" && $1 !~ ok { print $1 }')"
[ -z "$strays" ] || { echo "port: openblas: these subroutines still return int:" $strays >&2; exit 1; }
cp cblas.h "$stage/include/"
cat > "$stage/openblas.pc" <<EOF
Name: openblas
Description: OpenBLAS $version for OSSys: BLAS, CBLAS and LAPACK in C, one thread
Version: $version
Cflags: -I$stage/include
Libs: $stage/lib/libopenblas.so
EOF
cp LICENSE "$stage/doc/LICENSE"
cp lapack-netlib/LICENSE "$stage/doc/LICENSE.LAPACK"
install -m 644 "$here/subroutines.py" "$stage/doc/subroutines.py"
cat > "$stage/doc/SOURCE" <<EOF
OpenBLAS $version (/usr/lib/libopenblas.so), built from its release
  $url
  sha256 $sha256
by OSSys's recipe toolchains/ports/openblas/build.sh (in /usr/share/doc/ossys-source): its BLAS, CBLAS and
LAPACK in C (NOFORTRAN=1: LAPACK from the C translated from Reference LAPACK's Fortran that the release
carries), the WebAssembly target with the generic kernels, one thread. Changed by the recipe: ctest.c takes
any WebAssembly compiler for that target, common_linux.h's my_mbind does nothing, lapack-netlib/SRC/sgelsd.c
does not print its progress, and subroutines.py (here)
makes every Fortran SUBROUTINE a C function returning void, where a definition or a caller's declaration
still had int.
EOF
install_stage
mark_built openblas
echo "port: openblas $version ($(( $(stat -c %s "$stage/lib/libopenblas.so") / 1024 )) KiB)"
