if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    message(FATAL_ERROR "Configure from the repository root")
endif()

# Pure Terminal capability: no Session, Host, tool_runtime or sandbox linkage.
add_library(terminal
    include/terminal
    src/terminal_identity.h
    src/terminal_identity.cpp
    src/output_buffer.shared_leaf.h
    src/output_buffer.shared_leaf.cpp
    src/client.public.cpp
    src/channel.public.cpp
    src/native_channel.h
    src/native_channel.cpp
    src/channel_frame.h
    src/channel_frame.cpp
    src/terminal_pty.h
    src/terminal_pty.cpp
    src/output_store.public.cpp
)
add_library(terminal::terminal ALIAS terminal)
target_compile_features(terminal PUBLIC cxx_std_20)
target_include_directories(terminal PUBLIC include PRIVATE src)
target_link_libraries(terminal PUBLIC nlohmann_json::nlohmann_json)

if(WIN32)
    target_sources(terminal PRIVATE
        src/windows/service.public.cpp
        src/windows/service_paths.cpp
        src/windows/service_process.cpp
        src/windows/service_ready.cpp
    )
    target_link_libraries(terminal PRIVATE Advapi32)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_link_libraries(terminal PRIVATE util)
else()
    message(FATAL_ERROR "Terminal supports Windows and Linux only")
endif()

# Standalone worker, parallel to lib/filesystems/executables/edit_file.cpp.
add_executable(terminal_session executables/terminal_session.public.cpp)
target_compile_features(terminal_session PRIVATE cxx_std_20)
target_include_directories(terminal_session PRIVATE src)
target_link_libraries(terminal_session PRIVATE terminal)
if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_link_options(terminal_session PRIVATE -static)
endif()

if(HH_BUILD_TESTS)
    add_test(NAME terminal_flat_leaf_includes
        COMMAND ${CMAKE_COMMAND} -P ${CMAKE_CURRENT_SOURCE_DIR}/tests/flat_leaf_includes.cmake)
    # A separate build of the worker lets integration tests exercise new PTY
    # code without replacing a long-lived worker whose image is still open.
    add_executable(terminal_session_probe executables/terminal_session.public.cpp)
    target_compile_features(terminal_session_probe PRIVATE cxx_std_20)
    target_include_directories(terminal_session_probe PRIVATE src)
    target_link_libraries(terminal_session_probe PRIVATE terminal)
    add_executable(terminal_pty_fixture tests/pty_fixture.cpp)
    target_compile_features(terminal_pty_fixture PRIVATE cxx_std_20)
    add_executable(terminal_pty_native_test tests/pty_native_test.cpp)
    target_include_directories(terminal_pty_native_test PRIVATE src)
    target_link_libraries(terminal_pty_native_test PRIVATE terminal)
    add_test(NAME terminal_pty_native
        COMMAND terminal_pty_native_test $<TARGET_FILE:terminal_pty_fixture>)
    set_tests_properties(terminal_pty_native PROPERTIES TIMEOUT 30)
    add_executable(terminal_api_test tests/terminal_api_test.cpp)
    target_link_libraries(terminal_api_test PRIVATE terminal)
    add_test(NAME terminal_api COMMAND terminal_api_test)
    add_executable(terminal_channel_frame_test tests/channel_frame_test.cpp)
    target_include_directories(terminal_channel_frame_test PRIVATE src)
    target_link_libraries(terminal_channel_frame_test PRIVATE terminal)
    add_test(NAME terminal_channel_frame COMMAND terminal_channel_frame_test)
    add_executable(terminal_channel_bridge_test tests/channel_bridge_test.cpp)
    target_include_directories(terminal_channel_bridge_test PRIVATE src)
    target_link_libraries(terminal_channel_bridge_test PRIVATE terminal)
    add_test(NAME terminal_channel_bridge COMMAND terminal_channel_bridge_test)
    set_tests_properties(terminal_channel_bridge PROPERTIES TIMEOUT 20)
    add_executable(terminal_output_test tests/output_test.cpp)
    target_include_directories(terminal_output_test PRIVATE src)
    target_link_libraries(terminal_output_test PRIVATE terminal)
    add_test(NAME terminal_output COMMAND terminal_output_test)
    if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
        add_executable(terminal_linux_interaction_test tests/linux_interaction_test.cpp)
        target_link_libraries(terminal_linux_interaction_test PRIVATE terminal)
        add_test(NAME terminal_linux_interaction
            COMMAND terminal_linux_interaction_test
                $<TARGET_FILE:terminal_session> $<TARGET_FILE:terminal_pty_fixture>)
        set_tests_properties(terminal_linux_interaction PROPERTIES TIMEOUT 20)
    endif()
endif()
