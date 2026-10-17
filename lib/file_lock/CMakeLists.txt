if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    message(FATAL_ERROR "Configure from the repository root")
endif()

add_library(file_lock STATIC
    src/locked_file.public.cpp
    src/locked_file.rollback.support_public.cpp
    src/locked_file.rollback.support_public.h
    src/error.shared_leaf.cpp
    src/error.shared_leaf.h)
add_library(file_lock::file_lock ALIAS file_lock)
target_include_directories(file_lock PUBLIC include PRIVATE src)
target_compile_features(file_lock PUBLIC cxx_std_20)
target_link_libraries(file_lock PUBLIC nlohmann_json::nlohmann_json)

if(WIN32)
    target_sources(file_lock PRIVATE
        src/windows/native_handle.shared_leaf.h src/windows/native_handle.shared_leaf.cpp
        src/windows/native_open.h src/windows/native_open.cpp
        src/windows/native_read.h src/windows/native_read.cpp
        src/windows/native_write.h src/windows/native_write.cpp
        src/windows/native_close.h src/windows/native_close.cpp)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_sources(file_lock PRIVATE
        src/linux/native_handle.shared_leaf.h src/linux/native_handle.shared_leaf.cpp
        src/linux/native_open.h src/linux/native_open.cpp
        src/linux/native_read.h src/linux/native_read.cpp
        src/linux/native_write.h src/linux/native_write.cpp
        src/linux/native_close.h src/linux/native_close.cpp)
else()
    message(FATAL_ERROR "file_lock requires Windows or Linux")
endif()

add_executable(file_lock_cli executable/file_lock.cpp)
set_target_properties(file_lock_cli PROPERTIES OUTPUT_NAME file_lock)
target_link_libraries(file_lock_cli PRIVATE file_lock::file_lock)

option(FILE_LOCK_BUILD_TESTS "Build file_lock tests" OFF)
if(FILE_LOCK_BUILD_TESTS)
    enable_testing()
    find_package(Python3 COMPONENTS Interpreter QUIET)
    if(Python3_Interpreter_FOUND)
        add_test(NAME file_lock_protocol COMMAND "${Python3_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/protocol_test.py" "$<TARGET_FILE:file_lock_cli>")
        set_tests_properties(file_lock_protocol PROPERTIES TIMEOUT 30)
        add_test(NAME file_lock_architecture COMMAND "${Python3_EXECUTABLE}"
            "${CMAKE_CURRENT_SOURCE_DIR}/tests/architecture_test.py")
    endif()
endif()
