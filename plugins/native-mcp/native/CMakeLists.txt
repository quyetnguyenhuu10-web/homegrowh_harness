cmake_minimum_required(VERSION 3.25)
project(homegrowh_native_mcp LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT WIN32)
  message(FATAL_ERROR "account_sandbox currently supports Windows only")
endif()
get_filename_component(HH_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/../../.." ABSOLUTE)
# Use the root-pinned nlohmann_json source without changing the application.
if(NOT TARGET nlohmann_json::nlohmann_json)
  add_library(native_mcp_json INTERFACE)
  target_include_directories(native_mcp_json INTERFACE "${HH_ROOT}/build/dependencies/external/nlohmann_json/src/hh_dep_nlohmann_json/include")
  add_library(nlohmann_json::nlohmann_json ALIAS native_mcp_json)
endif()
set(SANDBOX_BUILD_TESTS OFF CACHE BOOL "" FORCE)
add_subdirectory("${HH_ROOT}/lib/account_sandbox" "${CMAKE_CURRENT_BINARY_DIR}/account_sandbox")
add_executable(native_mcp_runner ../src/native_runner.public.cpp)
# Resolve the previously saved OpenAI tunnel credential with lib/secrets,
# without linking to ChatGPT Web's Node plugin or the Desktop executable.
add_subdirectory("${HH_ROOT}/lib/secrets" "${CMAKE_CURRENT_BINARY_DIR}/secrets")
add_executable(native_mcp_tunnel_secret ../src/tunnel_secret.public.cpp)
target_link_libraries(native_mcp_tunnel_secret PRIVATE secrets::secrets)
target_compile_definitions(native_mcp_tunnel_secret PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
set_target_properties(native_mcp_tunnel_secret PROPERTIES OUTPUT_NAME "native-mcp-tunnel-secret"
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/..")
set(COMPUTER_USE_V2_BUILD_TESTS OFF CACHE BOOL "" FORCE)
add_subdirectory("${HH_ROOT}/lib/computer_use_v2" "${CMAKE_CURRENT_BINARY_DIR}/computer_use_v2")
find_package(Threads REQUIRED)
add_subdirectory("${HH_ROOT}/lib/message_hub" "${CMAKE_CURRENT_BINARY_DIR}/message_hub")
# Build the existing standalone Computer Use entry as a separate plugin binary;
# reuse upstream native implementation but never start or link Session V2.
add_executable(native_mcp_computer "${HH_ROOT}/src/tests/computer_use_v2_hub_entry.cpp"
  "${HH_ROOT}/src/computer_use_v2/main.cpp"
  "${HH_ROOT}/src/computer_use_v2/visual_session.cpp"
  "${HH_ROOT}/src/runtime_argv.cpp"
  "${HH_ROOT}/src/error.cpp")
target_include_directories(native_mcp_computer PRIVATE "${HH_ROOT}/src")
target_link_libraries(native_mcp_computer PRIVATE computer_use_v2::computer_use_v2
  message_hub::message_hub account_sandbox::account_sandbox)
target_compile_definitions(native_mcp_computer PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
set_target_properties(native_mcp_computer PROPERTIES OUTPUT_NAME "native-mcp-computer"
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/..")
target_link_libraries(native_mcp_runner PRIVATE account_sandbox::account_sandbox)
target_compile_definitions(native_mcp_runner PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
set_target_properties(native_mcp_runner PROPERTIES OUTPUT_NAME "native-mcp-runner"
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/..")
foreach(cfg IN ITEMS DEBUG RELEASE RELWITHDEBINFO MINSIZEREL)
  set_target_properties(native_mcp_runner PROPERTIES RUNTIME_OUTPUT_DIRECTORY_${cfg} "${CMAKE_CURRENT_SOURCE_DIR}/..")
  set_target_properties(native_mcp_computer PROPERTIES RUNTIME_OUTPUT_DIRECTORY_${cfg} "${CMAKE_CURRENT_SOURCE_DIR}/..")
  set_target_properties(native_mcp_tunnel_secret PROPERTIES RUNTIME_OUTPUT_DIRECTORY_${cfg} "${CMAKE_CURRENT_SOURCE_DIR}/..")
endforeach()
# Fork verified UI resources into this plugin runtime image; no app modifications.
if(EXISTS "${HH_ROOT}/executable/computer_use_overlay/RippleOverlay.exe")
  add_custom_command(TARGET native_mcp_computer POST_BUILD
    COMMAND "${CMAKE_COMMAND}" -E copy_directory
      "${HH_ROOT}/executable/computer_use_overlay" "${CMAKE_CURRENT_SOURCE_DIR}/../computer_use_overlay")
endif()
if(EXISTS "${HH_ROOT}/executable/cursors/Bibata-Modern-Ice-Extra-Large-Windows")
  add_custom_command(TARGET native_mcp_computer POST_BUILD
    COMMAND "${CMAKE_COMMAND}" -E copy_directory
      "${HH_ROOT}/executable/cursors" "${CMAKE_CURRENT_SOURCE_DIR}/../cursors")
endif()
