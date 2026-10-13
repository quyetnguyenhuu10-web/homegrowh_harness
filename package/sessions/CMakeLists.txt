foreach(required_target IN ITEMS
    context_usage event_port secrets sandbox ipc model_protocol)
    if(NOT TARGET "${required_target}")
        message(FATAL_ERROR
            "sessions requires ${required_target}; configure from the root CMakeLists.txt")
    endif()
endforeach()

add_library(sessions
    src/context/context.cpp
    src/context/context.h
    src/context/tool_result_projection.cpp
    src/context/tool_result_projection.h
    src/loop/full_loop.cpp
    src/loop/loop.h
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
add_library(sessions::sessions ALIAS sessions)

target_compile_features(sessions PUBLIC cxx_std_20)
target_include_directories(sessions
    PUBLIC include
    PRIVATE src
)
target_compile_definitions(sessions PRIVATE
    HH_TOOL_RULES_DIR="${CMAKE_SOURCE_DIR}/lib/model_protocol/src/tools_use")
target_link_libraries(sessions
    PUBLIC nlohmann_json::nlohmann_json event_port sandbox secrets
    PRIVATE context_usage model_protocol tomlplusplus::tomlplusplus terminal
)
if(WIN32)
    target_link_libraries(sessions PRIVATE Bcrypt)
endif()

add_executable(sessions_loop
    excutable/loop/main.cpp
    excutable/loop/util/terminal_event_ui.cpp
    excutable/loop/util/terminal_event_ui.h
)
target_link_libraries(sessions_loop PRIVATE sessions)
target_include_directories(sessions_loop PRIVATE src)
add_dependencies(sessions_loop tool_runtime)

add_executable(session_runtime
    excutable/runtime/main.cpp
    excutable/runtime/command.cpp
    excutable/runtime/command.h
    excutable/runtime/config_parser.cpp
    excutable/runtime/config_parser.h
    excutable/runtime/event_forwarder.cpp
    excutable/runtime/event_forwarder.h
    excutable/runtime/ipc_failure.h
    excutable/runtime/runtime.cpp
    excutable/runtime/runtime_event.cpp
    excutable/runtime/runtime.h
    excutable/runtime/runtime_request.cpp
    excutable/runtime/runtime_session.cpp
    excutable/runtime/wire_json.cpp
    excutable/runtime/wire_json.h
)
target_link_libraries(session_runtime PRIVATE sessions ipc)
target_include_directories(session_runtime PRIVATE src)
add_dependencies(session_runtime tool_runtime)
add_dependencies(session_runtime terminal_session)

option(SESSIONS_BUILD_TESTS "Build sessions tests" OFF)
if(SESSIONS_BUILD_TESTS)
    enable_testing()
    add_executable(sessions_runtime_requirements_test tests/runtime_requirements_test.cpp)
    target_include_directories(sessions_runtime_requirements_test PRIVATE src)
    target_link_libraries(sessions_runtime_requirements_test PRIVATE sessions)
    add_test(NAME sessions_runtime_requirements COMMAND sessions_runtime_requirements_test)

    add_executable(sessions_error_boundary_test
        tests/error_boundary_test.cpp
        excutable/runtime/command.cpp
        excutable/runtime/config_parser.cpp
        excutable/runtime/runtime.cpp
        excutable/runtime/runtime_event.cpp
        excutable/runtime/runtime_request.cpp
        excutable/runtime/runtime_session.cpp
        excutable/runtime/wire_json.cpp)
    target_include_directories(sessions_error_boundary_test PRIVATE src excutable/runtime)
    target_compile_definitions(sessions_error_boundary_test PRIVATE
        HH_PROTOCOL_REGISTRY="${CMAKE_SOURCE_DIR}/configs/model_protocol.json")
    target_link_libraries(sessions_error_boundary_test PRIVATE sessions ipc)

    add_executable(sessions_turn_failure_test
        tests/turn_failure_test.cpp
        src/request/turn.cpp
        src/tool/tool_stream_parser.cpp
        src/tool/tool_stream_rule.cpp)
    target_include_directories(sessions_turn_failure_test PRIVATE include src)
    target_link_libraries(sessions_turn_failure_test PRIVATE model_protocol event_port sandbox secrets)
    target_compile_definitions(sessions_turn_failure_test PRIVATE
        HH_TOOL_RULES_DIR="${CMAKE_SOURCE_DIR}/lib/model_protocol/src/tools_use")

    add_executable(sessions_turn_snapshot_test
        tests/turn_snapshot_test.cpp
        src/request/turn.cpp
        src/tool/tool_stream_parser.cpp
        src/tool/tool_stream_rule.cpp)
    target_include_directories(sessions_turn_snapshot_test PRIVATE include src)
    target_link_libraries(sessions_turn_snapshot_test PRIVATE model_protocol event_port sandbox secrets)
    target_compile_definitions(sessions_turn_snapshot_test PRIVATE
        HH_TOOL_RULES_DIR="${CMAKE_SOURCE_DIR}/lib/model_protocol/src/tools_use")
    add_test(NAME sessions_turn_snapshot COMMAND sessions_turn_snapshot_test)

    add_executable(sessions_secret_error_test
        tests/secret_error_test.cpp
        excutable/runtime/wire_json.cpp)
    target_include_directories(sessions_secret_error_test PRIVATE src excutable/runtime)
    target_link_libraries(sessions_secret_error_test PRIVATE sessions ipc)

    add_executable(sessions_context_usage_test tests/context_usage_test.cpp)
    target_link_libraries(sessions_context_usage_test PRIVATE
        sessions context_usage)

    add_executable(sessions_tool_result_projection_test tests/tool_result_projection_test.cpp)
    target_include_directories(sessions_tool_result_projection_test PRIVATE src)
    target_link_libraries(sessions_tool_result_projection_test PRIVATE sessions context_usage model_protocol)
    target_compile_definitions(sessions_tool_result_projection_test PRIVATE
        HH_TOOL_RESULT_RULES="${CMAKE_SOURCE_DIR}/configs/tool_results.json")
    add_test(NAME sessions_tool_result_projection COMMAND sessions_tool_result_projection_test)

    add_executable(sessions_request_test tests/request_test.cpp)
    target_include_directories(sessions_request_test PRIVATE src)
    target_link_libraries(sessions_request_test PRIVATE
        sessions context_usage)

    add_executable(sessions_history_assembly_test tests/history_assembly_test.cpp)
    target_include_directories(sessions_history_assembly_test PRIVATE src)
    target_link_libraries(sessions_history_assembly_test PRIVATE sessions)
    add_test(NAME sessions_history_assembly COMMAND sessions_history_assembly_test)

    add_executable(sessions_config_v2_test
        tests/session_config_v2_test.cpp
        excutable/runtime/config_parser.cpp)
    target_include_directories(sessions_config_v2_test PRIVATE
        src excutable/runtime)
    target_compile_definitions(sessions_config_v2_test PRIVATE
        HH_PROTOCOL_REGISTRY="${CMAKE_SOURCE_DIR}/configs/model_protocol.json")
    target_link_libraries(sessions_config_v2_test PRIVATE sessions)
    add_test(NAME sessions_config_v2 COMMAND sessions_config_v2_test)

    find_package(Python3 REQUIRED COMPONENTS Interpreter)
    add_executable(sessions_request_protocol_v2_test
        tests/request_protocol_v2_test.cpp
        excutable/runtime/config_parser.cpp)
    target_include_directories(sessions_request_protocol_v2_test PRIVATE src excutable/runtime)
    target_link_libraries(sessions_request_protocol_v2_test PRIVATE sessions)
    target_compile_definitions(sessions_request_protocol_v2_test PRIVATE
        HH_PROTOCOL_REGISTRY="${CMAKE_SOURCE_DIR}/configs/model_protocol.json")
    add_test(NAME sessions_request_protocol_v2
        COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/tests/run_request_protocol_v2_tests.py"
            "$<TARGET_FILE:sessions_request_protocol_v2_test>")

    add_executable(sessions_compaction_request_test
        tests/compaction_request_test.cpp
        excutable/runtime/config_parser.cpp)
    target_include_directories(sessions_compaction_request_test PRIVATE src excutable/runtime)
    target_compile_definitions(sessions_compaction_request_test PRIVATE
        HH_PROTOCOL_REGISTRY="${CMAKE_SOURCE_DIR}/configs/model_protocol.json")
    target_link_libraries(sessions_compaction_request_test PRIVATE sessions)
    add_test(NAME sessions_compaction_request
        COMMAND "${Python3_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/run_compaction_tests.py"
            "$<TARGET_FILE:sessions_compaction_request_test>")

    add_executable(sessions_tool_stream_parser_test
        tests/tool_stream_parser_test.cpp)
    target_include_directories(sessions_tool_stream_parser_test PRIVATE src)
    target_link_libraries(sessions_tool_stream_parser_test PRIVATE sessions)
    add_test(NAME sessions_tool_stream_parser COMMAND sessions_tool_stream_parser_test)

    add_executable(sessions_tool_snapshot_parser_test
        tests/tool_snapshot_parser_test.cpp)
    target_include_directories(sessions_tool_snapshot_parser_test PRIVATE src)
    target_link_libraries(sessions_tool_snapshot_parser_test PRIVATE sessions)
    add_test(NAME sessions_tool_snapshot_parser COMMAND sessions_tool_snapshot_parser_test)

    add_executable(sessions_tool_call_test tests/tool_call_test.cpp)
    target_include_directories(sessions_tool_call_test PRIVATE src)
    target_link_libraries(sessions_tool_call_test PRIVATE sessions)
    target_compile_definitions(sessions_tool_call_test PRIVATE
        HH_TOOL_RESULT_RULES="${CMAKE_SOURCE_DIR}/configs/tool_results.json")
    add_test(NAME sessions_tool_call COMMAND sessions_tool_call_test)

    # Manual end-to-end probe: use registered workspace/runtime permissions,
    # exercise the actual persistent Session ToolWorker and its AppContainer.
    add_executable(sessions_native_shell_integration tests/native_shell_integration.cpp)
    target_include_directories(sessions_native_shell_integration PRIVATE src)
    target_link_libraries(sessions_native_shell_integration PRIVATE sessions)

    # Manual integration: verifies Terminal.run is finalized by Session and
    # its detached AppContainer process outlives the Session-owned worker.
    add_executable(sessions_terminal_integration tests/terminal_integration.cpp)
    target_include_directories(sessions_terminal_integration PRIVATE src)
    target_link_libraries(sessions_terminal_integration PRIVATE sessions terminal)

    # Isolate the two public native capabilities from the agent ToolWorker:
    # sandbox detached launch + terminal IPC and ConPTY, with no Session loop.
    add_executable(sessions_terminal_native_integration tests/terminal_native_integration.cpp)
    target_link_libraries(sessions_terminal_native_integration PRIVATE sandbox terminal)

    # Manual end-to-end mock provider probe, with real Session -> Terminal.
    add_executable(sessions_mock_gui tests/mock_gui_session.cpp)
    target_link_libraries(sessions_mock_gui PRIVATE sessions)


    add_executable(sessions_stage_api_test tests/stage_api_test.cpp)
    target_link_libraries(sessions_stage_api_test PRIVATE sessions)
    add_executable(sessions_cancel_test tests/cancel_test.cpp)
    target_include_directories(sessions_cancel_test PRIVATE src)
    target_link_libraries(sessions_cancel_test PRIVATE sessions)
    add_test(NAME sessions_cancel COMMAND sessions_cancel_test)
endif()
