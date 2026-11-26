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

# Production binaries and their runtime configuration live together in the
# standard per-user application installation. The CMake build tree and test
# fixtures remain in the source checkout, never in the installed directory.
if(WIN32)
    get_filename_component(HH_INSTALL_ROOT "${HH_EXECUTABLE_DIR}" DIRECTORY)
    set(HH_PRODUCTION_CONFIG_DIR "${HH_INSTALL_ROOT}/configs")
    file(RELATIVE_PATH HH_INSTALLED_BIN_REL "${HH_PRODUCTION_CONFIG_DIR}" "${HH_EXECUTABLE_DIR}")
    file(TO_CMAKE_PATH "${HH_INSTALLED_BIN_REL}" HH_INSTALLED_BIN_REL)
    # A checkout-local build already uses source configs. Do not rewrite them
    # as if they were a per-user deployment (or copy COMPACTION into source).
    if(NOT HH_PRODUCTION_CONFIG_DIR STREQUAL "${CMAKE_CURRENT_SOURCE_DIR}/configs")
    file(READ "${CMAKE_CURRENT_SOURCE_DIR}/configs/runtimev2.toml" HH_INSTALLED_RUNTIME_CONFIG)
    string(REPLACE "../executable/" "${HH_INSTALLED_BIN_REL}/" HH_INSTALLED_RUNTIME_CONFIG
        "${HH_INSTALLED_RUNTIME_CONFIG}")
    string(REPLACE "../package/tools/src/" "${HH_INSTALLED_BIN_REL}/tool_runtime_tools/src/"
        HH_INSTALLED_RUNTIME_CONFIG "${HH_INSTALLED_RUNTIME_CONFIG}")
    file(MAKE_DIRECTORY "${HH_PRODUCTION_CONFIG_DIR}")
    file(WRITE "${HH_PRODUCTION_CONFIG_DIR}/runtimev2.toml" "${HH_INSTALLED_RUNTIME_CONFIG}")
    # The native Session model catalog loads settings.toml from the same
    # directory as runtimev2.toml. Seed it once so user model selections made
    # by the running app are not overwritten by subsequent native builds.
    if(NOT EXISTS "${HH_PRODUCTION_CONFIG_DIR}/settings.toml")
        file(READ "${CMAKE_CURRENT_SOURCE_DIR}/configs/settings.toml" HH_INSTALLED_MODEL_SETTINGS)
        string(REPLACE "${HH_REPOSITORY_ROOT}/COMPACTION.md"
            "${HH_PRODUCTION_CONFIG_DIR}/COMPACTION.md"
            HH_INSTALLED_MODEL_SETTINGS "${HH_INSTALLED_MODEL_SETTINGS}")
        string(REPLACE "${HH_REPOSITORY_ROOT}/package/tools/src/tool_groups/standard.json"
            "${HH_EXECUTABLE_DIR}/tool_runtime_tools/src/tool_groups/standard.json"
            HH_INSTALLED_MODEL_SETTINGS "${HH_INSTALLED_MODEL_SETTINGS}")
        file(WRITE "${HH_PRODUCTION_CONFIG_DIR}/settings.toml" "${HH_INSTALLED_MODEL_SETTINGS}")
    endif()
    if(NOT EXISTS "${HH_PRODUCTION_CONFIG_DIR}/providers.toml")
        configure_file("${CMAKE_CURRENT_SOURCE_DIR}/configs/providers.toml"
            "${HH_PRODUCTION_CONFIG_DIR}/providers.toml" COPYONLY)
    endif()
    configure_file("${CMAKE_CURRENT_SOURCE_DIR}/COMPACTION.md"
        "${HH_PRODUCTION_CONFIG_DIR}/COMPACTION.md" COPYONLY)
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS
        "${CMAKE_CURRENT_SOURCE_DIR}/configs/runtimev2.toml")
    endif()
    message(STATUS "Homegrowh production binaries: ${HH_EXECUTABLE_DIR}")
    message(STATUS "Homegrowh runtime config: ${HH_PRODUCTION_CONFIG_DIR}/runtimev2.toml")
endif()

# Bibata's GPL3 cursor theme is intentionally not tracked in Git. Fetch only
# the pinned official release's required assets before either executable's
# POST_BUILD stage tries to copy the directory into its runtime tree.
if(WIN32)
    find_program(HH_CURSOR_POWERSHELL NAMES powershell.exe pwsh.exe REQUIRED)
    add_custom_target(hh_cursor_theme_assets
        COMMAND "${HH_CURSOR_POWERSHELL}" -NoProfile -NonInteractive
            -ExecutionPolicy Bypass -File "${CMAKE_SOURCE_DIR}/scripts/ensure-cursor-assets.ps1"
        COMMENT "Prepare Bibata cursor assets for the native runtime"
        VERBATIM)
endif()

# Every standalone C++ executable (including test fixtures and builds of a
# single target) belongs in the repository build/Debug/ directory. Never let
# a legacy target overwrite or populate the installed production bin directory.
# Multi-config generators must not append Debug/Release to this directory.
if(NOT DEFINED HH_STANDALONE_DEBUG_DIR)
    set(HH_STANDALONE_DEBUG_DIR "${HH_REPOSITORY_ROOT}/build/Debug")
endif()
if(WIN32)
    set(CMAKE_RUNTIME_OUTPUT_DIRECTORY "${HH_STANDALONE_DEBUG_DIR}")
    foreach(HH_CONFIGURATION IN ITEMS DEBUG RELEASE RELWITHDEBINFO MINSIZEREL)
        set(CMAKE_RUNTIME_OUTPUT_DIRECTORY_${HH_CONFIGURATION} "${HH_STANDALONE_DEBUG_DIR}")
    endforeach()
endif()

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
set(MESSAGE_HUB_BUILD_TESTS ${HH_BUILD_TESTS} CACHE BOOL "" FORCE)
set(SESSIONS_V2_BUILD_TESTS ${HH_BUILD_TESTS} CACHE BOOL "" FORCE)
set(COMPUTER_USE_V2_BUILD_TESTS ${HH_BUILD_TESTS} CACHE BOOL "" FORCE)
set(TOOL_RUNTIME_PACKAGE_WORKERS ${HH_PACKAGE_RUNTIME_TOOLS} CACHE BOOL "" FORCE)

# Each package declares its own target; all dependencies are shared here.
add_subdirectory(lib/event_port)
add_subdirectory(lib/message_hub)
add_subdirectory(lib/model_protocol)
add_subdirectory(lib/mcp-client)
add_subdirectory(package/mcp_runtime)
add_subdirectory(lib/secrets)
add_subdirectory(lib/filesystems)
add_subdirectory(package/file_edit_cli)
add_subdirectory(lib/file_lock)
if(WIN32)
    add_subdirectory(lib/job_object)
endif()
set(TOOL_RUNTIME_NODE_EXECUTABLE "${HH_NODE_EXECUTABLE}")
set(TOOL_RUNTIME_NPM_CLI "${HH_NPM_CLI}")
add_subdirectory(package/tool_runtime)
add_subdirectory(lib/shell)
add_subdirectory(lib/sandbox)
add_subdirectory(lib/terminal)
if(WIN32)
    add_subdirectory(lib/account_sandbox)
    add_subdirectory(lib/computer_use_v2)
    add_subdirectory(package/sessions_v2)
    # Root composes Tool Runtime's PSEC regression with account_sandbox.
    # Neither package/tool_runtime nor image tooling depends on the sandbox.
    if(HH_BUILD_TESTS)
        add_executable(tool_runtime_view_image_psec package/tool_runtime/tests/view_image_psec_test.cpp)
        target_link_libraries(tool_runtime_view_image_psec PRIVATE account_sandbox nlohmann_json::nlohmann_json)
        target_compile_definitions(tool_runtime_view_image_psec PRIVATE
            HH_NODE_EXE="${CMAKE_SOURCE_DIR}/executable/node/node.exe"
            HH_TOOL_HOST_FILE="${CMAKE_SOURCE_DIR}/executable/tool_runtime_tools/src/_runtime/tool_host_operation.public.js")
        add_dependencies(tool_runtime_view_image_psec tool_runtime_package)
        add_test(NAME tool_runtime_view_image_psec COMMAND "$<TARGET_FILE:tool_runtime_view_image_psec>")
        set_tests_properties(tool_runtime_view_image_psec PROPERTIES
            WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 65 LABELS "native;psec;image")
    endif()
else()
    # Keep the previous non-Windows standalone layout unchanged until a
    # native multi-call dispatcher is supported on those platforms.
    foreach(HH_LEGACY_TARGET IN ITEMS credential tool_runtime shell_tool
            file_lock_cli terminal_session)
        set_target_properties(${HH_LEGACY_TARGET} PROPERTIES
            RUNTIME_OUTPUT_DIRECTORY "${HH_EXECUTABLE_DIR}"
            RUNTIME_OUTPUT_DIRECTORY_DEBUG "${HH_EXECUTABLE_DIR}"
            RUNTIME_OUTPUT_DIRECTORY_RELEASE "${HH_EXECUTABLE_DIR}"
            RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${HH_EXECUTABLE_DIR}"
            RUNTIME_OUTPUT_DIRECTORY_MINSIZEREL "${HH_EXECUTABLE_DIR}")
    endforeach()
endif()

add_library(homegrowh_harness INTERFACE)
add_library(homegrowh_harness::homegrowh_harness ALIAS homegrowh_harness)
target_compile_features(homegrowh_harness INTERFACE cxx_std_20)
target_include_directories(homegrowh_harness INTERFACE
    "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(homegrowh_harness INTERFACE
    model_protocol event_port secrets sandbox terminal
    filesystems file_lock)
if(WIN32)
    target_link_libraries(homegrowh_harness INTERFACE sessions_v2)
endif()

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

# On Windows, only the multi-call C++ image is deployed in the installed bin/.
# Preserve the old standalone packaging for other platforms, which do not yet
# implement the Windows-only homegrowth_harness_cli dispatcher.
if(WIN32)
    add_custom_target(executable)
else()
    add_custom_target(executable
        DEPENDS credential terminal_session
            tool_runtime_package shell_tool edit_file file_lock_cli
        COMMAND "${CMAKE_COMMAND}" -E make_directory "${HH_EXECUTABLE_DIR}"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different
            "$<TARGET_FILE:edit_file>"
            "${HH_EXECUTABLE_DIR}/$<TARGET_FILE_NAME:edit_file>"
        USES_TERMINAL)
endif()

add_custom_target(harness_all
    DEPENDS
        model_protocol event_port secrets sandbox
        filesystems file_lock terminal terminal_session
        tool_runtime shell_tool tool_runtime_package executable
)

if(WIN32)
    add_dependencies(harness_all sessions_v2 session_tool_executor_v2)
endif()

if(WIN32)
    add_subdirectory(package/computer_use_cli)
endif()

# Multi-call executable. All native runtime roles share one production image
# inside the installed bin/. Diagnostic standalone binaries stay in build/Debug/.
if(WIN32)
    # Compile each existing executable entrypoint a second time, renaming
    # only its main() symbol in this opt-in aggregate. This preserves the
    # legacy binary/protocol without touching Host, Session or the libraries.
    add_library(homegrowth_shell_tool_entry OBJECT lib/shell/executable/shell.cpp)
    target_link_libraries(homegrowth_shell_tool_entry PRIVATE shell::shell)
    target_compile_definitions(homegrowth_shell_tool_entry PRIVATE main=homegrowth_shell_tool_entry)
    if(MSVC)
        target_compile_options(homegrowth_shell_tool_entry PRIVATE /utf-8)
    endif()

    add_library(homegrowth_file_lock_entry OBJECT lib/file_lock/executable/file_lock.cpp)
    target_link_libraries(homegrowth_file_lock_entry PRIVATE file_lock::file_lock)
    target_compile_definitions(homegrowth_file_lock_entry PRIVATE main=homegrowth_file_lock_entry)

    add_library(homegrowth_credential_entry OBJECT lib/secrets/executable/credential.cpp)
    target_link_libraries(homegrowth_credential_entry PRIVATE secrets::secrets)
    target_compile_definitions(homegrowth_credential_entry PRIVATE main=homegrowth_credential_entry)

    add_library(homegrowth_terminal_session_entry OBJECT lib/terminal/executables/terminal_session.public.cpp)
    target_include_directories(homegrowth_terminal_session_entry PRIVATE lib/terminal/src)
    target_link_libraries(homegrowth_terminal_session_entry PRIVATE terminal::terminal)
    target_compile_definitions(homegrowth_terminal_session_entry PRIVATE main=homegrowth_terminal_session_entry)

    add_library(homegrowth_tool_runtime_entry OBJECT package/tool_runtime/src/tool_runtime/main.cpp)
    target_include_directories(homegrowth_tool_runtime_entry PRIVATE package/tool_runtime/src/tool_runtime)
    target_link_libraries(homegrowth_tool_runtime_entry PRIVATE tool_runtime_core)
    target_compile_definitions(homegrowth_tool_runtime_entry PRIVATE main=homegrowth_tool_runtime_entry)

    add_library(homegrowth_terminal_runtime_v2_entry OBJECT
        package/sessions_v2/executable/terminal_runtime/main.cpp
        package/sessions_v2/executable/terminal_runtime/live_stream.cpp
        package/sessions_v2/executable/terminal_runtime/delta_forwarder.cpp)
    target_include_directories(homegrowth_terminal_runtime_v2_entry PRIVATE package/sessions_v2/src)
    target_link_libraries(homegrowth_terminal_runtime_v2_entry PRIVATE sessions_v2 message_hub::message_hub terminal)
    target_compile_definitions(homegrowth_terminal_runtime_v2_entry PRIVATE main=homegrowth_terminal_runtime_v2_entry)

    add_library(homegrowth_session_tool_executor_v2_entry OBJECT
        package/sessions_v2/executable/tool_executor/main.public.cpp
        package/sessions_v2/src/tool/native_tool_executor.public.cpp
        package/sessions_v2/src/tool/native_tool_executor.cpp)
    target_include_directories(homegrowth_session_tool_executor_v2_entry PRIVATE package/sessions_v2/src)
    target_link_libraries(homegrowth_session_tool_executor_v2_entry PRIVATE sessions_v2)
    target_compile_definitions(homegrowth_session_tool_executor_v2_entry PRIVATE main=homegrowth_session_tool_executor_v2_entry)

    # Session V2 is the only Session runtime compiled into the aggregate.
    add_library(homegrowth_session_runtime_v2_entry OBJECT
        package/sessions_v2/executable/runtime/main.cpp
        package/sessions_v2/executable/runtime/command.cpp
        package/sessions_v2/executable/runtime/config_parser.cpp
        package/sessions_v2/executable/runtime/event_forwarder.cpp
        package/sessions_v2/executable/runtime/runtime.cpp
        package/sessions_v2/executable/runtime/runtime_event.cpp
        package/sessions_v2/executable/runtime/runtime_request.cpp
        package/sessions_v2/executable/runtime/runtime_session.cpp
        package/sessions_v2/executable/runtime/wire_json.cpp)
    target_include_directories(homegrowth_session_runtime_v2_entry PRIVATE package/sessions_v2/src)
    target_link_libraries(homegrowth_session_runtime_v2_entry PRIVATE sessions_v2 message_hub::message_hub)
    target_compile_definitions(homegrowth_session_runtime_v2_entry PRIVATE main=homegrowth_session_runtime_v2_entry)

    add_library(homegrowth_edit_file_entry OBJECT package/file_edit_cli/src/main.cpp)
    target_link_libraries(homegrowth_edit_file_entry PRIVATE filesystems CLI11::CLI11 nlohmann_json::nlohmann_json)
    target_compile_definitions(homegrowth_edit_file_entry PRIVATE
        main=homegrowth_edit_file_entry HOMEGROWTH_MULTICALL_ENTRY=1)

    add_library(homegrowth_message_hub_server_entry OBJECT lib/message_hub/executable/main.cpp)
    target_link_libraries(homegrowth_message_hub_server_entry PRIVATE message_hub::message_hub)
    target_include_directories(homegrowth_message_hub_server_entry PRIVATE lib/message_hub/src)
    target_compile_definitions(homegrowth_message_hub_server_entry PRIVATE
        main=homegrowth_message_hub_server_entry)

    add_library(homegrowth_message_hub_client_entry OBJECT lib/message_hub/executable/client_cli.public.cpp)
    target_link_libraries(homegrowth_message_hub_client_entry PRIVATE message_hub::message_hub)
    target_include_directories(homegrowth_message_hub_client_entry PRIVATE lib/message_hub/src)
    target_compile_definitions(homegrowth_message_hub_client_entry PRIVATE
        main=homegrowth_message_hub_client_entry)

    add_executable(homegrowth_harness_cli
        src/main.cpp
        src/app_dispatch.public.cpp
        src/stdin_dispatch.cpp
        src/runtime_argv.cpp
        $<TARGET_OBJECTS:homegrowth_shell_tool_entry>
        $<TARGET_OBJECTS:homegrowth_file_lock_entry>
        $<TARGET_OBJECTS:homegrowth_credential_entry>
        $<TARGET_OBJECTS:homegrowth_terminal_session_entry>
        $<TARGET_OBJECTS:homegrowth_tool_runtime_entry>
        $<TARGET_OBJECTS:homegrowth_terminal_runtime_v2_entry>
        $<TARGET_OBJECTS:homegrowth_session_runtime_v2_entry>
        $<TARGET_OBJECTS:homegrowth_edit_file_entry>
        $<TARGET_OBJECTS:homegrowth_session_tool_executor_v2_entry>
        $<TARGET_OBJECTS:homegrowth_message_hub_server_entry>
        $<TARGET_OBJECTS:homegrowth_message_hub_client_entry>)
    add_dependencies(homegrowth_harness_cli hh_cursor_theme_assets)
    target_include_directories(homegrowth_harness_cli PRIVATE
        src
        lib/account_sandbox/src)

    # Deploy the same WinForms border/pill/ripple renderer used by preview_60s.ps1.
    # UI startup is run-time; building/copying assets is a build-time concern.
    find_program(HH_DOTNET_EXECUTABLE dotnet REQUIRED)
    file(GLOB HH_COMPUTER_USE_OVERLAY_SOURCES CONFIGURE_DEPENDS
        "${CMAKE_SOURCE_DIR}/tests/cursor_preview_win/ripple_overlay/*.cs"
        "${CMAKE_SOURCE_DIR}/tests/cursor_preview_win/ripple_overlay/upstream_dsh/*.cs")
    set(HH_COMPUTER_USE_OVERLAY_STAMP "${CMAKE_CURRENT_BINARY_DIR}/computer_use_overlay.ready")
    set(HH_COMPUTER_USE_OVERLAY_BUILD "${CMAKE_CURRENT_BINARY_DIR}/computer_use_overlay_stage")
    add_custom_command(OUTPUT "${HH_COMPUTER_USE_OVERLAY_STAMP}"
        COMMAND "${HH_DOTNET_EXECUTABLE}" build
            "${CMAKE_SOURCE_DIR}/tests/cursor_preview_win/ripple_overlay/RippleOverlay.csproj"
            -c Release --nologo --verbosity quiet -o "${HH_COMPUTER_USE_OVERLAY_BUILD}"
        COMMAND "${CMAKE_COMMAND}" -E make_directory "${HH_EXECUTABLE_DIR}/computer_use_overlay"
        COMMAND "${CMAKE_COMMAND}" -E copy_directory
            "${HH_COMPUTER_USE_OVERLAY_BUILD}" "${HH_EXECUTABLE_DIR}/computer_use_overlay"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different
            "${CMAKE_SOURCE_DIR}/tests/cursor_preview_win/ripple_overlay/upstream_dsh/LICENSE"
            "${HH_EXECUTABLE_DIR}/computer_use_overlay/LICENSE-DshCu-MIT.txt"
        COMMAND "${CMAKE_COMMAND}" -E touch "${HH_COMPUTER_USE_OVERLAY_STAMP}"
        DEPENDS
            "${CMAKE_SOURCE_DIR}/tests/cursor_preview_win/ripple_overlay/RippleOverlay.csproj"
            "${CMAKE_SOURCE_DIR}/tests/cursor_preview_win/ripple_overlay/upstream_dsh/LICENSE"
            ${HH_COMPUTER_USE_OVERLAY_SOURCES}
        VERBATIM)
    add_custom_target(computer_use_overlay_ui DEPENDS "${HH_COMPUTER_USE_OVERLAY_STAMP}")
    add_dependencies(homegrowth_harness_cli computer_use_overlay_ui)
    if(HH_BUILD_TESTS)
        add_test(NAME computer_use_overlay_pill
            COMMAND "${HH_COMPUTER_USE_OVERLAY_BUILD}/RippleOverlay.exe" --self-test-panel)
        set_tests_properties(computer_use_overlay_pill PROPERTIES
            TIMEOUT 20 LABELS "native;computer_use_v2;overlay;drag")
    endif()
    target_link_libraries(homegrowth_harness_cli PRIVATE
        account_sandbox shell::shell file_lock::file_lock
        secrets::secrets terminal::terminal tool_runtime_core sessions_v2
        filesystems CLI11::CLI11 message_hub::message_hub mcp_runtime
        computer_use_v2::computer_use_v2 computer_use_cli)
    add_custom_command(TARGET homegrowth_harness_cli POST_BUILD
        COMMAND "${CMAKE_COMMAND}" -E make_directory
            "$<TARGET_FILE_DIR:homegrowth_harness_cli>/cursors"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different
            "${CMAKE_SOURCE_DIR}/lib/computer_use_v2/assets/Bibata-Modern-Ice-Pointer.cur"
            "$<TARGET_FILE_DIR:homegrowth_harness_cli>/cursors/Bibata-Modern-Ice-Pointer.cur"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different
            "${CMAKE_SOURCE_DIR}/lib/computer_use_v2/assets/BIBATA_LICENSE_GPL3.txt"
            "$<TARGET_FILE_DIR:homegrowth_harness_cli>/cursors/BIBATA_LICENSE_GPL3.txt"
        COMMAND "${CMAKE_COMMAND}" -E copy_directory
            "${CMAKE_SOURCE_DIR}/tests/cursor_preview_win/assets/Bibata-Modern-Ice-Extra-Large-Windows"
            "$<TARGET_FILE_DIR:homegrowth_harness_cli>/cursors/Bibata-Modern-Ice-Extra-Large-Windows")
    target_compile_definitions(homegrowth_harness_cli PRIVATE
        WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
    # Starting CLI V2 uses the Windows Job owner launcher.
    add_dependencies(homegrowth_harness_cli job_owner)
    set_target_properties(homegrowth_harness_cli PROPERTIES
        OUTPUT_NAME "homegrowth_harness"
        RUNTIME_OUTPUT_DIRECTORY "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_RELEASE "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_DEBUG "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_MINSIZEREL "${HH_EXECUTABLE_DIR}")
    # The normal Desktop native target must also refresh the deployed Node
    # worker; schemas are loaded from source but execution uses executable/.
    add_dependencies(homegrowth_harness_cli tool_runtime_package)
    add_dependencies(executable homegrowth_harness_cli)
    if(HH_BUILD_TESTS)
        find_package(Python3 COMPONENTS Interpreter QUIET)
        add_executable(homegrowth_runtime_argv_test
            src/tests/runtime_argv_test.cpp src/runtime_argv.cpp)
        target_include_directories(homegrowth_runtime_argv_test PRIVATE src)
        target_compile_features(homegrowth_runtime_argv_test PRIVATE cxx_std_20)
        target_compile_definitions(homegrowth_runtime_argv_test PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
        target_link_libraries(homegrowth_runtime_argv_test PRIVATE account_sandbox)
        add_test(NAME homegrowth_runtime_argv_contract COMMAND homegrowth_runtime_argv_test)
        add_executable(computer_use_v2_hub_fixture
            src/tests/computer_use_v2_hub_entry.cpp
            src/runtime_argv.cpp
           )
        target_include_directories(computer_use_v2_hub_fixture PRIVATE src lib/account_sandbox/src)
        target_compile_definitions(computer_use_v2_hub_fixture PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
        target_link_libraries(computer_use_v2_hub_fixture PRIVATE
            computer_use_cli account_sandbox)
        add_executable(computer_resident_hub_test
            package/sessions_v2/tests/computer_resident_hub_test.cpp)
        target_link_libraries(computer_resident_hub_test PRIVATE sessions_v2)
        add_dependencies(computer_resident_hub_test computer_use_v2_hub_fixture)
        add_test(NAME computer_resident_message_hub
            COMMAND "$<TARGET_FILE:computer_resident_hub_test>"
                "$<TARGET_FILE:computer_use_v2_hub_fixture>")
        set_tests_properties(computer_resident_message_hub PROPERTIES
            TIMEOUT 45 LABELS "native;computer_use_v2;message_hub")
        if(Python3_Interpreter_FOUND)
            add_test(NAME computer_use_hub_architecture
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/src/tests/computer_use_hub_architecture_test.py")
            add_test(NAME computer_use_cli_inactive_contract
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/package/computer_use_cli/tests/cli_contract_test.py"
                    "$<TARGET_FILE:homegrowth_harness_cli>")
            set_tests_properties(computer_use_cli_inactive_contract PROPERTIES
                TIMEOUT 35 LABELS "native;multicall;computer_use_v2")
            add_test(NAME homegrowth_harness_computer_use_v2_cli
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/src/tests/computer_use_v2_multicall_test.py"
                    "$<TARGET_FILE:homegrowth_harness_cli>")
            set_tests_properties(homegrowth_harness_computer_use_v2_cli PROPERTIES
                TIMEOUT 90 LABELS "native;multicall;computer_use_v2")
            add_test(NAME homegrowth_harness_computer_use_v2_visual_lifecycle
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/src/tests/computer_use_v2_overlay_lifecycle_test.py"
                    "$<TARGET_FILE:homegrowth_harness_cli>"
                    "$<TARGET_FILE:sessions_v2_unrestricted_tool_test>")
            set_tests_properties(homegrowth_harness_computer_use_v2_visual_lifecycle PROPERTIES
                TIMEOUT 35 LABELS "native;computer_use_v2;overlay;lifecycle")
        endif()
        add_test(NAME homegrowth_harness_terminal_kill
            COMMAND "$<TARGET_FILE:account_sandbox_terminal_kill_test>"
                "$<TARGET_FILE:homegrowth_harness_cli>")
        set_tests_properties(homegrowth_harness_terminal_kill PROPERTIES TIMEOUT 35)
        # The regression suite compares the multi-call Session/Edit File wire
        # with unchanged standalone binaries. Building only the aggregate
        # target must also produce these comparison fixtures.
        add_dependencies(homegrowth_harness_cli
            session_runtime_v2 edit_file)
        add_test(NAME homegrowth_harness_dispatch
            COMMAND "$<TARGET_FILE:homegrowth_harness_cli>" -- account_sandbox info)
        set_tests_properties(homegrowth_harness_dispatch PROPERTIES
            PASS_REGULAR_EXPRESSION "account_sandbox: pid=[0-9]+"
            TIMEOUT 5)
        find_package(Python3 COMPONENTS Interpreter QUIET)
        if(Python3_Interpreter_FOUND)
            add_test(NAME homegrowth_harness_message_hub
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/lib/message_hub/tests/client_cli_test.py"
                    "$<TARGET_FILE:homegrowth_harness_cli>"
                    "$<TARGET_FILE:homegrowth_harness_cli>"
                    multicall)
            set_tests_properties(homegrowth_harness_message_hub PROPERTIES TIMEOUT 30)
            add_test(NAME homegrowth_harness_build_output_layout
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/src/tests/build_output_layout_test.py"
                    "${CMAKE_CURRENT_SOURCE_DIR}"
                    "$<TARGET_FILE:homegrowth_harness_cli>"
                    "${HH_EXECUTABLE_DIR}"
                    "$<TARGET_FILE:session_runtime_v2>"
                    "$<TARGET_FILE:terminal_runtime_v2>"
                    "$<TARGET_FILE:terminal_session>"
                    "$<TARGET_FILE:tool_runtime>"
                    "$<TARGET_FILE:credential>"
                    "$<TARGET_FILE:shell_tool>"
                    "$<TARGET_FILE:edit_file>"
                    "$<TARGET_FILE:file_lock_cli>"
                    "$<TARGET_FILE:account_sandbox_runner>"
                    "$<TARGET_FILE:account_sandbox_native_terminal_launcher>"
                    "$<TARGET_FILE:sessions_v2_terminal_resident_probe>")
            set_tests_properties(homegrowth_harness_build_output_layout PROPERTIES TIMEOUT 10)
            add_test(NAME homegrowth_harness_multi_role
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/src/tests/multi_role_test.py"
                    "$<TARGET_FILE:homegrowth_harness_cli>")
            set_tests_properties(homegrowth_harness_multi_role PROPERTIES TIMEOUT 30)
        endif()
        add_executable(homegrowth_harness_error_schema_test
            src/tests/error_schema_test.cpp)
        target_include_directories(homegrowth_harness_error_schema_test PRIVATE src)
        target_link_libraries(homegrowth_harness_error_schema_test PRIVATE account_sandbox)
        add_test(NAME homegrowth_harness_error_schema
            COMMAND homegrowth_harness_error_schema_test)
        set_tests_properties(homegrowth_harness_error_schema PROPERTIES TIMEOUT 10)
        add_executable(homegrowth_harness_public_header_test src/tests/public_header_test.cpp)
        target_link_libraries(homegrowth_harness_public_header_test PRIVATE homegrowh_harness)
        add_test(NAME homegrowth_harness_public_header COMMAND homegrowth_harness_public_header_test)
        if(Python3_Interpreter_FOUND)
            add_test(NAME homegrowth_harness_extra_modules
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/src/tests/extra_modules_test.py"
                    "$<TARGET_FILE:homegrowth_harness_cli>")
            set_tests_properties(homegrowth_harness_extra_modules PROPERTIES TIMEOUT 15)
            add_test(NAME homegrowth_harness_runtime_modules
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/src/tests/runtime_modules_test.py"
                    "$<TARGET_FILE:homegrowth_harness_cli>")
            set_tests_properties(homegrowth_harness_runtime_modules PROPERTIES TIMEOUT 30)
            add_test(NAME homegrowth_harness_session_runtimes
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/src/tests/session_runtime_roles_test.py"
                    "$<TARGET_FILE:homegrowth_harness_cli>"
                    "$<TARGET_FILE:session_runtime_v2>")
            set_tests_properties(homegrowth_harness_session_runtimes PROPERTIES TIMEOUT 30)
            add_test(NAME homegrowth_harness_edit_file
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/src/tests/edit_loop_test.py"
                    "$<TARGET_FILE:homegrowth_harness_cli>"
                    "$<TARGET_FILE:edit_file>")
            set_tests_properties(homegrowth_harness_edit_file PROPERTIES TIMEOUT 30)
            add_test(NAME homegrowth_harness_stdin_dispatch
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/src/tests/stdin_dispatch_test.py"
                    "$<TARGET_FILE:homegrowth_harness_cli>")
            set_tests_properties(homegrowth_harness_stdin_dispatch PROPERTIES TIMEOUT 60)
            add_test(NAME homegrowth_harness_production_config
                COMMAND "${Python3_EXECUTABLE}"
                    "${CMAKE_CURRENT_SOURCE_DIR}/src/tests/production_config_test.py"
                    "${CMAKE_CURRENT_SOURCE_DIR}" "${HH_EXECUTABLE_DIR}/homegrowth_harness.exe")
            set_tests_properties(homegrowth_harness_production_config PROPERTIES TIMEOUT 30)
        endif()
    endif()
endif()
