if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    message(FATAL_ERROR "Configure from the repository root")
endif()

# Pure Terminal capability: no Session, Host, tool_runtime or sandbox linkage.
add_library(terminal
    include/terminal
    src/channel.h
    src/terminal_pty.h
    src/client.cpp
    src/pty.cpp
)
add_library(terminal::terminal ALIAS terminal)
target_compile_features(terminal PUBLIC cxx_std_20)
target_include_directories(terminal PUBLIC include PRIVATE src)
target_link_libraries(terminal PUBLIC nlohmann_json::nlohmann_json)

if(WIN32)
    target_sources(terminal PRIVATE
        src/windows/channel.cpp
        src/windows/service.cpp
        src/windows/pty.cpp
    )
    target_link_libraries(terminal PRIVATE Advapi32)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_sources(terminal PRIVATE
        src/linux/channel.cpp
        src/linux/pty.cpp
    )
    target_link_libraries(terminal PRIVATE util)
else()
    message(FATAL_ERROR "Terminal supports Windows and Linux only")
endif()

# Standalone worker, parallel to lib/filesystems/executables/edit_file.cpp.
add_executable(terminal_session executables/terminal_session.cpp)
target_compile_features(terminal_session PRIVATE cxx_std_20)
target_include_directories(terminal_session PRIVATE src)
target_link_libraries(terminal_session PRIVATE terminal)
if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_link_options(terminal_session PRIVATE -static)
endif()
if(DEFINED HH_EXECUTABLE_DIR)
    set_target_properties(terminal_session PROPERTIES
        RUNTIME_OUTPUT_DIRECTORY "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_DEBUG "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_RELEASE "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_MINSIZEREL "${HH_EXECUTABLE_DIR}"
    )
endif()

if(HH_BUILD_TESTS)
    # A separate build of the worker lets integration tests exercise new PTY
    # code without replacing a long-lived worker whose image is still open.
    add_executable(terminal_session_probe executables/terminal_session.cpp)
    target_compile_features(terminal_session_probe PRIVATE cxx_std_20)
    target_include_directories(terminal_session_probe PRIVATE src)
    target_link_libraries(terminal_session_probe PRIVATE terminal)
    add_executable(terminal_pty_fixture tests/pty_fixture.cpp)
    target_compile_features(terminal_pty_fixture PRIVATE cxx_std_20)
    add_executable(terminal_api_test tests/terminal_api_test.cpp)
    target_link_libraries(terminal_api_test PRIVATE terminal)
    add_test(NAME terminal_api COMMAND terminal_api_test)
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
