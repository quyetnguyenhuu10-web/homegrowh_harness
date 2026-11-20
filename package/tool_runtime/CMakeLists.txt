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
    src/tool_runtime/error/error.shared_leaf.cpp
    src/tool_runtime/error/error.shared_leaf.h
    src/tool_runtime/platform/current_workspace.cpp
    src/tool_runtime/platform/current_workspace.h
    src/tool_runtime/platform/path_text.shared_leaf.cpp
    src/tool_runtime/platform/path_text.shared_leaf.h
    src/tool_runtime/platform/read_json_file.cpp
    src/tool_runtime/platform/read_json_file.h
    src/tool_runtime/tool_runtime.execution_process.support_public.h
    src/tool_runtime/tool_runtime.execution_process.support_public.cpp
    src/tool_runtime/process/process_types.shared_leaf.h
    src/tool_runtime/process/validate_process.cpp
    src/tool_runtime/process/validate_process.h
    src/tool_runtime/runtime/dispatch_native.cpp
    src/tool_runtime/runtime/dispatch_native.h
    src/tool_runtime/tool_runtime.execution_dispatch.support_public.cpp
    src/tool_runtime/tool_runtime.execution_dispatch.support_public.h
    src/tool_runtime/runtime/dispatch_typescript.cpp
    src/tool_runtime/runtime/dispatch_typescript.h
    src/tool_runtime/tool_runtime.public.cpp
    src/tool_runtime/tool_runtime.public.h
    src/tool_runtime/runtime/extract_tool_call.cpp
    src/tool_runtime/runtime/extract_tool_call.h
    src/tool_runtime/runtime/is_typescript_tool.cpp
    src/tool_runtime/runtime/is_typescript_tool.h
    src/tool_runtime/runtime/load_runtime_requirements.cpp
    src/tool_runtime/runtime/load_runtime_requirements.h
    src/tool_runtime/tool_runtime.load_rule.support_public.cpp
    src/tool_runtime/tool_runtime.load_rule.support_public.h
    src/tool_runtime/runtime/normalize_result.cpp
    src/tool_runtime/runtime/normalize_result.h
    src/tool_runtime/tool_runtime.execution_normalize.support_public.cpp
    src/tool_runtime/tool_runtime.execution_normalize.support_public.h
    src/tool_runtime/runtime/parse_tool_call.cpp
    src/tool_runtime/runtime/parse_tool_call.h
    src/tool_runtime/runtime/prepare_call.cpp
    src/tool_runtime/runtime/prepare_call.h
    src/tool_runtime/runtime/read_state.cpp
    src/tool_runtime/runtime/read_state.h

    src/tool_runtime/runtime/runtime_types.shared_leaf.h
    src/tool_runtime/runtime/terminal_arguments.cpp
    src/tool_runtime/runtime/terminal_arguments.h
    src/tool_runtime/runtime/terminal_open.cpp
    src/tool_runtime/runtime/terminal_open.h
    include/tool_runtime/tool_runtime.h
)
if(WIN32)
    target_sources(tool_runtime_core PRIVATE src/tool_runtime/process/windows/run_platform.h src/tool_runtime/process/windows/run_platform.cpp)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_sources(tool_runtime_core PRIVATE src/tool_runtime/process/linux/run_platform.h src/tool_runtime/process/linux/run_platform.cpp)
else()
    message(FATAL_ERROR "Unsupported operating system")
endif()
target_compile_features(tool_runtime_core PUBLIC cxx_std_20)
target_include_directories(tool_runtime_core PUBLIC include PRIVATE src)
target_link_libraries(tool_runtime_core PUBLIC nlohmann_json::nlohmann_json PRIVATE Threads::Threads tomlplusplus::tomlplusplus)
if(MSVC)
    target_compile_options(tool_runtime_core PRIVATE /utf-8)
endif()

add_executable(tool_runtime src/tool_runtime/main.cpp)
target_include_directories(tool_runtime PRIVATE src/tool_runtime)
target_link_libraries(tool_runtime PRIVATE tool_runtime_core)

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
    # The worker JavaScript is still consumed from the production artifact
    # directory; only standalone native .exe files move into root Debug/.
    if(DEFINED HH_EXECUTABLE_DIR)
        set(TOOL_RUNTIME_WORKER_PACKAGE_DIR "${HH_EXECUTABLE_DIR}/tool_runtime_tools")
    else()
        set(TOOL_RUNTIME_WORKER_PACKAGE_DIR "$<TARGET_FILE_DIR:tool_runtime>/tool_runtime_tools")
    endif()
    add_custom_target(tool_runtime_package
        DEPENDS tool_runtime tool_runtime_typescript_tools edit_file
        COMMAND "${CMAKE_COMMAND}" -E make_directory "${TOOL_RUNTIME_WORKER_PACKAGE_DIR}"
        COMMAND "${CMAKE_COMMAND}" -E copy_directory "${TOOLS_PACKAGE_DIR}/dist" "${TOOL_RUNTIME_WORKER_PACKAGE_DIR}"
        # JSON groups are the only authoring source of model-facing schemas.
        # Copy explicitly: TypeScript no longer imports the bootstrap JSON, so
        # an incremental copy_directory can otherwise leave stale definitions.
        COMMAND "${CMAKE_COMMAND}" -E make_directory "${TOOL_RUNTIME_WORKER_PACKAGE_DIR}/src/tool_groups"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different "${TOOLS_PACKAGE_DIR}/src/tool_definitions.json" "${TOOL_RUNTIME_WORKER_PACKAGE_DIR}/src/tool_definitions.json"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different "${TOOLS_PACKAGE_DIR}/src/tool_groups/standard.json" "${TOOL_RUNTIME_WORKER_PACKAGE_DIR}/src/tool_groups/standard.json"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different "${TOOLS_PACKAGE_DIR}/src/tool_groups/computer_use.json" "${TOOL_RUNTIME_WORKER_PACKAGE_DIR}/src/tool_groups/computer_use.json"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different "${TOOLS_PACKAGE_DIR}/src/tool_groups/extension.json" "${TOOL_RUNTIME_WORKER_PACKAGE_DIR}/src/tool_groups/extension.json"
        COMMAND "${CMAKE_COMMAND}" -E copy_directory "${TOOLS_PACKAGE_DIR}/node_modules" "${TOOL_RUNTIME_WORKER_PACKAGE_DIR}/node_modules"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different "${TOOLS_PACKAGE_DIR}/package.json" "${TOOL_RUNTIME_WORKER_PACKAGE_DIR}/package.json"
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
        add_test(NAME tool_runtime_leaf_architecture
            COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/tests/leaf_architecture_test.py")
        add_test(NAME tool_runtime_protocol
            COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/tests/protocol_tests.py"
                "$<TARGET_FILE:tool_runtime>" "$<TARGET_FILE:tool_runtime_process_fixture>")
        set_tests_properties(tool_runtime_protocol PROPERTIES TIMEOUT 60)
    endif()
endif()
