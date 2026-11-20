cmake_minimum_required(VERSION 3.20)

# This lib can build alone without modifying the currently active root CMake.
if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    project(homegrowh_message_hub LANGUAGES CXX)
    include(CTest)
    find_package(Threads REQUIRED)
endif()

add_library(message_hub STATIC
    include/message_hub/detail/frame_contract.h
    src/error.shared_leaf.cpp
    src/error.shared_leaf.h
    src/wire_frame.shared_leaf.cpp
    src/server.public.cpp
    src/server.connection.support_public.cpp
    src/server.delivery.support_public.cpp
    src/client.public.cpp
    src/client.reader.support_public.cpp
    src/client.command.support_public.cpp
    src/validate_address.cpp
    src/register_address.cpp
    src/enqueue_message.cpp
    src/take_message.cpp
    src/finish_send.cpp
    src/acknowledge.cpp
    src/expire_messages.cpp
    src/remove_addresses.cpp
)
if(WIN32)
    target_include_directories(message_hub PRIVATE src/windows)
    target_sources(message_hub PRIVATE
        src/windows/transport_handle.shared_leaf.h
        src/windows/transport_handle.shared_leaf.cpp
        src/windows/transport_listen.h
        src/windows/transport_listen.cpp
        src/windows/transport_accept.h
        src/windows/transport_accept.cpp
        src/windows/transport_connect.h
        src/windows/transport_connect.cpp
        src/windows/transport_read.h
        src/windows/transport_read.cpp
        src/windows/transport_write.h
        src/windows/transport_write.cpp
        src/windows/transport_interrupt.h
        src/windows/transport_interrupt.cpp)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_include_directories(message_hub PRIVATE src/linux)
    target_sources(message_hub PRIVATE
        src/linux/transport_listen.h
        src/linux/transport_listen.cpp
        src/linux/transport_accept.h
        src/linux/transport_accept.cpp
        src/linux/transport_connect.h
        src/linux/transport_connect.cpp
        src/linux/transport_read.h
        src/linux/transport_read.cpp
        src/linux/transport_write.h
        src/linux/transport_write.cpp
        src/linux/transport_interrupt.h
        src/linux/transport_interrupt.cpp)
else()
    message(FATAL_ERROR "message_hub requires Windows or Linux transport")
endif()
add_library(message_hub::message_hub ALIAS message_hub)
target_compile_features(message_hub PUBLIC cxx_std_20)
target_include_directories(message_hub PUBLIC include PRIVATE src)
target_link_libraries(message_hub PRIVATE Threads::Threads)
if(MSVC)
    target_compile_options(message_hub PRIVATE /utf-8)
endif()

add_executable(message_hub_server executable/main.cpp)
target_link_libraries(message_hub_server PRIVATE message_hub::message_hub)
target_include_directories(message_hub_server PRIVATE src)

add_executable(message_hub_client executable/client_cli.public.cpp)
target_link_libraries(message_hub_client PRIVATE message_hub::message_hub)
target_include_directories(message_hub_client PRIVATE src)

option(MESSAGE_HUB_BUILD_TESTS "Build message hub owner tests" ON)
if(MESSAGE_HUB_BUILD_TESTS)
    enable_testing()
    add_executable(message_hub_tests tests/message_hub_tests.cpp)
    target_link_libraries(message_hub_tests PRIVATE message_hub::message_hub)
    add_test(NAME message_hub_protocol COMMAND message_hub_tests)
    set_tests_properties(message_hub_protocol PROPERTIES TIMEOUT 8)
    add_executable(message_hub_binary_codec_tests tests/binary_codec_test.cpp)
    target_link_libraries(message_hub_binary_codec_tests PRIVATE message_hub::message_hub)
    add_test(NAME message_hub_binary_codec COMMAND message_hub_binary_codec_tests)
    add_executable(message_hub_large_packet_test tests/large_packet_test.cpp)
    target_link_libraries(message_hub_large_packet_test PRIVATE message_hub::message_hub)
    add_test(NAME message_hub_large_packet COMMAND message_hub_large_packet_test)
    set_tests_properties(message_hub_large_packet PROPERTIES TIMEOUT 35)
    find_package(Python3 COMPONENTS Interpreter QUIET)
    if(Python3_Interpreter_FOUND)
        add_test(NAME message_hub_architecture
            COMMAND ${Python3_EXECUTABLE} ${CMAKE_CURRENT_SOURCE_DIR}/tests/architecture_test.py)
        add_test(NAME message_hub_client_cli
            COMMAND ${Python3_EXECUTABLE}
                ${CMAKE_CURRENT_SOURCE_DIR}/tests/client_cli_test.py
                $<TARGET_FILE:message_hub_server>
                $<TARGET_FILE:message_hub_client> standalone)
        set_tests_properties(message_hub_client_cli PROPERTIES TIMEOUT 30)
    endif()
endif()
