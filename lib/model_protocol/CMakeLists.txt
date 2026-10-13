if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    message(FATAL_ERROR "Configure from the repository root")
endif()

add_library(model_protocol
    src/context_usage/formula.cpp
    src/context_usage/formula.h
    src/endpoint_client/error.cpp
    src/endpoint_client/error.h
    src/endpoint_client/requests.cpp
    src/endpoint_client/request_state.cpp
    src/endpoint_client/request_state.h
    src/endpoint_client/sse.cpp
    src/endpoint_client/sse.h
    src/history/convert.cpp
    src/tool_results/project.cpp
)
add_library(model_protocol::model_protocol ALIAS model_protocol)

target_compile_features(model_protocol PUBLIC cxx_std_20)
target_include_directories(model_protocol PUBLIC
    "${CMAKE_CURRENT_SOURCE_DIR}/include")
target_link_libraries(model_protocol PUBLIC
    cpr::cpr
    nlohmann_json::nlohmann_json)

option(MODEL_PROTOCOL_BUILD_TESTS "Build model protocol tests" ${HH_BUILD_TESTS})
if(MODEL_PROTOCOL_BUILD_TESTS)
    find_package(Python3 REQUIRED COMPONENTS Interpreter)
    add_executable(model_protocol_request_test tests/request_test.cpp)
    target_link_libraries(model_protocol_request_test PRIVATE model_protocol)
    add_test(NAME model_protocol_request
        COMMAND "${Python3_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/run_request_tests.py"
            "$<TARGET_FILE:model_protocol_request_test>")
    set_tests_properties(model_protocol_request PROPERTIES TIMEOUT 45)

    add_executable(model_protocol_usage_formula_test tests/context_usage_formula_test.cpp)
    target_link_libraries(model_protocol_usage_formula_test PRIVATE model_protocol)
    target_compile_definitions(model_protocol_usage_formula_test PRIVATE
        HH_USAGE_JSON_DIR="${CMAKE_CURRENT_SOURCE_DIR}/src/context_usage")
    add_test(NAME model_protocol_usage_formula COMMAND model_protocol_usage_formula_test)
    set_tests_properties(model_protocol_usage_formula PROPERTIES TIMEOUT 25)

    add_executable(model_protocol_history_test tests/history_conversion_test.cpp)
    target_link_libraries(model_protocol_history_test PRIVATE model_protocol)
    target_compile_definitions(model_protocol_history_test PRIVATE
        HH_HISTORY_JSON_DIR="${CMAKE_CURRENT_SOURCE_DIR}/src/history"
        HH_HISTORY_PROOF_JSON_DIR="${CMAKE_SOURCE_DIR}/formal_verification/rules/history")
    add_test(NAME model_protocol_history COMMAND model_protocol_history_test)
    set_tests_properties(model_protocol_history PROPERTIES TIMEOUT 25)
endif()
