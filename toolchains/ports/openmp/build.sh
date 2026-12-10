#!/usr/bin/env bash
# The OpenMP runtime, LLVM's libomp, from LLVM 23.1.0 (the release of the pinned wasi-sdk's clang and of
# the clang and flang in the image), for programs with threads: OpenMP's
# threads are threads, so there is only a threaded flavour. Apache-2.0 with LLVM exceptions.
#
# Installed:
#   .cache/sysroot-threads/lib/libomp.a           the runtime, static (wasm32 has no shared libomp)
#   .cache/sysroot-threads/include/omp.h, ompx.h  its headers
#   .cache/ports/openmp/omp_lib.F90, omp_lib.h    Fortran's module source and include file, made from the
#                                                 release's .var files; llvm/package.sh has flang compile the
#                                                 module (omp_lib.mod, omp_lib_kinds.mod) on the Node stack
# llvm/package.sh puts the library and headers into the image's /usr/lib/ossys-sysroot (lib/threads,
# include), where clang -fopenmp and flang -fopenmp inside OSSys find them.
#
# From the cross toolchain (ports):  ossys-cc -pthread -fopenmp prog.c -lomp
#   (ossys-c++ the same). -pthread because OpenMP needs the threaded C library and atomics; -lomp because
#   clang's WebAssembly tool chain does not add it. The library is C++ built without exceptions or RTTI and
#   needs nothing of libc++ but what the C library has, so a C program links it with ossys-cc alone.
#
# No CMake: LLVM 23's OpenMP builds only under the runtimes build (llvm-project/runtimes), which wants
# much of LLVM's CMake. The sources are few: compiled one by one with ossys-c++ -pthread, the list and
# the flags taken from openmp/runtime/src/CMakeLists.txt and openmp/cmake/modules/LibompHandleFlags.cmake,
# kmp_config.h made here from kmp_config.h.cmake with what its configure checks find for OSSys, and the
# message catalogue made by the release's own message-converter.py. If the pinned version changes, read
# those files again.
#
# Upstream knows wasm32 (KMP_ARCH_WASM, for Emscripten and wasi-threads). OSSys is a Linux to the
# runtime (ossys-cc defines __linux__): patches/ossys.patch, ours, makes it treat WebAssembly as it
# treats Emscripten where the two differ from a Linux on a real processor: no processor affinity (there
# is no sched_getaffinity to bind threads to processors), no dlsym (the program is static). Threads,
# their barriers and locks are upstream's Linux code: pthreads, and futexes (KMP_USE_FUTEX), which the
# POSIX personality makes Atomics.wait on the shared memory.
#
# Left out: OMPT (the tools interface), OMPD, ITT notifications, statistics, libomptarget (offloading),
# hwloc. The GNU compatibility entry points (GOMP_*, kmp_gsupport.cpp) are in, for gcc-built objects.
#
# OPENMP_JOBS: how many files to compile at once (the number of processors if unset).
source "$(dirname "$0")/../lib.sh"

version=23.1.0
sha256=ab1f0e3ec52448c33e8782eaf0422504b87c7b016b22514653ee0d8fcee479ff
jobs_max="${OPENMP_JOBS:-$(nproc)}"
here="$(port openmp)"
sysroot="${OSSYS_SYSROOT_THREADS:-$repo/.cache/sysroot-threads}"
stage="$ports/openmp"
export OSSYS_CC_THREADS=1
up_to_date openmp "$sysroot/.built-from" "$here"/patches/*.patch "$repo/toolchains/musl/ossys-c++" &&
  [ -f "$sysroot/lib/libomp.a" ] && [ -f "$sysroot/include/omp.h" ] && [ -f "$stage/omp_lib.F90" ] && {
  echo "port: openmp $version is up to date"; exit 0; }

# ---- The source: openmp/ of the release tarball (the one llvm and libcxx use) -----------------
url="https://github.com/llvm/llvm-project/releases/download/llvmorg-$version/llvm-project-$version.src.tar.xz"
file="$ports/$(basename "$url")"
[ -f "$file" ] || curl -fsSL -o "$file" "$url"
echo "$sha256  $file" | sha256sum -c - >/dev/null
src="$ports/openmp-$version.src"
# (Unpacked again when the patches change: .unpacked holds their hash.)
patched="$(cat "$here"/patches/*.patch | sha256sum | cut -d' ' -f1)"
if [ "$(cat "$src/.unpacked" 2>/dev/null)" != "$patched" ]; then
  rm -rf "$src"
  mkdir -p "$src"
  python3 -I -c "
import tarfile, sys
skip = ('/test/', '/docs/', '/unittests/', '/device/', '/libompd/', '/tools/archer/', '/tools/omptest/', '/tools/multiplex/')
with tarfile.open(sys.argv[1], 'r|xz') as t:
    for m in t:
        rel = m.name.split('/', 1)[1] if '/' in m.name else ''
        if not rel.startswith('openmp/') or any(s in '/' + rel for s in skip): continue
        if not (m.isfile() or m.isdir()): continue
        m.name = rel
        t.extract(m, sys.argv[2], filter='data')" "$file" "$src"
  for p in "$here"/patches/*.patch; do patch -d "$src" -p1 --quiet < "$p"; done
  echo "$patched" > "$src/.unpacked"
fi
rt="$src/openmp/runtime"
[ -f "$rt/src/kmp_runtime.cpp" ] || { echo "port: openmp: $rt/src/kmp_runtime.cpp is not in the source: unpack again (remove $src)" >&2; exit 1; }

build="$ports/openmp-build"
rm -rf "$build"
mkdir -p "$build/gen" "$build/obj" "$stage"
gen="$build/gen"

# ---- Made files ---------------------------------------------------------------------------------
# (openmp/CMakeLists.txt: libomp 5.0, OpenMP 201611, the build number from kmp_version.cpp, no date.)
major=5 minor=0 yearmonth=201611 date=No_Timestamp
buildno="$(sed -n 's/^#define KMP_VERSION_BUILD \([0-9]*\)$/\1/p' "$rt/src/kmp_version.cpp")"
[ -n "$buildno" ] || { echo "port: openmp: no KMP_VERSION_BUILD in kmp_version.cpp" >&2; exit 1; }
configure() { # configure <from> <to>: CMake's configure_file @ONLY, for the variables these files use
  sed -e "s/@LIBOMP_VERSION_MAJOR@/$major/g" -e "s/@LIBOMP_VERSION_MINOR@/$minor/g" \
      -e "s/@LIBOMP_VERSION_BUILD@/$buildno/g" -e "s/@LIBOMP_BUILD_DATE@/$date/g" \
      -e "s/@LIBOMP_OMP_YEAR_MONTH@/$yearmonth/g" -e "s/@LIBOMP_LEGAL_ARCH@/wasm32/g" \
      -e "s/@LIBOMP_LIB_FILE@/libomp.a/g" "$1" > "$2"
  if grep -q '@[A-Z_]*@' "$2"; then echo "port: openmp: $2 still has $(grep -o '@[A-Z_]*@' "$2" | head -1)" >&2; exit 1; fi
}
configure "$rt/src/include/omp.h.var" "$gen/omp.h"
configure "$rt/src/include/ompx.h.var" "$gen/ompx.h"
configure "$src/openmp/module/omp_lib.F90.var" "$gen/omp_lib.F90"
configure "$src/openmp/module/omp_lib.h.var" "$gen/omp_lib.h"
# kmp_config.h: each #cmakedefine01 is 1 if named here (what config-ix.cmake finds for this target and
# what runtime/CMakeLists.txt then decides: a static release library, no tools interfaces), else 0.
on=" LIBOMP_HAVE_WEAK_ATTRIBUTE LIBOMP_HAVE_ALIGNED_ALLOC LIBOMP_HAVE_POSIX_MEMALIGN LIBOMP_USE_CANCEL_THREADS "
configure "$rt/src/kmp_config.h.cmake" "$gen/kmp_config.h.in"
while IFS= read -r line; do
  case "$line" in
    "#cmakedefine01 "*) name="${line#\#cmakedefine01 }"
      case "$on" in *" $name "*) echo "#define $name 1" ;; *) echo "#define $name 0" ;; esac ;;
    *) printf '%s\n' "$line" ;;
  esac
done < "$gen/kmp_config.h.in" > "$gen/kmp_config.h"
python3 -E -s "$rt/tools/message-converter.py" --enum="$gen/kmp_i18n_id.inc" "$rt/src/i18n/en_US.txt"
python3 -E -s "$rt/tools/message-converter.py" --default="$gen/kmp_i18n_default.inc" "$rt/src/i18n/en_US.txt"

# ---- Compiling ----------------------------------------------------------------------------------
# (runtime/src/CMakeLists.txt: the Unix files. z_Linux_asm.S has nothing for wasm32.)
files=(kmp_adt kmp_alloc kmp_atomic kmp_csupport kmp_debug kmp_itt kmp_invoke_microtask kmp_environment
  kmp_error kmp_global kmp_i18n kmp_io kmp_runtime kmp_settings kmp_str kmp_tasking kmp_threadprivate
  kmp_utility kmp_barrier kmp_wait_release kmp_affinity kmp_dispatch kmp_lock kmp_sched kmp_collapse
  z_Linux_util kmp_gsupport kmp_taskdeps kmp_cancel kmp_ftn_cdecl kmp_ftn_extra kmp_version)
# (LibompDefinitions.cmake and LibompHandleFlags.cmake, for clang.)
flags=(-std=c++17 -O2 -DNDEBUG -pthread -D_GNU_SOURCE -D_REENTRANT -fno-exceptions -fno-rtti
  -I"$gen" -I"$rt/src" -I"$rt/src/i18n" -I"$rt/src/include" -I"$rt/src/thirdparty/ittnotify"
  -Wno-covered-switch-default -Wno-frame-address -Wno-strict-aliasing -Wno-switch -Wno-uninitialized
  -Wno-return-type-c-linkage -Wno-cast-qual -Wno-int-to-void-pointer-cast -Wno-unused-command-line-argument)
cxx="$repo/toolchains/musl/ossys-c++"
for f in "${files[@]}"; do
  while [ "$(jobs -rp | wc -l)" -ge "$jobs_max" ]; do wait -n || true; done
  ( "$cxx" -c "${flags[@]}" "$rt/src/$f.cpp" -o "$build/obj/$f.o" >"$build/obj/$f.log" 2>&1 || echo "$f" >> "$build/failed" ) &
done
wait
if [ -s "$build/failed" ]; then
  while read -r f; do echo "port: openmp: failed: $f" >&2; grep -m 12 error "$build/obj/$f.log" >&2 || tail -12 "$build/obj/$f.log" >&2; done < "$build/failed"
  exit 1
fi
rm -f "$build/libomp.a"
"$AR" rcs "$build/libomp.a" "$build"/obj/*.o

# ---- Installing (the headers last, so that a failed build leaves the old ones) ------------------
cp "$build/libomp.a" "$sysroot/lib/libomp.a"
cp "$gen/omp.h" "$gen/ompx.h" "$sysroot/include/"
cp "$gen/omp_lib.F90" "$gen/omp_lib.h" "$stage/"
mark_built openmp
echo "port: openmp $version -> libomp.a $(( $(stat -c %s "$sysroot/lib/libomp.a") / 1024 )) KiB in $sysroot/lib"
