# The dispatcher independently owns the native tool worker, Terminal/Computer
# residents, sandbox process policy, and MCP Hub client. Never link Session.
add_library(tool_dispatcher_native STATIC
    src/native/runtime_requirements.cpp
    src/native/tool/process_request.cpp
    src/native/tool/wide.shared_leaf.cpp
    src/native/tool/computer_resident.cpp
    src/native/tool/unrestricted_runtime.cpp
    src/native/tool/packet_identity.shared_leaf.cpp
    src/native/tool/tool_worker.cpp
    src/native/tool/tool_worker.public.cpp
    src/native/tool/tool_worker.packet.cpp
    src/native/tool/tool_call.cpp
    src/native/tool/tool_call.public.cpp
    src/native/tool/tool_call.publish.support_public.cpp
    src/native/tool/mcp_exchange.cpp
    src/native/tool/terminal/broker.cpp
    src/native/tool/terminal/process.cpp
    src/native/tool/terminal/reply_frames.cpp
    src/native/tool/terminal/registry.cpp
    src/native/tool/terminal/registry.public.cpp
    src/native/tool/terminal/terminal_id.cpp
    src/native/tool/terminal/result_text.cpp
    src/native/tool/terminal/scan_command_logs.cpp)
target_compile_features(tool_dispatcher_native PUBLIC cxx_std_20)
target_include_directories(tool_dispatcher_native PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/src" "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_compile_definitions(tool_dispatcher_native PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
target_link_libraries(tool_dispatcher_native
    PUBLIC nlohmann_json::nlohmann_json event_port account_sandbox
           message_hub::message_hub terminal::terminal secrets::secrets
    PRIVATE tomlplusplus::tomlplusplus Bcrypt)

add_executable(tool_dispatcher src/main.public.cpp)
target_link_libraries(tool_dispatcher PRIVATE
    tool_dispatcher_native)
target_compile_features(tool_dispatcher PRIVATE cxx_std_20)
target_compile_definitions(tool_dispatcher PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)

# Aggregate multicall entrypoint compiled from the exact same implementation.
add_library(homegrowth_tool_dispatcher_entry OBJECT src/main.public.cpp)
target_link_libraries(homegrowth_tool_dispatcher_entry PRIVATE
    tool_dispatcher_native)
target_compile_features(homegrowth_tool_dispatcher_entry PRIVATE cxx_std_20)
target_compile_definitions(homegrowth_tool_dispatcher_entry PRIVATE
    WIN32_LEAN_AND_MEAN NOMINMAX main=homegrowth_tool_dispatcher_entry)

# Terminal runtime owns PTYs independently of Session and Host disconnects;
# it shares the dispatcher's native terminal policy/registry, not Session code.
add_executable(terminal_runtime_v2
    executable/terminal_runtime/main.cpp
    executable/terminal_runtime/live_stream.cpp
    executable/terminal_runtime/delta_forwarder.cpp)
target_link_libraries(terminal_runtime_v2 PRIVATE
    tool_dispatcher_native message_hub::message_hub terminal)
add_dependencies(terminal_runtime_v2 account_sandbox_native_terminal_deploy)

if(HH_BUILD_TESTS)
    add_executable(tool_dispatcher_terminal_storage_test
        tests/terminal_log_storage_test.cpp)
    target_link_libraries(tool_dispatcher_terminal_storage_test PRIVATE tool_dispatcher_native)
    target_compile_features(tool_dispatcher_terminal_storage_test PRIVATE cxx_std_20)
    target_compile_definitions(tool_dispatcher_terminal_storage_test PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
    add_test(NAME tool_dispatcher_terminal_storage
        COMMAND "$<TARGET_FILE:tool_dispatcher_terminal_storage_test>")
    set_tests_properties(tool_dispatcher_terminal_storage PROPERTIES
        TIMEOUT 20 LABELS "native;tool_dispatcher;storage;security")
    find_package(Python3 COMPONENTS Interpreter QUIET)
    if(Python3_Interpreter_FOUND)
        add_test(NAME tool_dispatcher_jsonl
            COMMAND "${Python3_EXECUTABLE}"
                "${CMAKE_CURRENT_SOURCE_DIR}/tests/jsonl_protocol_test.py"
                "$<TARGET_FILE:tool_dispatcher>"
                "${CMAKE_SOURCE_DIR}"
                "${CMAKE_SOURCE_DIR}/configs/runtimev2.toml")
        set_tests_properties(tool_dispatcher_jsonl PROPERTIES
            TIMEOUT 20 LABELS "native;tool_dispatcher;protocol")
        add_test(NAME tool_dispatcher_native_read
            COMMAND "${Python3_EXECUTABLE}"
                "${CMAKE_CURRENT_SOURCE_DIR}/tests/native_worker_integration_test.py"
                "$<TARGET_FILE:tool_dispatcher>"
                "${CMAKE_SOURCE_DIR}"
                "${CMAKE_SOURCE_DIR}/configs/runtimev2.toml")
        set_tests_properties(tool_dispatcher_native_read PROPERTIES
            TIMEOUT 45 LABELS "native;tool_dispatcher;tool_worker;sandbox")
    endif()
endif()
