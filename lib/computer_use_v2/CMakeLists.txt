cmake_minimum_required(VERSION 3.25)

if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
    project(computer_use_v2 LANGUAGES CXX)
endif()

if(NOT WIN32)
    message(FATAL_ERROR "computer_use_v2 currently supports Windows only")
endif()

if(NOT TARGET nlohmann_json::nlohmann_json)
    if(COMPUTER_USE_V2_NLOHMANN_SOURCE_DIR)
        add_subdirectory("${COMPUTER_USE_V2_NLOHMANN_SOURCE_DIR}"
            "${CMAKE_CURRENT_BINARY_DIR}/nlohmann_json" EXCLUDE_FROM_ALL)
    else()
        find_package(nlohmann_json 3.12 CONFIG REQUIRED)
    endif()
endif()

add_library(computer_use_v2 STATIC
    src/session.public.cpp
    src/session_state.cpp
    src/session_state.h
    src/error.public.cpp
    src/cursor.public.cpp
    src/computer_use.public.cpp
    src/computer_use.screenshot.support_public.cpp
    src/computer_use.screenshot.support_public.h
    src/computer_use.window.support_public.cpp
    src/computer_use.window.support_public.h
    src/computer_use.uia.support_public.cpp
    src/computer_use.uia.support_public.h
    src/windows/enumerate_windows.cpp
    src/windows/window_info.cpp
    src/windows/capture_window.cpp
    src/windows/read_cursor.cpp
    src/windows/encode_png.cpp
    src/windows/pin_window.cpp
    src/windows/scan_elements.cpp
    src/windows/resolve_element_point.cpp
    src/windows/move_cursor.cpp
    src/windows/system_cursor.cpp
    src/windows/left_click.cpp
    src/windows/double_click.cpp
    src/windows/right_click.cpp
    src/windows/left_button.cpp
    src/windows/type_text.cpp
    src/windows/press_key.cpp
    src/windows/scroll_wheel.cpp)
add_library(computer_use_v2::computer_use_v2 ALIAS computer_use_v2)
target_include_directories(computer_use_v2 PUBLIC include PRIVATE src)
target_compile_features(computer_use_v2 PUBLIC cxx_std_20)
target_compile_definitions(computer_use_v2 PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
target_link_libraries(computer_use_v2 PUBLIC nlohmann_json::nlohmann_json PRIVATE Uiautomationcore Ole32 OleAut32 User32 Gdi32 Windowscodecs)
if(MSVC)
    target_compile_options(computer_use_v2 PRIVATE /utf-8 /W4)
endif()

option(COMPUTER_USE_V2_BUILD_TESTS "Build computer_use_v2 interactive CLI test" OFF)
if(COMPUTER_USE_V2_BUILD_TESTS)
    enable_testing()
    add_executable(computer_use_v2_session_state_test tests/session_state_test.cpp)
    target_include_directories(computer_use_v2_session_state_test PRIVATE src)
    target_link_libraries(computer_use_v2_session_state_test PRIVATE computer_use_v2::computer_use_v2)
    add_test(NAME computer_use_v2_session_state COMMAND computer_use_v2_session_state_test)
    add_executable(computer_use_v2_scroll_wheel_test tests/scroll_wheel_test.cpp)
    target_link_libraries(computer_use_v2_scroll_wheel_test PRIVATE computer_use_v2::computer_use_v2)
    add_executable(computer_use_v2_move_cursor_dpi_test tests/move_cursor_dpi_test.cpp)
    target_link_libraries(computer_use_v2_move_cursor_dpi_test PRIVATE computer_use_v2::computer_use_v2 User32)
    add_executable(computer_use_v2_cli tests/computer_use_v2_cli.cpp)
    target_link_libraries(computer_use_v2_cli PRIVATE computer_use_v2::computer_use_v2 User32)
    add_executable(computer_use_v2_screenshot_test tests/screenshot_window_test.cpp)
    target_link_libraries(computer_use_v2_screenshot_test PRIVATE computer_use_v2::computer_use_v2 User32 Gdi32)
    add_executable(computer_use_v2_cursor_test tests/cursor_shape_test.cpp)
    add_dependencies(computer_use_v2_cursor_test hh_cursor_theme_assets)
    target_link_libraries(computer_use_v2_cursor_test PRIVATE computer_use_v2::computer_use_v2 User32)
    add_custom_command(TARGET computer_use_v2_cursor_test POST_BUILD
        COMMAND "${CMAKE_COMMAND}" -E make_directory
            "$<TARGET_FILE_DIR:computer_use_v2_cursor_test>/cursors"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different
            "${CMAKE_CURRENT_SOURCE_DIR}/assets/Bibata-Modern-Ice-Pointer.cur"
            "$<TARGET_FILE_DIR:computer_use_v2_cursor_test>/cursors/Bibata-Modern-Ice-Pointer.cur"
        COMMAND "${CMAKE_COMMAND}" -E copy_directory
            "${CMAKE_SOURCE_DIR}/tests/cursor_preview_win/assets/Bibata-Modern-Ice-Extra-Large-Windows"
            "$<TARGET_FILE_DIR:computer_use_v2_cursor_test>/cursors/Bibata-Modern-Ice-Extra-Large-Windows")
    if(MSVC)
        target_compile_options(computer_use_v2_scroll_wheel_test PRIVATE /utf-8 /W4)
        target_compile_options(computer_use_v2_move_cursor_dpi_test PRIVATE /utf-8 /W4)
        target_compile_options(computer_use_v2_cli PRIVATE /utf-8 /W4)
        target_compile_options(computer_use_v2_screenshot_test PRIVATE /utf-8 /W4)
        target_compile_options(computer_use_v2_cursor_test PRIVATE /utf-8 /W4)
    endif()
endif()
