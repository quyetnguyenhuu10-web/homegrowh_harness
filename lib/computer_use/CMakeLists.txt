cmake_minimum_required(VERSION 3.25)

if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    project(computer_use LANGUAGES CXX)
endif()

if(NOT WIN32)
    message(FATAL_ERROR "computer_use currently supports Windows only")
endif()

if(NOT TARGET nlohmann_json::nlohmann_json)
    if(COMPUTER_USE_NLOHMANN_SOURCE_DIR)
        # An existing nlohmann/json source checkout can be supplied when the
        # machine has no installed CMake package. No automatic network fetch.
        add_subdirectory("${COMPUTER_USE_NLOHMANN_SOURCE_DIR}"
            "${CMAKE_CURRENT_BINARY_DIR}/nlohmann_json" EXCLUDE_FROM_ALL)
    else()
        find_package(nlohmann_json 3.12 CONFIG REQUIRED)
    endif()
endif()

add_library(computer_use STATIC
    src/computer_use.cpp
    src/windows/windows.cpp
    src/windows/capture.cpp
    src/windows/png.cpp
    src/windows/input.cpp
    src/windows/window_state.cpp
    src/windows/launch.cpp
    src/windows/uia.cpp
    src/windows/actions.cpp
)
add_library(computer_use::computer_use ALIAS computer_use)
target_include_directories(computer_use PUBLIC include PRIVATE src)
target_compile_features(computer_use PUBLIC cxx_std_20)
target_compile_definitions(computer_use PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
target_link_libraries(computer_use PUBLIC nlohmann_json::nlohmann_json PRIVATE Uiautomationcore Ole32 OleAut32 User32 Gdi32 Windowscodecs)
if(MSVC)
    target_compile_options(computer_use PRIVATE /utf-8 /W4)
endif()

option(COMPUTER_USE_BUILD_TESTS "Build independent computer_use tests" OFF)
if(COMPUTER_USE_BUILD_TESTS)
    enable_testing()
    add_executable(computer_use_test tests/computer_use_test.cpp)
    target_link_libraries(computer_use_test PRIVATE computer_use::computer_use User32)
    add_test(NAME computer_use_test COMMAND computer_use_test)
    set_tests_properties(computer_use_test PROPERTIES TIMEOUT 35)
    add_executable(computer_use_launch_fixture tests/launch_fixture.cpp)
    add_executable(computer_use_launch_test tests/launch_test.cpp)
    add_dependencies(computer_use_launch_test computer_use_launch_fixture)
    target_link_libraries(computer_use_launch_test PRIVATE computer_use::computer_use)
    add_test(NAME computer_use_launch_test COMMAND computer_use_launch_test
        "$<TARGET_FILE:computer_use_launch_fixture>")
    set_tests_properties(computer_use_launch_test PROPERTIES TIMEOUT 15)
endif()
