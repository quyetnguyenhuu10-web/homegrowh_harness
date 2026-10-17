if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    message(FATAL_ERROR "Configure from the repository root")
endif()

add_library(event_port
    src/event.public.cpp
    src/port.public.cpp
    src/port.public.h
    src/registration.public.cpp
    src/error/error.h
    src/error/schema.h
    src/filter/matches.cpp
    src/filter/matches.h
    src/mailbox/mailbox.cpp
    src/mailbox/mailbox.h
    src/metadata/clock.cpp
    src/metadata/clock.h
    src/metadata/sequence.cpp
    src/metadata/sequence.h
    src/registry/registry.cpp
    src/registry/registry.h
    src/validation/validate.cpp
    src/validation/validate.h
)

add_library(event_port::event_port ALIAS event_port)

target_compile_features(event_port PUBLIC cxx_std_20)

target_include_directories(event_port
    PUBLIC
        include
    PRIVATE
        src
)

target_link_libraries(event_port
    PUBLIC
        nlohmann_json::nlohmann_json
    PRIVATE
        Threads::Threads
)

option(EVENT_PORT_BUILD_TESTS "Build event_port tests" OFF)

if(EVENT_PORT_BUILD_TESTS)
    enable_testing()

    add_executable(event_port_test
        tests/event_port_test.cpp
    )
    target_link_libraries(event_port_test PRIVATE event_port::event_port)

    add_test(NAME event_port_test COMMAND event_port_test)

    add_executable(event_port_error_schema_test tests/error_schema_test.cpp)
    target_include_directories(event_port_error_schema_test PRIVATE src)
    target_link_libraries(event_port_error_schema_test PRIVATE event_port::event_port)
    add_test(NAME event_port_error_schema_test COMMAND event_port_error_schema_test)
    set_tests_properties(event_port_test event_port_error_schema_test PROPERTIES TIMEOUT 15)
endif()
