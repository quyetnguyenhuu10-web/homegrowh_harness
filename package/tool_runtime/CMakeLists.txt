if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    cmake_minimum_required(VERSION 3.20)
    project(tool_runtime LANGUAGES CXX)
    set(TOOL_RUNTIME_TESTS_DEFAULT ON)
else()
    set(TOOL_RUNTIME_TESTS_DEFAULT ${HH_BUILD_TESTS})
endif()

if(NOT TARGET nlohmann_json::nlohmann_json)
    find_package(nlohmann_json CONFIG REQUIRED)
endif()
if(NOT TARGET tomlplusplus::tomlplusplus)
    find_package(tomlplusplus CONFIG REQUIRED)
endif()
find_package(Threads REQUIRED)
option(TOOL_RUNTIME_BUILD_TESTS "Build isolated tool_runtime tests" ${TOOL_RUNTIME_TESTS_DEFAULT})
set(TOOL_RUNTIME_PACKAGE_DEFAULT OFF)
option(TOOL_RUNTIME_PACKAGE_WORKERS "Build and package external tool workers" ${TOOL_RUNTIME_PACKAGE_DEFAULT})

add_library(tool_runtime_core STATIC
    src/tool_runtime/error/error.cpp
    src/tool_runtime/error/error.h
    src/tool_runtime/platform/platform.cpp
    src/tool_runtime/platform/platform.h
    src/tool_runtime/process/process.cpp
    src/tool_runtime/process/process.h
    src/tool_runtime/runtime/execution.cpp
    src/tool_runtime/runtime/response.cpp
    src/tool_runtime/runtime/response.h
    src/tool_runtime/runtime/terminal.cpp
    src/tool_runtime/runtime/terminal.h
    src/tool_runtime/runtime/runtime.cpp
    src/tool_runtime/runtime/runtime.h
    src/tool_runtime/runtime/tool_rule.cpp
    src/tool_runtime/runtime/tool_rule.h
    include/tool_runtime/tool_runtime.h
)
if(WIN32)
    target_sources(tool_runtime_core PRIVATE src/tool_runtime/process/windows/process.cpp
        src/tool_runtime/process/windows/streams.cpp)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_sources(tool_runtime_core PRIVATE src/tool_runtime/process/linux/process.cpp)
else()
    message(FATAL_ERROR "Unsupported operating system")
endif()
target_compile_features(tool_runtime_core PUBLIC cxx_std_20)
target_include_directories(tool_runtime_core PUBLIC include PRIVATE src)
target_link_libraries(tool_runtime_core PUBLIC nlohmann_json::nlohmann_json PRIVATE Threads::Threads tomlplusplus::tomlplusplus)
if(MSVC)
    target_compile_options(tool_runtime_core PRIVATE /utf-8)
endif()

add_executable(tool_runtime src/tool_runtime/tool_runtime.cpp)
target_include_directories(tool_runtime PRIVATE src/tool_runtime)
target_link_libraries(tool_runtime PRIVATE tool_runtime_core)
if(DEFINED HH_EXECUTABLE_DIR)
    set_target_properties(tool_runtime PROPERTIES
        RUNTIME_OUTPUT_DIRECTORY "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_DEBUG "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_RELEASE "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_MINSIZEREL "${HH_EXECUTABLE_DIR}"
    )
endif()

if(TOOL_RUNTIME_PACKAGE_WORKERS)
    if(NOT TARGET edit_file)
        message(FATAL_ERROR "Worker packaging requires the edit_file target")
    endif()
    set(TOOLS_PACKAGE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/../tools")
    if(DEFINED TOOL_RUNTIME_NODE_EXECUTABLE AND DEFINED TOOL_RUNTIME_NPM_CLI)
        get_filename_component(TOOLS_NODE_BIN "${TOOL_RUNTIME_NODE_EXECUTABLE}" DIRECTORY)
        if(CMAKE_VERSION VERSION_LESS 3.25)
            message(FATAL_ERROR "Explicit Node worker builds require CMake 3.25 or newer")
        endif()
        add_custom_target(tool_runtime_typescript_tools
            COMMAND "${CMAKE_COMMAND}" -E env --modify "PATH=path_list_prepend:${TOOLS_NODE_BIN}" --
                "${TOOL_RUNTIME_NODE_EXECUTABLE}" "${TOOL_RUNTIME_NPM_CLI}" run build
            WORKING_DIRECTORY "${TOOLS_PACKAGE_DIR}"
            COMMENT "Building TypeScript tool worker with pinned Node"
            VERBATIM)
    else()
        find_program(NPM_EXECUTABLE NAMES npm npm.cmd REQUIRED)
        add_custom_target(tool_runtime_typescript_tools
            COMMAND "${NPM_EXECUTABLE}" run build
            WORKING_DIRECTORY "${TOOLS_PACKAGE_DIR}"
            COMMENT "Building TypeScript tool worker"
            VERBATIM)
    endif()
    add_dependencies(tool_runtime edit_file)
    add_custom_target(tool_runtime_package
        DEPENDS tool_runtime tool_runtime_typescript_tools edit_file
        COMMAND "${CMAKE_COMMAND}" -E make_directory "$<TARGET_FILE_DIR:tool_runtime>/tool_runtime_tools"
        COMMAND "${CMAKE_COMMAND}" -E copy_directory "${TOOLS_PACKAGE_DIR}/dist" "$<TARGET_FILE_DIR:tool_runtime>/tool_runtime_tools"
        COMMAND "${CMAKE_COMMAND}" -E copy_directory "${TOOLS_PACKAGE_DIR}/node_modules" "$<TARGET_FILE_DIR:tool_runtime>/tool_runtime_tools/node_modules"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different "${TOOLS_PACKAGE_DIR}/package.json" "$<TARGET_FILE_DIR:tool_runtime>/tool_runtime_tools/package.json"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different "$<TARGET_FILE:edit_file>" "$<TARGET_FILE_DIR:tool_runtime>/$<TARGET_FILE_NAME:edit_file>"
        COMMENT "Packaging tool runtime workers"
        VERBATIM
    )
else()
    add_custom_target(tool_runtime_typescript_tools)
    add_custom_target(tool_runtime_package DEPENDS tool_runtime)
endif()

if(TOOL_RUNTIME_BUILD_TESTS)
    enable_testing()
    add_executable(tool_runtime_process_fixture tests/process_fixture.cpp)
    target_compile_features(tool_runtime_process_fixture PRIVATE cxx_std_20)
    target_link_libraries(tool_runtime_process_fixture PRIVATE nlohmann_json::nlohmann_json)
    add_executable(tool_runtime_tests tests/tool_runtime_tests.cpp)
    target_include_directories(tool_runtime_tests PRIVATE src/tool_runtime)
    target_link_libraries(tool_runtime_tests PRIVATE tool_runtime_core)
    add_test(NAME tool_runtime_errors
        COMMAND tool_runtime_tests "$<TARGET_FILE:tool_runtime_process_fixture>")
    set_tests_properties(tool_runtime_errors PROPERTIES TIMEOUT 60)
    find_package(Python3 COMPONENTS Interpreter QUIET)
    if(Python3_Interpreter_FOUND)
        add_test(NAME tool_runtime_protocol
            COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/tests/protocol_tests.py"
                "$<TARGET_FILE:tool_runtime>" "$<TARGET_FILE:tool_runtime_process_fixture>")
        set_tests_properties(tool_runtime_protocol PROPERTIES TIMEOUT 60)
    endif()
endif()
