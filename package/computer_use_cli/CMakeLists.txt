# Windows application adapter, not a generic capability library.
add_library(computer_use_cli STATIC
    src/command.public.cpp
    src/capture_codec.cpp
    src/capture_codec.h
    src/visual_session.cpp
    src/visual_session.h)
target_include_directories(computer_use_cli PUBLIC include)
target_compile_features(computer_use_cli PUBLIC cxx_std_20)
target_compile_definitions(computer_use_cli PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
target_link_libraries(computer_use_cli PRIVATE
    computer_use_v2::computer_use_v2 message_hub::message_hub nlohmann_json::nlohmann_json)
if(MSVC)
    target_compile_options(computer_use_cli PRIVATE /utf-8)
endif()
