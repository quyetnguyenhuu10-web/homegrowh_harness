if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    message(FATAL_ERROR "Configure from the repository root")
endif()

add_library(shell STATIC src/shell.cpp src/shell.h)
add_library(shell::shell ALIAS shell)
find_package(Threads REQUIRED)
target_compile_features(shell PUBLIC cxx_std_20)
target_include_directories(shell PUBLIC include PRIVATE src)
target_link_libraries(shell PUBLIC nlohmann_json::nlohmann_json Threads::Threads)

if(WIN32)
    target_sources(shell PRIVATE src/windows/process.cpp)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_sources(shell PRIVATE src/linux/process.cpp)
    target_compile_definitions(shell PRIVATE _GNU_SOURCE)
else()
    message(FATAL_ERROR "Shell supports Windows and Linux only")
endif()
if(MSVC)
    target_compile_options(shell PRIVATE /utf-8)
endif()

add_executable(shell_tool executable/shell.cpp)
target_compile_features(shell_tool PRIVATE cxx_std_20)
target_link_libraries(shell_tool PRIVATE shell::shell)
if(MSVC)
    target_compile_options(shell_tool PRIVATE /utf-8)
endif()
if(DEFINED HH_EXECUTABLE_DIR)
    set_target_properties(shell_tool PROPERTIES
        RUNTIME_OUTPUT_DIRECTORY "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_DEBUG "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_RELEASE "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_RELWITHDEBINFO "${HH_EXECUTABLE_DIR}"
        RUNTIME_OUTPUT_DIRECTORY_MINSIZEREL "${HH_EXECUTABLE_DIR}")
endif()

if(HH_BUILD_TESTS)
    add_executable(shell_native_test tests/native_shell_test.cpp)
    target_compile_features(shell_native_test PRIVATE cxx_std_20)
    target_link_libraries(shell_native_test PRIVATE shell::shell)
    add_test(NAME shell_native COMMAND shell_native_test)
endif()
