if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    message(FATAL_ERROR "Configure from the repository root")
endif()

add_library(model_protocol
    src/context_usage/estimate.public.cpp
    src/context_usage/model_visible_context.cpp
    src/context_usage/model_visible_context.h
    src/context_usage/serialized_estimate.cpp
    src/context_usage/serialized_estimate.h
    src/context_usage/usage.public.cpp
    src/context_usage/usage_calculation.cpp
    src/context_usage/usage_calculation.h
    src/endpoint_client/endpoint_error.shared_leaf.cpp
    src/endpoint_client/endpoint_error.shared_leaf.h
    src/endpoint_client/request.public.cpp
    src/endpoint_client/sse.cpp
    src/endpoint_client/sse.h
    src/history/history.public.cpp
    src/history/history_rules.cpp
    src/history/history_rules.h
    src/output_images/output_images.public.cpp
    src/tool_results/tool_results.public.cpp
    src/tool_results/tool_rules.cpp
    src/tool_results/tool_rules.h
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
    add_executable(model_protocol_estimate_test tests/estimate_test.cpp)
    target_link_libraries(model_protocol_estimate_test PRIVATE model_protocol)
    add_test(NAME model_protocol_estimate COMMAND model_protocol_estimate_test)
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

    add_executable(model_protocol_tool_results_test tests/tool_results_test.cpp)
    target_link_libraries(model_protocol_tool_results_test PRIVATE model_protocol)
    add_test(NAME model_protocol_tool_results COMMAND model_protocol_tool_results_test)
    add_executable(model_protocol_output_images_test tests/output_images_test.cpp)
    target_link_libraries(model_protocol_output_images_test PRIVATE model_protocol)
    target_compile_definitions(model_protocol_output_images_test PRIVATE
        HH_IMAGE_RULES_PATH="${CMAKE_CURRENT_SOURCE_DIR}/src/output_images/rules.json")
    add_test(NAME model_protocol_output_images COMMAND model_protocol_output_images_test)
    set_tests_properties(model_protocol_tool_results PROPERTIES TIMEOUT 25)
endif()
