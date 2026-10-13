foreach(required_target IN ITEMS
    context_usage event_port secrets account_sandbox ipc model_protocol)
    if(NOT TARGET "${required_target}")
        message(FATAL_ERROR
            "sessions_v2 requires ${required_target}; configure from the root CMakeLists.txt")
    endif()
endforeach()

add_library(sessions_v2
    src/context/context.cpp
    src/context/context.h
    src/context/tool_result_projection.cpp
    src/context/tool_result_projection.h
    src/request/request.cpp
    src/request/request.h
    src/request/compaction.cpp
    src/request/compaction.h
    src/request/turn.cpp
    src/request/turn.h
    src/request/wire_request.cpp
    src/request/wire_request.h
    src/error/error.h
    src/error/event_port.h
    src/session/request.cpp
    src/session/request.h
    src/session/session_state.cpp
    src/session/session_state.h
    src/session/session_failure.h
    src/session/session_timeout.cpp
    src/session/session_timeout.h
    src/session/session.cpp
    src/session/runtime_requirements.cpp
    src/session/runtime_requirements.h
    src/session/session.h
    src/session/session_internal.h
    src/session/streaming.cpp
    src/session/streaming_turn.cpp
    src/session/streaming_turn.h
    src/tool/process_request.cpp
    src/tool/terminal/process.cpp
    src/tool/terminal/io.cpp
    src/tool/terminal/registry.cpp
    src/tool/terminal/broker.cpp
    src/tool/tool_call.cpp
    src/tool/tool_call.h
    src/tool/tool_worker.cpp
    src/tool/tool_worker.h
    src/tool/tool_stream_parser.cpp
    src/tool/tool_stream_parser.h
    src/tool/tool_stream_rule.cpp
    src/tool/tool_stream_rule.h
    src/tool/tool_snapshot_parser.cpp
    src/tool/tool_snapshot_parser.h
    src/util/build_transcript.cpp
    src/util/build_transcript.h
    src/util/history.cpp
    src/util/history.h
)
add_library(sessions_v2::sessions_v2 ALIAS sessions_v2)

target_compile_features(sessions_v2 PUBLIC cxx_std_20)
target_include_directories(sessions_v2
    PUBLIC include
    PRIVATE src
)
target_compile_definitions(sessions_v2 PRIVATE
    HH_TOOL_RULES_DIR="${CMAKE_SOURCE_DIR}/lib/model_protocol/src/tools_use")
target_link_libraries(sessions_v2
    PUBLIC nlohmann_json::nlohmann_json event_port account_sandbox secrets
    PRIVATE context_usage model_protocol tomlplusplus::tomlplusplus terminal ipc
)
if(WIN32)
    target_compile_definitions(sessions_v2 PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
    target_link_libraries(sessions_v2 PRIVATE Bcrypt)
endif()

add_executable(session_runtime_v2
    executable/runtime/main.cpp
    executable/runtime/command.cpp
    executable/runtime/config_parser.cpp
    executable/runtime/event_forwarder.cpp
    executable/runtime/runtime.cpp
    executable/runtime/runtime_event.cpp
    executable/runtime/runtime_request.cpp
    executable/runtime/runtime_session.cpp
    executable/runtime/wire_json.cpp)
target_include_directories(session_runtime_v2 PRIVATE src)
target_link_libraries(session_runtime_v2 PRIVATE sessions_v2 ipc)
add_dependencies(session_runtime_v2 tool_runtime account_sandbox_native_terminal_deploy)
# SESSION_V2_TERMINAL_NOTE(2026-10-12): The trusted plugin loads this exact
# artifact from runtimev2.toml; do not leave the executable only under build/.
if(DEFINED HH_EXECUTABLE_DIR)
    set_target_properties(session_runtime_v2 PROPERTIES
        RUNTIME_OUTPUT_DIRECTORY "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_RELEASE "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_DEBUG "${HH_EXECUTABLE_DIR}")
endif()

# Unlike session_runtime_v2, terminal_runtime_v2 owns its ConPTY workers across
# Session close AND Host disconnect. Never attach its lifetime to a Session.
add_executable(terminal_runtime_v2
    executable/terminal_runtime/main.cpp
    executable/terminal_runtime/live_stream.cpp)
target_include_directories(terminal_runtime_v2 PRIVATE src)
target_link_libraries(terminal_runtime_v2 PRIVATE sessions_v2 ipc terminal)
add_dependencies(terminal_runtime_v2 account_sandbox_native_terminal_deploy)
if(DEFINED HH_EXECUTABLE_DIR)
    set_target_properties(terminal_runtime_v2 PROPERTIES
        RUNTIME_OUTPUT_DIRECTORY "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_RELEASE "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_DEBUG "${HH_EXECUTABLE_DIR}")
endif()
add_dependencies(session_runtime_v2 terminal_runtime_v2)

option(SESSIONS_V2_BUILD_TESTS "Build Session V2 owner tests" OFF)
if(SESSIONS_V2_BUILD_TESTS)
    enable_testing()
    foreach(name IN ITEMS tool_stream_parser tool_snapshot_parser turn_snapshot tool_result_projection history_assembly runtime_requirements tool_worker session_timeout terminal)
        add_executable(sessions_v2_${name}_test tests/${name}_test.cpp)
        target_include_directories(sessions_v2_${name}_test PRIVATE src)
        target_link_libraries(sessions_v2_${name}_test PRIVATE sessions_v2 model_protocol context_usage)
        if(name STREQUAL "terminal")
            # SESSION_V2_TERMINAL_NOTE(2026-10-12): this owner test includes
            # private TerminalProcess headers, so it needs terminal's private
            # public include contract directly; production sessions_v2 keeps
            # terminal as a PRIVATE implementation dependency.
            target_link_libraries(sessions_v2_${name}_test PRIVATE terminal)
        endif()
        target_compile_definitions(sessions_v2_${name}_test PRIVATE
            HH_TOOL_RULES_DIR="${CMAKE_SOURCE_DIR}/lib/model_protocol/src/tools_use"
            HH_TOOL_RESULT_RULES="${CMAKE_SOURCE_DIR}/configs/tool_results.json")
        add_test(NAME sessions_v2_${name} COMMAND sessions_v2_${name}_test)
    endforeach()
endif()

if(SESSIONS_V2_BUILD_TESTS)
    # Native integration needs no Windows accounts, elevation or ACL setup.
    add_executable(sessions_v2_native_integration
        tests/native_integration.cpp
        executable/runtime/config_parser.cpp)
    target_include_directories(sessions_v2_native_integration PRIVATE src executable/runtime)
    target_compile_definitions(sessions_v2_native_integration PRIVATE
        NOMINMAX
        HH_TOOL_RUNTIME_FILE="$<TARGET_FILE:tool_runtime>"
        HH_SHELL_FILE="$<TARGET_FILE:shell_tool>"
        HH_EDIT_FILE="$<TARGET_FILE:edit_file>"
        HH_NODE_FILE="${CMAKE_SOURCE_DIR}/executable/node/node.exe"
        HH_TOOL_HOST="${CMAKE_SOURCE_DIR}/executable/tool_runtime_tools/src/_runtime/tool_host.js"
        HH_TOOL_DEFINITIONS="${CMAKE_SOURCE_DIR}/package/tools/src/tool_definitions.json"
        HH_PROTOCOL_REGISTRY="${CMAKE_SOURCE_DIR}/configs/model_protocol.json")
    target_link_libraries(sessions_v2_native_integration PRIVATE sessions_v2 terminal)
    add_dependencies(sessions_v2_native_integration tool_runtime_package shell_tool edit_file
        account_sandbox_native_terminal_launcher)
    # This standalone test executable runs from build/, whereas production
    # session_runtime_v2.exe runs beside the deployed trusted launcher.
    add_custom_command(TARGET sessions_v2_native_integration POST_BUILD
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different
            "$<TARGET_FILE:account_sandbox_native_terminal_launcher>"
            "$<TARGET_FILE_DIR:sessions_v2_native_integration>/hh_native_terminal_launcher_v1.exe")
endif()

if(SESSIONS_V2_BUILD_TESTS)
    add_executable(sessions_v2_command_runtime_probe tests/command_runtime_probe.cpp)
    target_include_directories(sessions_v2_command_runtime_probe PRIVATE src)
    target_link_libraries(sessions_v2_command_runtime_probe PRIVATE sessions_v2)

    add_executable(sessions_v2_terminal_resident_probe tests/terminal_resident_probe.cpp)
    target_include_directories(sessions_v2_terminal_resident_probe PRIVATE src)
    target_link_libraries(sessions_v2_terminal_resident_probe PRIVATE sessions_v2 ipc terminal)
    add_dependencies(sessions_v2_terminal_resident_probe terminal_runtime_v2)
    if(DEFINED HH_EXECUTABLE_DIR)
        set_target_properties(sessions_v2_terminal_resident_probe PROPERTIES
            RUNTIME_OUTPUT_DIRECTORY "${HH_EXECUTABLE_DIR}"
            RUNTIME_OUTPUT_DIRECTORY_RELEASE "${HH_EXECUTABLE_DIR}"
            RUNTIME_OUTPUT_DIRECTORY_DEBUG "${HH_EXECUTABLE_DIR}")
    endif()
endif()
