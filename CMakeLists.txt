cmake_minimum_required(VERSION 3.25)

project(homegrowh_harness LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

# One dependency file owns pinned third-party targets in this build tree.
include("${CMAKE_CURRENT_SOURCE_DIR}/cmake/dependencies.cmake")
hh_add_dependencies()
hh_require_all_dependencies()

include("${CMAKE_CURRENT_SOURCE_DIR}/cmake/setup_node.cmake")
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
    "${CMAKE_CURRENT_SOURCE_DIR}/configs/node-runtime.json")

option(HH_BUILD_TESTS "Build package tests" OFF)
option(HH_PACKAGE_RUNTIME_TOOLS "Build and package TypeScript runtime tools" ON)
if(HH_BUILD_TESTS)
    enable_testing()
    add_test(NAME setup_node
        COMMAND "${CMAKE_COMMAND}" -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/tests/setup_node_test.cmake")
    set_tests_properties(setup_node PROPERTIES TIMEOUT 120 RUN_SERIAL TRUE)
endif()
set(EVENT_PORT_BUILD_TESTS ${HH_BUILD_TESTS} CACHE BOOL "" FORCE)
set(SECRETS_BUILD_TESTS ${HH_BUILD_TESTS} CACHE BOOL "" FORCE)
set(SANDBOX_BUILD_TESTS ${HH_BUILD_TESTS} CACHE BOOL "" FORCE)
set(FILESYSTEMS_BUILD_TESTS ${HH_BUILD_TESTS} CACHE BOOL "" FORCE)
set(FILE_LOCK_BUILD_TESTS ${HH_BUILD_TESTS} CACHE BOOL "" FORCE)
set(SESSIONS_BUILD_TESTS ${HH_BUILD_TESTS} CACHE BOOL "" FORCE)
set(SESSIONS_V2_BUILD_TESTS ${HH_BUILD_TESTS} CACHE BOOL "" FORCE)
set(TOOL_RUNTIME_PACKAGE_WORKERS ${HH_PACKAGE_RUNTIME_TOOLS} CACHE BOOL "" FORCE)

# Each package declares its own target; all dependencies are shared here.
add_subdirectory(lib/event_port)
add_subdirectory(lib/ipc)
add_subdirectory(lib/model_protocol)
add_subdirectory(lib/secrets)
add_subdirectory(lib/filesystems)
add_subdirectory(lib/file_lock)
set(TOOL_RUNTIME_NODE_EXECUTABLE "${HH_NODE_EXECUTABLE}")
set(TOOL_RUNTIME_NPM_CLI "${HH_NPM_CLI}")
add_subdirectory(package/tool_runtime)
add_subdirectory(lib/shell)
add_subdirectory(lib/sandbox)
add_subdirectory(lib/terminal)
add_subdirectory(lib/context_usage)
add_subdirectory(package/sessions)
if(WIN32)
    add_subdirectory(lib/account_sandbox)
    add_subdirectory(package/sessions_v2)
endif()

add_library(homegrowh_harness INTERFACE)
add_library(homegrowh_harness::homegrowh_harness ALIAS homegrowh_harness)
target_compile_features(homegrowh_harness INTERFACE cxx_std_20)
target_include_directories(homegrowh_harness INTERFACE
    "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(homegrowh_harness INTERFACE
    context_usage event_port ipc secrets sandbox terminal
    filesystems file_lock sessions)

# A fresh checkout should not require a separate manual `npm ci` step.
set(HH_TOOLS_DIR "${CMAKE_CURRENT_SOURCE_DIR}/package/tools")
set(HH_TOOLS_NPM_STAMP "${HH_TOOLS_DIR}/node_modules/.hh-npm-ci.stamp")

function(hh_add_node_package TARGET_NAME PACKAGE_DIR)
    set(PACKAGE_STAMP "${PACKAGE_DIR}/node_modules/.hh-npm-ci.stamp")

    add_custom_command(
        OUTPUT "${PACKAGE_STAMP}"
        COMMAND "${CMAKE_COMMAND}"
            "-DHH_NODE_EXECUTABLE=${HH_NODE_EXECUTABLE}"
            "-DHH_NPM_CLI=${HH_NPM_CLI}"
            "-DHH_TOOLS_DIR=${PACKAGE_DIR}"
            -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/npm_ci.cmake"
        DEPENDS
            "${PACKAGE_DIR}/package.json"
            "${PACKAGE_DIR}/package-lock.json"
            "${CMAKE_CURRENT_SOURCE_DIR}/cmake/npm_ci.cmake"
            "${CMAKE_CURRENT_SOURCE_DIR}/cmake/run_npm.cmake"
            "${CMAKE_CURRENT_SOURCE_DIR}/configs/node-runtime.json"
        COMMENT "Installing ${TARGET_NAME} Node dependencies"
        VERBATIM
    )

    add_custom_target(${TARGET_NAME}_node_modules
        DEPENDS "${PACKAGE_STAMP}"
    )

    add_custom_target(${TARGET_NAME}
        COMMAND "${CMAKE_COMMAND}"
            "-DHH_NODE_EXECUTABLE=${HH_NODE_EXECUTABLE}"
            "-DHH_NPM_CLI=${HH_NPM_CLI}"
            "-DHH_TOOLS_DIR=${PACKAGE_DIR}"
            "-DHH_NPM_ARGS=run;build"
            -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/run_npm.cmake"
        COMMENT "Building ${TARGET_NAME}"
        VERBATIM
    )
    add_dependencies(${TARGET_NAME} ${TARGET_NAME}_node_modules)
endfunction()

hh_add_node_package(
    ipc_client_typescript
    "${CMAKE_CURRENT_SOURCE_DIR}/lib/ipc-client"
)
hh_add_node_package(
    plugin_loader_typescript
    "${CMAKE_CURRENT_SOURCE_DIR}/package/plugin_loader"
)
hh_add_node_package(
    session_api_typescript
    "${CMAKE_CURRENT_SOURCE_DIR}/plugins/session-api"
)

add_dependencies(session_api_typescript_node_modules
    ipc_client_typescript
    plugin_loader_typescript
)

add_custom_command(
    OUTPUT "${HH_TOOLS_NPM_STAMP}"
    COMMAND "${CMAKE_COMMAND}"
        "-DHH_NODE_EXECUTABLE=${HH_NODE_EXECUTABLE}"
        "-DHH_NPM_CLI=${HH_NPM_CLI}"
        "-DHH_TOOLS_DIR=${HH_TOOLS_DIR}"
        -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/npm_ci.cmake"
    DEPENDS
        "${HH_TOOLS_DIR}/package.json"
        "${HH_TOOLS_DIR}/package-lock.json"
        "${CMAKE_CURRENT_SOURCE_DIR}/cmake/npm_ci.cmake"
        "${CMAKE_CURRENT_SOURCE_DIR}/cmake/run_npm.cmake"
        "${CMAKE_CURRENT_SOURCE_DIR}/configs/node-runtime.json"
    COMMENT "Installing package/tools Node dependencies"
    VERBATIM
)

add_custom_target(tools_node_modules
    DEPENDS "${HH_TOOLS_NPM_STAMP}"
)

add_dependencies(tool_runtime_typescript_tools tools_node_modules)

# Stable runtime artifact surface. Build trees remain configuration-specific
# implementation details; consumers use only files copied into executable/.
add_custom_target(executable
    DEPENDS
        credential
        sessions_loop
        session_runtime
        terminal_session
        tool_runtime_package
        shell_tool
        edit_file
        file_lock_cli
    COMMAND "${CMAKE_COMMAND}" -E make_directory
        "${HH_EXECUTABLE_DIR}"
    COMMAND "${CMAKE_COMMAND}" -E copy_if_different
        "$<TARGET_FILE:sessions_loop>"
        "${HH_EXECUTABLE_DIR}/$<TARGET_FILE_NAME:sessions_loop>"
    COMMAND "${CMAKE_COMMAND}" -E copy_if_different
        "$<TARGET_FILE:session_runtime>"
        "${HH_EXECUTABLE_DIR}/$<TARGET_FILE_NAME:session_runtime>"
    COMMAND "${CMAKE_COMMAND}" -E copy_if_different
        "$<TARGET_FILE:edit_file>"
        "${HH_EXECUTABLE_DIR}/$<TARGET_FILE_NAME:edit_file>"
    USES_TERMINAL
)

add_custom_target(harness_all
    DEPENDS
        context_usage event_port ipc secrets sandbox
        filesystems file_lock terminal terminal_session
        tool_runtime shell_tool sessions tool_runtime_package executable
        session_api_typescript
)

if(WIN32)
    add_dependencies(executable session_runtime_v2 account_sandbox_runner)
    add_custom_command(TARGET executable POST_BUILD
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different
            "$<TARGET_FILE:session_runtime_v2>" "${HH_EXECUTABLE_DIR}/$<TARGET_FILE_NAME:session_runtime_v2>"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different
            "$<TARGET_FILE:account_sandbox_runner>" "${HH_EXECUTABLE_DIR}/$<TARGET_FILE_NAME:account_sandbox_runner>"
        VERBATIM)
    add_dependencies(harness_all sessions_v2)
endif()
