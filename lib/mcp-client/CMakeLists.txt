if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    message(FATAL_ERROR "Configure from the repository root")
endif()

add_library(mcp_client
    src/connection.public.cpp
    src/load_server_configs.public.cpp
    src/read_toml.h
    src/read_toml.cpp
    src/server_config.public.cpp
    src/stdio_channel.h
    src/stdio_channel.cpp
    src/http_exchange.h
    src/http_exchange.cpp
)
add_library(mcp_client::mcp_client ALIAS mcp_client)
target_compile_features(mcp_client PUBLIC cxx_std_20)
target_include_directories(mcp_client PUBLIC "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(mcp_client PUBLIC
    nlohmann_json::nlohmann_json
    CURL::libcurl
)
target_link_libraries(mcp_client PRIVATE tomlplusplus::tomlplusplus)

if(HH_BUILD_TESTS)
    find_package(Python3 REQUIRED COMPONENTS Interpreter)
    add_executable(mcp_client_config_smoke tests/config_smoke.cpp)
    target_link_libraries(mcp_client_config_smoke PRIVATE mcp_client)
    # Explicit opt-in smoke test; no external server or executable is assumed
    # to be installed on CI machines.
    add_executable(mcp_client_live_smoke tests/live_server_smoke.cpp)
    target_link_libraries(mcp_client_live_smoke PRIVATE mcp_client)
    add_executable(mcp_client_fixture tests/stdio_fixture.cpp)
    target_link_libraries(mcp_client_fixture PRIVATE nlohmann_json::nlohmann_json)
    add_executable(mcp_client_test tests/client_test.cpp)
    target_link_libraries(mcp_client_test PRIVATE mcp_client)
    add_test(NAME mcp_client_integration
        COMMAND "${Python3_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/run_tests.py"
            "$<TARGET_FILE:mcp_client_test>" "$<TARGET_FILE:mcp_client_fixture>"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/stdio_fixture.cmd"
            "$<TARGET_FILE:mcp_client_config_smoke>")
    set_tests_properties(mcp_client_integration PROPERTIES TIMEOUT 40 LABELS "native;mcp")
endif()
