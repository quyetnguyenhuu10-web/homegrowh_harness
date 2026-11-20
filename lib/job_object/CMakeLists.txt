if(NOT WIN32)
    message(FATAL_ERROR "job_object supports Windows only")
endif()
add_library(job_object STATIC
    src/run.public.cpp
    src/windows/create_job.h src/windows/create_job.cpp
    src/windows/spawn.h src/windows/spawn.cpp)
add_library(job_object::job_object ALIAS job_object)
target_compile_features(job_object PUBLIC cxx_std_20)
target_include_directories(job_object PUBLIC include PRIVATE src)
target_link_libraries(job_object PUBLIC nlohmann_json::nlohmann_json)
target_compile_definitions(job_object PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
add_executable(job_owner executable/job_owner.cpp)
target_link_libraries(job_owner PRIVATE job_object::job_object)
target_compile_definitions(job_owner PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
if(HH_BUILD_TESTS)
    add_executable(job_object_child_fixture tests/child_fixture.cpp)
    target_compile_features(job_object_child_fixture PRIVATE cxx_std_20)
    find_package(Python3 COMPONENTS Interpreter REQUIRED)
    add_test(NAME job_object_lifecycle COMMAND "${Python3_EXECUTABLE}"
        "${CMAKE_CURRENT_SOURCE_DIR}/tests/job_owner_lifecycle.py"
        "$<TARGET_FILE:job_owner>" "$<TARGET_FILE:job_object_child_fixture>")
    set_tests_properties(job_object_lifecycle PROPERTIES TIMEOUT 35)
endif()
# Development builds must never overwrite a running production supervisor.
# Deploy this verified binary to the installed bin in a separate step.
set_target_properties(job_owner PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${HH_STANDALONE_DEBUG_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${HH_STANDALONE_DEBUG_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${HH_STANDALONE_DEBUG_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${HH_STANDALONE_DEBUG_DIR}"
    RUNTIME_OUTPUT_DIRECTORY_MINSIZEREL "${HH_STANDALONE_DEBUG_DIR}")
