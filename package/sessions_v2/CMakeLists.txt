foreach(required_target IN ITEMS
    event_port secrets account_sandbox model_protocol)
    if(NOT TARGET "${required_target}")
        message(FATAL_ERROR
            "sessions_v2 requires ${required_target}; configure from the root CMakeLists.txt")
    endif()
endforeach()

add_library(sessions_v2
    src/context/checked_add.cpp
    src/context/fixed_context_estimate.cpp
    src/context/exact_context_usage.cpp
    src/context/model_history_fingerprint.cpp
    src/context/should_compact.cpp
    src/context/should_compact.h
    src/context/load_result_text.cpp
    src/context/tool_result_projection.h
    src/context/tool_result_projection.cpp
    src/model_text/model_text.cpp
    src/model_text/contains_image.cpp
    src/model_text/contains_image.h
    src/request/request.public.cpp
    # Session admission/start/retry and provider Request share their real turn
    # lifecycle owner; do not compile competing Public implementation units.
    include/session_request.contract.h
    include/turn_result.contract.h
    src/request/request.compaction.support_public.cpp
    src/request/request.compaction.support_public.h
    src/request/turn.cpp
    src/request/turn.h
    src/request/wire_request.cpp
    src/request/wire_request.h
    src/request/emit_request_payload.cpp
    src/request/emit_request_payload.h
    src/error/error.shared_leaf.h
    src/session/request.cpp
    src/session/request.h
    src/session/session_state.cpp
    src/session/session_state.h
    src/session/session_state.public.cpp
    src/session/register_session.public.cpp
    src/session/new_loop_id.cpp
    src/session/cancel_session.public.cpp
    src/session/pause_session.public.cpp
    src/session/finalize_cancelled_tool_results.public.cpp
    src/session/close_session.public.cpp
    src/session/runtime_requirements.cpp
    src/session/runtime_requirements.h
    src/session/session_internal.h
    src/session/session_internal.cpp
    src/session/request_status.public.cpp
    src/session/wait_request.public.cpp
    src/session/approve_tool.public.cpp
    src/session/approve_tool.execute.support_public.cpp
    src/session/external_tool_result.public.cpp
    src/session/complete_request.public.cpp
    src/session/enqueue_user_message.public.cpp
    src/session/streaming_turn.cpp
    src/session/streaming_turn.h
    src/tool/process_request.cpp
    src/tool/wide.shared_leaf.cpp
    src/tool/computer_resident.cpp
    src/tool/unrestricted_runtime.cpp
    src/tool/terminal/process.cpp
    src/tool/terminal/unsandboxed_request.cpp
    src/tool/terminal/reply_frames.cpp
    src/tool/terminal/registry.public.cpp
    src/tool/terminal/registry.cpp
    src/tool/terminal/terminal_id.cpp
    src/tool/terminal/terminal_id.h
    src/tool/terminal/result_text.cpp
    src/tool/terminal/scan_command_logs.cpp
    src/tool/terminal/broker.cpp
    src/tool/tool_call.public.cpp
    src/tool/remote_tool_executor.public.cpp
    src/tool/remote_tool_executor.cpp
    src/tool/tool_call.cpp
    src/tool/tool_call.publish.support_public.cpp
    src/tool/tool_call.publish.support_public.h
    src/tool/execute_batch.cpp
    src/tool/execute_extensions.shared_leaf.cpp
    src/tool/execute_extensions.shared_leaf.h
    src/tool/tool_invoke.cpp
    src/tool/tool_call.h
    src/tool/tool_groups.cpp
    src/tool/mcp_catalog.cpp
    src/tool/mcp_exchange.cpp
    src/session/approve_tool.mcp.support_public.cpp
    src/tool/tool_groups.h
    src/tool/tool_worker.public.cpp
    src/tool/tool_worker.cpp
    src/tool/tool_worker.packet.cpp
    src/tool/tool_worker.packet.h
    src/tool/packet_identity.shared_leaf.cpp
    src/tool/packet_identity.shared_leaf.h
    src/tool/tool_worker.h
    src/util/build_transcript.cpp
    src/util/build_transcript.h
    src/util/append_messages.cpp
    src/util/reset_current_messages.cpp
    src/util/append_tool_call.cpp
    src/util/append_tool_result.cpp
    src/util/native_response_replay.cpp
    src/util/build_protocol_request.cpp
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
    PUBLIC nlohmann_json::nlohmann_json event_port account_sandbox secrets message_hub::message_hub
    PRIVATE model_protocol tomlplusplus::tomlplusplus terminal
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
target_link_libraries(session_runtime_v2 PRIVATE sessions_v2 message_hub::message_hub)
add_dependencies(session_runtime_v2 tool_runtime account_sandbox_native_terminal_deploy)
# The runtimev2.toml selects homegrowth_harness.exe; this standalone target
# is retained only for compatibility/tests and follows the root Debug/ rule.

# Unlike session_runtime_v2, terminal_runtime_v2 owns its ConPTY workers across
# Session close AND Host disconnect. Never attach its lifetime to a Session.
add_executable(terminal_runtime_v2
    executable/terminal_runtime/main.cpp
    executable/terminal_runtime/live_stream.cpp
    executable/terminal_runtime/delta_forwarder.cpp)
target_include_directories(terminal_runtime_v2 PRIVATE src)
target_link_libraries(terminal_runtime_v2 PRIVATE sessions_v2 message_hub::message_hub terminal)
add_dependencies(terminal_runtime_v2 account_sandbox_native_terminal_deploy)
add_dependencies(session_runtime_v2 terminal_runtime_v2)

add_executable(session_tool_executor_v2
    executable/tool_executor/main.public.cpp
    src/tool/native_tool_executor.public.cpp
    src/tool/native_tool_executor.cpp)
target_include_directories(session_tool_executor_v2 PRIVATE src)
target_link_libraries(session_tool_executor_v2 PRIVATE sessions_v2)
if(WIN32)
    target_compile_definitions(session_tool_executor_v2 PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
endif()
add_dependencies(session_tool_executor_v2 tool_runtime account_sandbox_native_terminal_deploy)

option(SESSIONS_V2_BUILD_TESTS "Build Session V2 owner tests" OFF)
if(SESSIONS_V2_BUILD_TESTS)
    add_executable(sessions_v2_loop_gateway_probe tests/loop_gateway_probe.cpp)
    target_include_directories(sessions_v2_loop_gateway_probe PRIVATE src)
    target_link_libraries(sessions_v2_loop_gateway_probe PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_loop_gateway_probe PRIVATE
        HH_LOOP_TEST_ROOT="${CMAKE_SOURCE_DIR}")
    add_test(NAME sessions_v2_loop_gateway
        COMMAND "${HH_NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/tests/run_loop_gateway_test.mjs"
            "$<TARGET_FILE:sessions_v2_loop_gateway_probe>")
    set_tests_properties(sessions_v2_loop_gateway PROPERTIES TIMEOUT 60
        WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" LABELS "native;session;gateway")
    add_executable(sessions_v2_request_payload_test
        tests/request_payload_test.cpp src/request/emit_request_payload.cpp)
    target_include_directories(sessions_v2_request_payload_test PRIVATE src include)
    target_link_libraries(sessions_v2_request_payload_test PRIVATE
        nlohmann_json::nlohmann_json)
    target_include_directories(sessions_v2_request_payload_test PRIVATE
        "${CMAKE_SOURCE_DIR}/lib/event_port/include"
        "${CMAKE_SOURCE_DIR}/lib/secrets/include"
        "${CMAKE_SOURCE_DIR}/lib/account_sandbox/include"
        "${CMAKE_SOURCE_DIR}/lib/terminal/include")
    add_test(NAME sessions_v2_request_payload COMMAND sessions_v2_request_payload_test)
    add_executable(sessions_v2_model_text_test tests/model_text_test.cpp)
    target_include_directories(sessions_v2_model_text_test PRIVATE src)
    target_link_libraries(sessions_v2_model_text_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_model_text_test PRIVATE
        HH_TOOL_RESULT_RULES="${CMAKE_SOURCE_DIR}/configs/tool_results.json")
    add_test(NAME sessions_v2_model_text COMMAND sessions_v2_model_text_test)
    add_executable(sessions_v2_parallel_batch_test tests/parallel_batch_session_test.cpp)
    target_include_directories(sessions_v2_parallel_batch_test PRIVATE src)
    target_link_libraries(sessions_v2_parallel_batch_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_parallel_batch_test PRIVATE
        HH_NATIVE_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml")
    add_test(NAME sessions_v2_parallel_batch COMMAND sessions_v2_parallel_batch_test)
    add_executable(sessions_v2_execute_batch_session_test tests/execute_batch_session_test.cpp)
    target_include_directories(sessions_v2_execute_batch_session_test PRIVATE src)
    target_link_libraries(sessions_v2_execute_batch_session_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_execute_batch_session_test PRIVATE
        HH_NATIVE_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml"
        HH_BOOTSTRAP_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_definitions.json"
        HH_STANDARD_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/standard.json"
        HH_TOOL_RESULT_RULES="${CMAKE_SOURCE_DIR}/configs/tool_results.json")
    add_test(NAME sessions_v2_execute_batch_session COMMAND sessions_v2_execute_batch_session_test)
    set_tests_properties(sessions_v2_execute_batch_session PROPERTIES TIMEOUT 70 LABELS "native;session;batch")
    add_executable(sessions_v2_conversation_remote_session_test tests/conversation_remote_session_test.cpp)
    target_include_directories(sessions_v2_conversation_remote_session_test PRIVATE src)
    target_link_libraries(sessions_v2_conversation_remote_session_test PRIVATE sessions_v2 model_protocol message_hub::message_hub)
    target_compile_definitions(sessions_v2_conversation_remote_session_test PRIVATE
        HH_NATIVE_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml"
        HH_BOOTSTRAP_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_definitions.json"
        HH_STANDARD_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/standard.json"
        HH_EXTENSION_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/extension.json"
        HH_TOOL_RESULT_RULES="${CMAKE_SOURCE_DIR}/configs/tool_results.json")
    add_test(NAME sessions_v2_conversation_remote_session COMMAND sessions_v2_conversation_remote_session_test)
    set_tests_properties(sessions_v2_conversation_remote_session PROPERTIES TIMEOUT 30 LABELS "native;session;conversation")
    # Workspace tool-executor composition is now tested by the Rust Workspace
    # owner (workspace-backend/tests/native_session_tool_executor.rs and
    # native_chat_endpoint.rs); this native-only build no longer loads TS Chat.
    add_executable(sessions_v2_request_pause_test tests/request_pause_test.cpp)
    target_include_directories(sessions_v2_request_pause_test PRIVATE src)
    target_link_libraries(sessions_v2_request_pause_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_request_pause_test PRIVATE
        HH_TOOL_RULES_DIR="${CMAKE_SOURCE_DIR}/lib/model_protocol/src/tools_use")
    add_test(NAME sessions_v2_request_pause COMMAND sessions_v2_request_pause_test)
    set_tests_properties(sessions_v2_request_pause PROPERTIES TIMEOUT 20)

    add_executable(sessions_v2_user_intervention_test
        tests/user_intervention_test.cpp executable/runtime/command.cpp)
    target_include_directories(sessions_v2_user_intervention_test PRIVATE src executable/runtime)
    target_link_libraries(sessions_v2_user_intervention_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_user_intervention_test PRIVATE
        HH_NATIVE_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml")
    add_test(NAME sessions_v2_user_intervention
        COMMAND "$<TARGET_FILE:sessions_v2_user_intervention_test>")
    set_tests_properties(sessions_v2_user_intervention PROPERTIES
        WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 30 LABELS "native;session;intervention")
    add_executable(sessions_v2_retry_request_test tests/retry_request_test.cpp)
    target_include_directories(sessions_v2_retry_request_test PRIVATE src)
    target_link_libraries(sessions_v2_retry_request_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_retry_request_test PRIVATE
        HH_NATIVE_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml")
    add_test(NAME sessions_v2_retry_request COMMAND sessions_v2_retry_request_test)
    set_tests_properties(sessions_v2_retry_request PROPERTIES
        WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 30 LABELS "native;session;retry")
    enable_testing()
    add_executable(sessions_v2_unrestricted_worker_fixture tests/unrestricted_worker_fixture.cpp)
    target_link_libraries(sessions_v2_unrestricted_worker_fixture PRIVATE nlohmann_json::nlohmann_json Advapi32)
    add_executable(sessions_v2_unrestricted_tool_test tests/unrestricted_tool_test.cpp)
    target_include_directories(sessions_v2_unrestricted_tool_test PRIVATE src)
    target_link_libraries(sessions_v2_unrestricted_tool_test PRIVATE sessions_v2)
    target_compile_definitions(sessions_v2_unrestricted_tool_test PRIVATE
        HH_UNRESTRICTED_FIXTURE="$<TARGET_FILE:sessions_v2_unrestricted_worker_fixture>")
    add_dependencies(sessions_v2_unrestricted_tool_test sessions_v2_unrestricted_worker_fixture)
    add_test(NAME sessions_v2_unrestricted_tool COMMAND "$<TARGET_FILE:sessions_v2_unrestricted_tool_test>")
    set_tests_properties(sessions_v2_unrestricted_tool PROPERTIES TIMEOUT 25 LABELS "native;computer_use;unrestricted")
    add_executable(sessions_v2_mcp_session_test tests/mcp_session_test.cpp)
    target_include_directories(sessions_v2_mcp_session_test PRIVATE src)
    target_link_libraries(sessions_v2_mcp_session_test PRIVATE sessions_v2 model_protocol message_hub::message_hub)
    target_compile_definitions(sessions_v2_mcp_session_test PRIVATE
        HH_BOOTSTRAP_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_definitions.json"
        HH_TOOL_RESULT_RULES="${CMAKE_SOURCE_DIR}/configs/tool_results.json"
        HH_NATIVE_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml")
    add_test(NAME sessions_v2_mcp_session COMMAND sessions_v2_mcp_session_test)
    set_tests_properties(sessions_v2_mcp_session PROPERTIES TIMEOUT 30 LABELS "native;mcp")
    add_executable(sessions_v2_tool_groups_test tests/tool_groups_test.cpp)
    target_include_directories(sessions_v2_tool_groups_test PRIVATE src)
    target_link_libraries(sessions_v2_tool_groups_test PRIVATE sessions_v2)
    target_compile_definitions(sessions_v2_tool_groups_test PRIVATE
        HH_BOOTSTRAP_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_definitions.json"
        HH_STANDARD_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/standard.json"
        HH_COMPUTER_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/computer_use.json"
        HH_EXTENSION_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/extension.json")
    add_test(NAME sessions_v2_tool_groups COMMAND sessions_v2_tool_groups_test)
    add_executable(sessions_v2_load_result_text_test tests/load_result_text_test.cpp)
    target_include_directories(sessions_v2_load_result_text_test PRIVATE src)
    target_link_libraries(sessions_v2_load_result_text_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_load_result_text_test PRIVATE
        HH_TOOL_RESULT_RULES="${CMAKE_SOURCE_DIR}/configs/tool_results.json")
    add_test(NAME sessions_v2_load_result_text COMMAND sessions_v2_load_result_text_test)
    add_executable(sessions_v2_tool_invoke_test tests/tool_invoke_test.cpp)
    target_include_directories(sessions_v2_tool_invoke_test PRIVATE src)
    target_link_libraries(sessions_v2_tool_invoke_test PRIVATE sessions_v2)
    target_compile_definitions(sessions_v2_tool_invoke_test PRIVATE
        HH_BOOTSTRAP_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_definitions.json"
        HH_STANDARD_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/standard.json"
        HH_COMPUTER_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/computer_use.json"
        HH_EXTENSION_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/extension.json")
    add_test(NAME sessions_v2_tool_invoke COMMAND sessions_v2_tool_invoke_test)
    add_executable(sessions_v2_tool_group_session_test tests/tool_group_session_test.cpp)
    target_include_directories(sessions_v2_tool_group_session_test PRIVATE src)
    target_link_libraries(sessions_v2_tool_group_session_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_tool_group_session_test PRIVATE
        HH_BOOTSTRAP_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_definitions.json"
        HH_COMPUTER_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/computer_use.json"
        HH_STANDARD_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/standard.json"
        HH_EXTENSION_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/extension.json"
        HH_NATIVE_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml")
    add_test(NAME sessions_v2_tool_group_session COMMAND sessions_v2_tool_group_session_test)
    add_executable(sessions_v2_tool_pairing_compaction_test tests/tool_pairing_compaction_test.cpp)
    target_include_directories(sessions_v2_tool_pairing_compaction_test PRIVATE src)
    target_link_libraries(sessions_v2_tool_pairing_compaction_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_tool_pairing_compaction_test PRIVATE
        HH_BOOTSTRAP_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_definitions.json"
        HH_STANDARD_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/standard.json"
        HH_COMPUTER_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/computer_use.json"
        HH_NATIVE_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml")
    add_test(NAME sessions_v2_tool_pairing_compaction
        COMMAND sessions_v2_tool_pairing_compaction_test)
    add_executable(sessions_v2_extension_external_result_test
        tests/extension_external_result_test.cpp
        executable/runtime/command.cpp)
    target_include_directories(sessions_v2_extension_external_result_test PRIVATE
        src executable/runtime)
    target_link_libraries(sessions_v2_extension_external_result_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_extension_external_result_test PRIVATE
        HH_BOOTSTRAP_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_definitions.json"
        HH_EXTENSION_TOOL_SCHEMA="${CMAKE_SOURCE_DIR}/package/tools/src/tool_groups/extension.json"
        HH_TOOL_RESULT_RULES="${CMAKE_SOURCE_DIR}/configs/tool_results.json"
        HH_NATIVE_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml")
    add_test(NAME sessions_v2_extension_external_result
        COMMAND sessions_v2_extension_external_result_test)
    add_executable(sessions_v2_tool_history_preflight_test tests/tool_history_preflight_test.cpp)
    target_include_directories(sessions_v2_tool_history_preflight_test PRIVATE src)
    target_link_libraries(sessions_v2_tool_history_preflight_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_tool_history_preflight_test PRIVATE
        HH_TOOL_RULES_DIR="${CMAKE_SOURCE_DIR}/lib/model_protocol/src/tools_use")
    add_test(NAME sessions_v2_tool_history_preflight
        COMMAND sessions_v2_tool_history_preflight_test)
    add_test(NAME sessions_v2_refactored_leaf_boundaries
        COMMAND ${CMAKE_COMMAND} -P
            ${CMAKE_CURRENT_SOURCE_DIR}/tests/refactored_leaf_boundaries.cmake)
    foreach(name IN ITEMS tool_stream_parser tool_snapshot_parser turn_snapshot tool_result_projection history_assembly runtime_requirements tool_worker session_timeout terminal)
        add_executable(sessions_v2_${name}_test tests/${name}_test.cpp)
        target_include_directories(sessions_v2_${name}_test PRIVATE src)
        target_link_libraries(sessions_v2_${name}_test PRIVATE sessions_v2 model_protocol)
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
    add_executable(sessions_v2_cancel_missing_result_test tests/cancel_missing_result_test.cpp)
    target_include_directories(sessions_v2_cancel_missing_result_test PRIVATE src)
    target_link_libraries(sessions_v2_cancel_missing_result_test PRIVATE sessions_v2 model_protocol)
    target_compile_definitions(sessions_v2_cancel_missing_result_test PRIVATE
        HH_TOOL_RULES_DIR="${CMAKE_SOURCE_DIR}/lib/model_protocol/src/tools_use"
        HH_TOOL_RESULT_RULES="${CMAKE_SOURCE_DIR}/configs/tool_results.json")
    add_test(NAME sessions_v2_cancel_missing_result COMMAND sessions_v2_cancel_missing_result_test)
    add_executable(sessions_v2_cancel_session_integration_test
        tests/cancel_session_integration_test.cpp)
    target_include_directories(sessions_v2_cancel_session_integration_test PRIVATE src)
    target_link_libraries(sessions_v2_cancel_session_integration_test PRIVATE sessions_v2)
    target_compile_definitions(sessions_v2_cancel_session_integration_test PRIVATE
        HH_NATIVE_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml")
    add_test(NAME sessions_v2_cancel_session_integration
        COMMAND sessions_v2_cancel_session_integration_test)
    set_tests_properties(sessions_v2_cancel_session_integration PROPERTIES TIMEOUT 20)
endif()

if(SESSIONS_V2_BUILD_TESTS)
    add_executable(sessions_v2_terminal_reply_frames_test tests/terminal_reply_frames_test.cpp)
    target_include_directories(sessions_v2_terminal_reply_frames_test PRIVATE src)
    target_link_libraries(sessions_v2_terminal_reply_frames_test PRIVATE sessions_v2 message_hub::message_hub nlohmann_json::nlohmann_json)
    add_test(NAME sessions_v2_terminal_reply_frames COMMAND "$<TARGET_FILE:sessions_v2_terminal_reply_frames_test>")
    set_tests_properties(sessions_v2_terminal_reply_frames PROPERTIES TIMEOUT 75 LABELS "native;terminal;message_hub")

    add_executable(sessions_v2_terminal_text_filter_test tests/terminal_text_filter_test.cpp)
    target_include_directories(sessions_v2_terminal_text_filter_test PRIVATE src)
    target_link_libraries(sessions_v2_terminal_text_filter_test PRIVATE sessions_v2)
    add_test(NAME sessions_v2_terminal_text_filter
        COMMAND "$<TARGET_FILE:sessions_v2_terminal_text_filter_test>")

    add_executable(sessions_v2_terminal_batch_integration
        tests/terminal_batch_integration.cpp)
    add_executable(sessions_v2_terminal_unsandboxed_test
        tests/terminal_unsandboxed_test.cpp executable/runtime/command.cpp)
    target_include_directories(sessions_v2_terminal_unsandboxed_test PRIVATE src executable/runtime)
    target_link_libraries(sessions_v2_terminal_unsandboxed_test PRIVATE sessions_v2 account_sandbox)
    target_compile_definitions(sessions_v2_terminal_unsandboxed_test PRIVATE
        HH_UNSANDBOXED_TERMINAL_LAUNCHER="$<TARGET_FILE:account_sandbox_native_terminal_launcher>")
    add_dependencies(sessions_v2_terminal_unsandboxed_test account_sandbox_native_terminal_launcher)
    add_test(NAME sessions_v2_terminal_unsandboxed
        COMMAND "$<TARGET_FILE:sessions_v2_terminal_unsandboxed_test>")
    set_tests_properties(sessions_v2_terminal_unsandboxed PROPERTIES
        TIMEOUT 40 LABELS "native;terminal;unsandboxed;permission")
    target_include_directories(sessions_v2_terminal_batch_integration PRIVATE src)
    target_link_libraries(sessions_v2_terminal_batch_integration PRIVATE sessions_v2 terminal)
    target_compile_definitions(sessions_v2_terminal_batch_integration PRIVATE
        HH_BATCH_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml"
        HH_BATCH_LAUNCHER_EXE="$<TARGET_FILE:account_sandbox_native_terminal_launcher>")
    add_dependencies(sessions_v2_terminal_batch_integration account_sandbox_native_terminal_launcher)
    add_test(NAME sessions_v2_terminal_batch
        COMMAND "$<TARGET_FILE:sessions_v2_terminal_batch_integration>")
    set_tests_properties(sessions_v2_terminal_batch PROPERTIES
        WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 30 LABELS "native;psec;terminal;batch")

    # Production terminal ownership: every command gets a distinct terminalId
    # with its own native PSEC worker, log, completion, manager state and stdin.
    add_executable(sessions_v2_terminal_one_per_command_integration
        tests/terminal_one_per_command_integration.cpp)
    target_include_directories(sessions_v2_terminal_one_per_command_integration PRIVATE src)
    target_link_libraries(sessions_v2_terminal_one_per_command_integration PRIVATE sessions_v2 terminal)
    target_compile_definitions(sessions_v2_terminal_one_per_command_integration PRIVATE
        HH_BATCH_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml"
        HH_BATCH_LAUNCHER_EXE="$<TARGET_FILE:account_sandbox_native_terminal_launcher>")
    add_dependencies(sessions_v2_terminal_one_per_command_integration account_sandbox_native_terminal_launcher)
    add_test(NAME sessions_v2_terminal_one_per_command
        COMMAND "$<TARGET_FILE:sessions_v2_terminal_one_per_command_integration>")
    set_tests_properties(sessions_v2_terminal_one_per_command PROPERTIES
        WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 30 LABELS "native;psec;terminal;identity")

    add_executable(sessions_v2_terminal_finish_early_integration
        tests/terminal_finish_early_integration.cpp)
    target_include_directories(sessions_v2_terminal_finish_early_integration PRIVATE src)
    target_link_libraries(sessions_v2_terminal_finish_early_integration PRIVATE sessions_v2 terminal)
    target_compile_definitions(sessions_v2_terminal_finish_early_integration PRIVATE
        HH_EARLY_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml"
        HH_EARLY_LAUNCHER_EXE="$<TARGET_FILE:account_sandbox_native_terminal_launcher>")
    add_dependencies(sessions_v2_terminal_finish_early_integration account_sandbox_native_terminal_launcher)
    add_test(NAME sessions_v2_terminal_finish_early
        COMMAND "$<TARGET_FILE:sessions_v2_terminal_finish_early_integration>")
    set_tests_properties(sessions_v2_terminal_finish_early PROPERTIES
        WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 45 LABELS "native;psec;terminal;early_finish")

    add_executable(sessions_v2_terminal_kill_status_integration
        tests/terminal_kill_status_integration.cpp)
    target_include_directories(sessions_v2_terminal_kill_status_integration PRIVATE src)
    target_link_libraries(sessions_v2_terminal_kill_status_integration PRIVATE sessions_v2 terminal)
    target_compile_definitions(sessions_v2_terminal_kill_status_integration PRIVATE
        HH_KILL_RUNTIME_CONFIG="${CMAKE_SOURCE_DIR}/configs/runtimev2.toml"
        HH_KILL_LAUNCHER_EXE="$<TARGET_FILE:account_sandbox_native_terminal_launcher>")
    add_dependencies(sessions_v2_terminal_kill_status_integration account_sandbox_native_terminal_launcher)
    add_test(NAME sessions_v2_terminal_kill_status
        COMMAND "$<TARGET_FILE:sessions_v2_terminal_kill_status_integration>")
    set_tests_properties(sessions_v2_terminal_kill_status PROPERTIES
        WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 45 LABELS "native;psec;terminal")

    add_executable(sessions_v2_terminal_stream_buffer_integration
        tests/terminal_stream_buffer_integration.cpp
        executable/terminal_runtime/live_stream.cpp)
    target_link_libraries(sessions_v2_terminal_stream_buffer_integration PRIVATE
        message_hub::message_hub nlohmann_json::nlohmann_json)
    add_test(NAME sessions_v2_terminal_stream_buffer
        COMMAND "$<TARGET_FILE:sessions_v2_terminal_stream_buffer_integration>")
    set_tests_properties(sessions_v2_terminal_stream_buffer PROPERTIES
        TIMEOUT 20 LABELS "native;terminal;message_hub")

    add_executable(sessions_v2_terminal_delta_backpressure_integration
        tests/terminal_delta_backpressure_integration.cpp
        executable/terminal_runtime/delta_forwarder.cpp)
    target_link_libraries(sessions_v2_terminal_delta_backpressure_integration PRIVATE
        sessions_v2 message_hub::message_hub)
    add_test(NAME sessions_v2_terminal_delta_backpressure
        COMMAND "$<TARGET_FILE:sessions_v2_terminal_delta_backpressure_integration>")
    set_tests_properties(sessions_v2_terminal_delta_backpressure PROPERTIES
        TIMEOUT 45 LABELS "native;terminal;message_hub;backpressure")

    # The retired native_integration.cpp fixture exercised the removed direct
    # NativeToolExecutor and in-Session grant API. Keep it out of CMake instead
    # of compiling an invalid security owner. Its live replacement is
    # the Rust Workspace physical tool-executor and endpoint tests, with
    # sessions_v2_terminal_unsandboxed checking native grant-opcode rejection.
endif()

if(SESSIONS_V2_BUILD_TESTS)
    add_executable(sessions_v2_command_runtime_probe tests/command_runtime_probe.cpp)
    target_include_directories(sessions_v2_command_runtime_probe PRIVATE src)
    target_link_libraries(sessions_v2_command_runtime_probe PRIVATE sessions_v2)

    add_executable(sessions_v2_terminal_resident_probe tests/terminal_resident_probe.cpp)
    target_include_directories(sessions_v2_terminal_resident_probe PRIVATE src)
    target_link_libraries(sessions_v2_terminal_resident_probe PRIVATE sessions_v2 message_hub::message_hub terminal)
    add_dependencies(sessions_v2_terminal_resident_probe terminal_runtime_v2)
    add_executable(sessions_v2_terminal_owner_probe tests/terminal_owner_probe.cpp)
    target_include_directories(sessions_v2_terminal_owner_probe PRIVATE src)
    target_compile_features(sessions_v2_terminal_owner_probe PRIVATE cxx_std_20)
    target_compile_definitions(sessions_v2_terminal_owner_probe PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
    target_link_libraries(sessions_v2_terminal_owner_probe PRIVATE message_hub::message_hub nlohmann_json::nlohmann_json Bcrypt)
    add_dependencies(sessions_v2_terminal_owner_probe terminal_runtime_v2)
    find_package(Python3 COMPONENTS Interpreter QUIET)
    if(Python3_Interpreter_FOUND)
        add_test(NAME sessions_v2_terminal_owner_lifetime
            COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/tests/terminal_owner_lifetime_test.py"
                "$<TARGET_FILE:sessions_v2_terminal_owner_probe>"
                "$<TARGET_FILE:terminal_runtime_v2>"
                "${CMAKE_SOURCE_DIR}/configs/runtimev2.toml")
        set_tests_properties(sessions_v2_terminal_owner_lifetime PROPERTIES
            WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}" TIMEOUT 150 LABELS "native;psec;terminal;lifecycle")
        add_test(NAME sessions_v2_terminal_pipe_resident
            COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/tests/pipe_resident_test.py"
                "$<TARGET_FILE:sessions_v2_terminal_resident_probe>"
                "${CMAKE_SOURCE_DIR}/configs/runtimev2.toml"
                "$<TARGET_FILE:terminal_runtime_v2>"
                "$<TARGET_FILE:account_sandbox_native_terminal_launcher>")
        set_tests_properties(sessions_v2_terminal_pipe_resident PROPERTIES
            WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}"
            TIMEOUT 65 LABELS "native;psec;terminal;pipe;message_hub")
        add_test(NAME sessions_v2_terminal_write_grants
            COMMAND "${Python3_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/tests/terminal_write_grants_test.py"
                "$<TARGET_FILE:sessions_v2_terminal_resident_probe>"
                "${CMAKE_SOURCE_DIR}/configs/runtimev2.toml"
                "$<TARGET_FILE:terminal_runtime_v2>"
                "$<TARGET_FILE:account_sandbox_native_terminal_launcher>")
        set_tests_properties(sessions_v2_terminal_write_grants PROPERTIES
            WORKING_DIRECTORY "${CMAKE_SOURCE_DIR}"
            TIMEOUT 90 LABELS "native;psec;terminal;sandbox;grant")
    endif()
endif()
