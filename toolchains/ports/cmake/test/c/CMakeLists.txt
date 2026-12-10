cmake_minimum_required(VERSION 3.20)
project(hello VERSION 1.2.3 LANGUAGES C)
find_package(Threads)
configure_file(config.h.in config.h)
add_custom_command(OUTPUT gen.c
  COMMAND ${CMAKE_COMMAND} -E copy ${CMAKE_CURRENT_SOURCE_DIR}/gen.c.in ${CMAKE_CURRENT_BINARY_DIR}/gen.c
  DEPENDS gen.c.in)
add_library(greet greet.c)
add_executable(hello main.c ${CMAKE_CURRENT_BINARY_DIR}/gen.c)
target_include_directories(hello PRIVATE ${CMAKE_CURRENT_BINARY_DIR})
target_link_libraries(hello PRIVATE greet)
# The platform as CMake sees it inside OSSys, and a program it builds and runs itself (try_run).
include(CheckCSourceRuns)
check_c_source_runs("int main(void) { return 0; }" HELLO_RUNS)
get_property(shared GLOBAL PROPERTY TARGET_SUPPORTS_SHARED_LIBS)
message(STATUS "platform: ${CMAKE_SYSTEM_NAME} ${CMAKE_SYSTEM_PROCESSOR}, ar ${CMAKE_AR}, shared libraries ${shared}, try_run ${HELLO_RUNS}")
