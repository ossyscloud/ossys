cmake_minimum_required(VERSION 3.20)
project(hello VERSION 2.0 LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 17)
configure_file(config.h.in config.h)
add_custom_command(OUTPUT gen.cpp
  COMMAND ${CMAKE_COMMAND} -E copy ${CMAKE_CURRENT_SOURCE_DIR}/gen.cpp.in ${CMAKE_CURRENT_BINARY_DIR}/gen.cpp
  DEPENDS gen.cpp.in)
add_library(sum STATIC sum.cpp)
target_include_directories(sum PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})
add_executable(hello main.cpp ${CMAKE_CURRENT_BINARY_DIR}/gen.cpp)
target_include_directories(hello PRIVATE ${CMAKE_CURRENT_BINARY_DIR})
target_link_libraries(hello PRIVATE sum)
