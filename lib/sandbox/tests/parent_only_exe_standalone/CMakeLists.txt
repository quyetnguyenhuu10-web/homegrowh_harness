cmake_minimum_required(VERSION 3.25)
project(sandbox_parent_only_exe_standalone LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
add_executable(sandbox_parent_only_exe_test ../parent_only_exe_test.cpp)
target_include_directories(sandbox_parent_only_exe_test PRIVATE
    ../../../sandbox/include
    ../../../sandbox/src
    ../../../../build/dependencies/external/nlohmann_json/src/hh_dep_nlohmann_json/include
)
target_link_libraries(sandbox_parent_only_exe_test PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/../../../../build/lib/sandbox/Release/sandbox.lib"
    Advapi32 Bcrypt Userenv)
