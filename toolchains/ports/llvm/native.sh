#!/usr/bin/env bash
# Builds LLVM's table generators for the machine doing the build (llvm-tblgen, llvm-min-tblgen,
# clang-tblgen, mlir-tblgen; and for MLIR and flang mlir-linalg-ods-yaml-gen, mlir-irdl-to-cpp,
# mlir-pdll, mlir-src-sharder), which the cross-build in build.sh runs, and which build.sh runs this
# for when they are missing. Uses the build machine's g++, CMake and Ninja.
#
#   native.sh <llvm source tree, as build.sh unpacks it> <build directory>
set -euo pipefail
src="${1:?usage: native.sh <source> <build>}"
build="${2:?usage: native.sh <source> <build>}"
mkdir -p "$build"
cd "$build"
nice -n 19 cmake -G Ninja "$src/llvm" -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_COMPILER=gcc -DCMAKE_CXX_COMPILER=g++ \
  -DLLVM_ENABLE_PROJECTS="clang;mlir" -DLLVM_TARGETS_TO_BUILD=WebAssembly \
  -DLLVM_INCLUDE_TESTS=OFF -DLLVM_INCLUDE_DOCS=OFF -DLLVM_INCLUDE_BENCHMARKS=OFF -DLLVM_INCLUDE_EXAMPLES=OFF \
  -DMLIR_INCLUDE_TESTS=OFF -DMLIR_INCLUDE_DOCS=OFF \
  -DLLVM_ENABLE_ZLIB=OFF -DLLVM_ENABLE_ZSTD=OFF -DLLVM_ENABLE_LIBXML2=OFF -DLLVM_ENABLE_TERMINFO=OFF \
  -DLLVM_ENABLE_ASSERTIONS=OFF -DCLANG_ENABLE_STATIC_ANALYZER=OFF > configure.log
nice -n 19 ninja -j"${LLVM_JOBS:-4}" llvm-tblgen llvm-min-tblgen clang-tblgen mlir-tblgen \
  mlir-linalg-ods-yaml-gen mlir-irdl-to-cpp mlir-pdll mlir-src-sharder
