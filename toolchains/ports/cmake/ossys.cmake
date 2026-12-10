# OSSys as a CMake platform: Modules/Platform/ossys.cmake, which CMake reads when CMAKE_SYSTEM_NAME
# is "ossys", what `uname -s` says inside OSSys (written for OSSys by toolchains/ports/cmake/build.sh).
#
# Programs are WebAssembly modules run by OSSys's POSIX personality: a Unix with Linux's system calls,
# built by /usr/bin/clang and clang++ (found by CMake's own search: there is no cc or c++) against the
# C library and libc++ in /usr/lib/ossys-sysroot, and linked statically by wasm-ld. There are no shared
# libraries (add_library(... SHARED) makes a static one, with CMake's own warning) and no
# file suffix for a program. Archives are made by llvm-ar, which writes their index itself.
set(UNIX 1)
set(CMAKE_EXECUTABLE_SUFFIX "")
set(CMAKE_STATIC_LIBRARY_PREFIX "lib")
set(CMAKE_STATIC_LIBRARY_SUFFIX ".a")
set(CMAKE_SHARED_LIBRARY_PREFIX "lib")
set(CMAKE_SHARED_LIBRARY_SUFFIX ".so")
set(CMAKE_SHARED_MODULE_PREFIX "lib")
set(CMAKE_SHARED_MODULE_SUFFIX ".so")
set(CMAKE_FIND_LIBRARY_PREFIXES "lib")
set(CMAKE_FIND_LIBRARY_SUFFIXES ".a")
set(CMAKE_DL_LIBS "")
set_property(GLOBAL PROPERTY TARGET_SUPPORTS_SHARED_LIBS FALSE)
# (Programs find the C library's headers and archives through the compiler's configuration files,
# /usr/bin/clang.cfg and clang++.cfg; nothing is installed under /usr/local by default here.)
set(CMAKE_SKIP_RPATH TRUE)
foreach(lang C CXX)
  set(CMAKE_${lang}_ARCHIVE_FINISH ":")
endforeach()
include(Platform/UnixPaths)
