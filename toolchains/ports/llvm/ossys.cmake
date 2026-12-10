# CMake toolchain file for building LLVM (and anything else that uses CMake) as programs for OSSys:
# ossys-cc and ossys-c++ as the compilers, a Linux-like system with no shared libraries.
# Used by toolchains/ports/llvm/build.sh, which passes OSSYS_REPO.
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR wasm32)
set(CMAKE_CROSSCOMPILING ON)

if(NOT OSSYS_REPO)
  set(OSSYS_REPO "$ENV{OSSYS_REPO}")
endif()
set(CMAKE_C_COMPILER "${OSSYS_REPO}/toolchains/musl/ossys-cc")
set(CMAKE_CXX_COMPILER "${OSSYS_REPO}/toolchains/musl/ossys-c++")
set(CMAKE_AR "$ENV{WASI_SDK_PATH}/bin/llvm-ar" CACHE FILEPATH "")
set(CMAKE_RANLIB "$ENV{WASI_SDK_PATH}/bin/llvm-ranlib" CACHE FILEPATH "")
set(CMAKE_NM "$ENV{WASI_SDK_PATH}/bin/llvm-nm" CACHE FILEPATH "")
set(CMAKE_STRIP "$ENV{WASI_SDK_PATH}/bin/llvm-strip" CACHE FILEPATH "")
set(CMAKE_C_COMPILER_TARGET wasm32-unknown-unknown)
set(CMAKE_CXX_COMPILER_TARGET wasm32-unknown-unknown)

# Executables only: there are no shared libraries for C++ (ossys-c++ refuses -dynamic).
set_property(GLOBAL PROPERTY TARGET_SUPPORTS_SHARED_LIBS FALSE)
set(CMAKE_EXECUTABLE_SUFFIX "")

# The threaded C library and libc++ (ossys-cc -pthread), although LLVM is
# built without threads (LLVM_ENABLE_THREADS=OFF) and starts none: our unthreaded libc++ has no
# std::mutex, <future> or std::async, which LLVM uses whatever LLVM_ENABLE_THREADS says
# (ThreadPool.h's single-thread executor is std::async(std::launch::deferred, ...)).
set(CMAKE_C_FLAGS_INIT "-pthread")
# CLANG_BUILD_STATIC: clang/Support/Compiler.h chooses CLANG_ABI by object format, and knows wasm
# only by __WASM__, which no compiler defines (clang's is __wasm__): with neither __ELF__ nor that,
# CLANG_ABI and CLANG_ABI_EXPORT are left undefined. Saying the build is static settles it.
set(CMAKE_CXX_FLAGS_INIT "-pthread -DCLANG_BUILD_STATIC")
set(CMAKE_EXE_LINKER_FLAGS_INIT "-pthread")
set(CMAKE_SYSROOT "${OSSYS_REPO}/.cache/sysroot-threads")
set(CMAKE_FIND_ROOT_PATH "${OSSYS_REPO}/.cache/sysroot-threads")
set(CMAKE_FIND_ROOT_PATH_MODE_PROGRAM NEVER)
set(CMAKE_FIND_ROOT_PATH_MODE_LIBRARY ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_INCLUDE ONLY)
set(CMAKE_FIND_ROOT_PATH_MODE_PACKAGE ONLY)

# (try_compile links whole programs, as it must: LLVM's checks for functions need the link to fail
# when the C library lacks one. The recipe sets OSSYS_CC_NOPOLL=1 while configuring, so that each
# check skips ossys-cc's loop pass.)
