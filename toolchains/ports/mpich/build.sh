#!/usr/bin/env bash
# MPICH 5.0.3, for developing MPI programs inside OSSys: the library for C, Fortran (mpif.h, mpi, mpi_f08) and MPI-IO, the
# wrappers mpicc, mpicxx, mpifort (mpif90, mpif77), and Hydra's mpiexec (mpirun). Several ranks on one machine, each a
# process; they talk through memory they share (ADR 0208). Licence: MPICH's own, permissive (COPYRIGHT); with json-c (MIT) in it.
#
# Installed in the image (nothing of it is loaded until asked for):
#   /usr/bin/mpicc, mpicxx, mpic++, mpifort, mpif90, mpif77    around OSSys's clang, clang++ and flang
#   /usr/bin/mpiexec, mpirun, hydra_pmi_proxy, mpichversion
#   /usr/include/mpich      mpi.h, mpif.h, the .mod files, ISO_Fortran_binding.h (flang's)
#   /usr/lib/mpich          libmpi.a, libmpifort.a: one flavour, for programs with threads (-pthread, -fopenmp) and without:
#                           compiled with atomics against the unthreaded C library, whose headers are the threaded one's
#
# The device is ch3 with a channel of OSSys's own, channel/channel.c, put in the place of MPICH's sock channel (so that
# configure and the Makefiles are as released: no autotools). Fortran is compiled by the flang in the image, run by
# flang.ts, so the .mod files are its own.
# Left out: libfabric and UCX, graphics cards, hwloc, the C++ bindings (gone from MPI since 3.0; mpicxx compiles C++ that
# calls the C ones), processes started by a program (MPI_Comm_spawn), shared libraries, the manual pages.
#   .cache/programs/mpi: two small programs for the tests (test/)
# MPICH_JOBS: how many files to compile at once.
source "$(dirname "$0")/../lib.sh"
here="$(port mpich)"
version=5.0.3
llvm="$ports/llvm/root/usr"
inc="$out/usr/include/mpich" lib="$out/usr/lib/mpich" doc="$out/usr/share/doc/mpich"
programs=(mpicc mpicxx mpic++ mpifort mpif90 mpif77 mpiexec mpirun hydra_pmi_proxy mpichversion)
if [ ! -x "$llvm/bin/flang" ]; then
  # (No compiler in the image, OSSYS_LLVM=0: nothing to use it with.)
  for p in "${programs[@]}"; do rm -f "$out/usr/bin/$p"; done
  rm -rf "$inc" "$lib" "$doc" "$ports/.mpich.built"
  echo "port: mpich: left out (no flang in the image)"; exit 0
fi
up_to_date mpich "$here"/channel/* "$here"/patches/*.patch "$here"/test/* "$here/flang.ts" "$here/mpif.py" "$ports/llvm/mods.from" "$repo/packages/c/include/ossys/shared.h" &&
  [ -f "$lib/libmpi.a" ] && [ -f "$inc/mpi_f08.mod" ] && [ -f "$out/usr/bin/mpiexec" ] && { echo "port: mpich $version is up to date"; exit 0; }

src="$(fetch "https://www.mpich.org/static/downloads/$version/mpich-$version.tar.gz" 918238f0f68360f4b101138fe83f458a2b10851403de45f330b384acdfc6630d)"
for p in "$here"/patches/*.patch; do patch -s -d "$src" -p1 < "$p"; done
# (patch gives what it changes today's date; nothing may look as if configure or the Makefiles were to be made again.)
sock="$src/src/mpid/ch3/channels/sock"
cp "$here"/channel/*.h "$sock/include/"
for f in "$sock"/src/*.c "$src"/src/mpid/ch3/util/sock/*.c; do echo "/* Not used: OSSys's channel is in ch3_progress.c. */" > "$f"; done
cp "$here/channel/channel.c" "$sock/src/ch3_progress.c"
sed -i 's/^DEVICE="\${device_name}:\${channel_name}"$/DEVICE="ch3:ossys"/' "$src/configure"
grep -q '^DEVICE="ch3:ossys"$' "$src/configure" || { echo "port: mpich: configure is not as expected" >&2; exit 1; }

build="$ports/mpich-build" stage="$ports/mpich-stage"
rm -rf "$build" "$stage"
mkdir -p "$build/fortran"
cp "$ports/llvm-build/src/flang/include/flang/ISO_Fortran_binding.h" "$build/fortran/"
printf '#!/bin/sh\nexec node "%s" "$@"\n' "$here/flang.ts" > "$build/flang"
chmod 755 "$build/flang"
# What configure would run a program to find.
cat > "$build/cross" <<END
CROSS_F77_SIZEOF_INTEGER=4
CROSS_F77_SIZEOF_REAL=4
CROSS_F77_SIZEOF_LOGICAL=4
CROSS_F77_SIZEOF_DOUBLE_PRECISION=8
CROSS_F77_TRUE_VALUE=1
CROSS_F77_FALSE_VALUE=0
CROSS_F90_ADDRESS_KIND=4
CROSS_F90_OFFSET_KIND=8
CROSS_F90_INTEGER_KIND=4
END
cd "$build"
# (No loop checks in the launcher, which waits in poll; the library's are its program's affair.)
export OSSYS_CC_NOPOLL=1
quietly configure.log "$src/configure" "${host_args[@]}" --prefix=/usr --includedir=/usr/include/mpich --libdir=/usr/lib/mpich \
  --with-device=ch3:sock --with-pm=hydra --disable-shared --enable-static --with-cross="$build/cross" --enable-threads=multiple \
  --enable-fast=O2,ndebug --enable-romio --with-file-system=ufs --disable-cxx --disable-doc --without-hwloc \
  --without-cuda --without-hip --without-ze FC="$build/flang" F77="$build/flang" \
  CFLAGS="-matomics -mbulk-memory -ffile-prefix-map=$src/=" CPPFLAGS="-I$repo/packages/c/include -I$build/fortran" \
  LDFLAGS="-Wl,--strip-debug"
grep -q '^\*\*\* Fortran : mpif.h, use mpi, use mpi_f08$' configure.log || { echo "port: mpich: configure left out some of Fortran: see $build/configure.log" >&2; exit 1; }
# (What mpichversion and mpiexec -info say of how this was made, without the build machine's paths.)
sed -i -e "s|$ports/||g" -e "s|$repo/||g" src/include/mpichinfo.h src/pm/hydra/hydra_config.h
# (mpi_f08 calls two C functions without all their arguments, which WebAssembly does not allow: MPI_Info_create_env's argc
# and argv, and the place of MPI_Pcontrol's "...". They are given as nothing.)
f08="src/binding/fortran/use_mpi_f08"
sed -i -e '/^FUNCTION MPIR_Info_create_env_c(info)/,/^END FUNCTION/{s/(info)/(none, nor, info)/;s/INTEGER(c_Info), INTENT(out) :: info/INTEGER(c_int), VALUE :: none, nor\n    &/}' \
  -e '/^FUNCTION MPIR_Pcontrol_c(level)/,/^END FUNCTION/{s/(level)/(level, none)/;s/:: level/:: level, none/}' "$f08/mpi_c_interface_nobuf.f90"
sed -i -e 's/MPIR_Info_create_env_c(info%/MPIR_Info_create_env_c(0_c_int, 0_c_int, info%/' -e 's/MPIR_Pcontrol_c(level)/MPIR_Pcontrol_c(level, 0_c_int)/' "$f08"/wrappers_f/*f08ts.f90
# (MPI_TYPE_NULL_DELETE_FN for Fortran has one argument more than it is called with.)
sed -i 's/MPI_Fint \*ierror, MPI_Fint \*ierr)/MPI_Fint *ierror)/' "$src"/src/binding/fortran/mpif_h/fortran_binding.c "$src"/src/binding/fortran/mpif_h/fortran_profile.h
quietly build.log make -j"${MPICH_JOBS:-$(nproc)}"
quietly install.log make install DESTDIR="$stage"

mkdir -p "$out/usr/bin" "$doc"
rm -rf "$inc" "$lib"
mkdir -p "$inc" "$lib"
cp "$stage"/usr/include/mpich/* "$build/fortran/ISO_Fortran_binding.h" "$inc/"
python3 "$here/mpif.py" "$stage/usr/include/mpich/mpif.h" "$build/src/binding/fortran/use_mpi/mpi_base.f90" > "$inc/mpif.h"
cp "$stage/usr/lib/mpich/libmpi.a" "$stage/usr/lib/mpich/libmpifort.a" "$lib/"
"$WASI_SDK_PATH/bin/llvm-strip" -g "$lib"/*.a
# The wrappers: for the compilers in the image, and no run-time library paths.
for w in mpicc mpicxx mpifort; do
  sed -i -e '1s|.*|#!/bin/bash|' -e 's|^CC=.*|CC="clang"|' -e 's|^CXX=.*|CXX="clang++"|' -e 's|^FC=.*|FC="flang"|' \
    -e 's|^modincdir=.*|modincdir=/usr/include/mpich|' "$stage/usr/bin/$w"
  if grep -n -F "$repo" "$stage/usr/bin/$w" >&2; then echo "port: mpich: $w names the build machine" >&2; exit 1; fi
done
mv "$stage/usr/bin/mpiexec.hydra" "$stage/usr/bin/mpiexec.new" && rm -f "$stage/usr/bin/mpiexec" && mv "$stage/usr/bin/mpiexec.new" "$stage/usr/bin/mpiexec"
ln -sf mpiexec "$stage/usr/bin/mpirun"
for p in "${programs[@]}"; do rm -f "$out/usr/bin/$p"; cp -P "$stage/usr/bin/$p" "$out/usr/bin/$p"; done
install -m 644 "$src/COPYRIGHT" "$doc/COPYRIGHT"
install -m 644 "$src/modules/json-c/COPYING" "$doc/json-c-COPYING"
# For packages/personalities/test/mpi.test.ts.
tests="$repo/.cache/programs/mpi"
mkdir -p "$tests"
"$CC" -matomics -mbulk-memory -O2 -Wall -Werror -I"$inc" "$here/test/mpitest.c" -o "$tests/mpitest.wasm" -L"$lib" -lmpi
for t in mpiftest.f mpif08test.f90; do
  quietly "$tests/$t.log" "$build/flang" -O2 -I"$inc" "$here/test/$t" -o "$tests/${t%.*}.wasm" -L"$lib" -lmpifort -lmpi
  # (A function called with other arguments than it takes is only a warning to the linker, and ends the program.)
  if grep "signature mismatch" "$tests/$t.log" >&2; then echo "port: mpich: $t is linked wrongly" >&2; exit 1; fi
done
mark_built mpich
echo "port: mpich $version -> libmpi.a $(( $(stat -c %s "$lib/libmpi.a") / 1024 )) KiB, mpiexec $(( $(stat -c %s "$out/usr/bin/mpiexec") / 1024 )) KiB"
