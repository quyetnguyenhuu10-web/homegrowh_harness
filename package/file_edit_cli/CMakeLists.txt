# Standalone application adapter. The filesystem library stays independent of
# CLI parsing, stdin envelopes and executable lifecycle.
if(NOT TARGET filesystems)
    message(FATAL_ERROR "file_edit_cli requires the repository filesystem target")
endif()
add_executable(edit_file src/main.cpp)
target_compile_features(edit_file PRIVATE cxx_std_20)
target_link_libraries(edit_file PRIVATE filesystems CLI11::CLI11 nlohmann_json::nlohmann_json)
