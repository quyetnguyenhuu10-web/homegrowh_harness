add_library(mcp_runtime
    src/run.public.cpp
    src/run_state.shared_leaf.h
    src/run.rpc.support_public.cpp
    src/run.rpc.support_public.h
)
target_include_directories(mcp_runtime PUBLIC include)
target_compile_features(mcp_runtime PUBLIC cxx_std_20)
target_link_libraries(mcp_runtime PRIVATE mcp_client message_hub::message_hub)
add_executable(mcp_client_runtime main.cpp)
target_link_libraries(mcp_client_runtime PRIVATE mcp_runtime)

if(HH_BUILD_TESTS)
    add_executable(mcp_runtime_fixture tests/stdio_fixture.cpp)
    target_link_libraries(mcp_runtime_fixture PRIVATE nlohmann_json::nlohmann_json)
endif()
