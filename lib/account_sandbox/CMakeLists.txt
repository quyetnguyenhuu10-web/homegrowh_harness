cmake_minimum_required(VERSION 3.25)
project(account_sandbox LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

if(NOT WIN32)
    message(FATAL_ERROR "account_sandbox currently supports Windows only")
endif()

add_library(account_sandbox STATIC
    src/run.public.cpp
    src/run_native.public.cpp
    src/grant_write.public.cpp
    src/configure_filesystem_permissions.public.cpp
    src/worker_main.public.cpp
    src/native_filesystem_probe.public.cpp
    src/roundtrip_runner_arguments.public.cpp
    src/lookup_local_account_sid.public.cpp
    src/local_token_probe.public.cpp
    src/windows/process/native_terminal_probe.public.cpp
    src/windows/resource.cpp
    src/windows/access/fixture_deny_write.cpp
    src/windows/access/workspace_access.cpp
    src/windows/access/write_deny_access.cpp
    src/windows/capability/run.capability.support_public.cpp
    src/windows/desktop/desktop.cpp
    src/windows/identity/parse_sid.cpp
    src/windows/identity/sid_text.cpp
    src/windows/identity/token_information.cpp
    src/windows/identity/token_user_sid.cpp
    src/windows/identity/current_token.cpp
    src/windows/identity/enabled_admin.cpp
    src/windows/identity/lookup_account_sid.cpp
    src/windows/identity/new_restriction_sid.cpp
    src/windows/network/network_policy.public.cpp
    src/windows/network/network_policy.close.public.cpp
    src/windows/network/acquire_network_policy.public.cpp
    src/windows/network/filter.cpp
    src/windows/process/arguments.cpp
    src/windows/process/command_line.cpp
    src/windows/process/validate_account_run_request.cpp
    src/windows/process/validate_native_run_request.cpp
    src/windows/process/clear_runner_diagnostic.cpp
    src/windows/process/read_runner_environment.cpp
    src/windows/process/create_account_runner_process.cpp
    src/windows/process/wait_account_runner.cpp
    src/windows/process/account_runner_exit_code.cpp
    src/windows/process/validate_worker_arguments.cpp
    src/windows/process/open_worker_executable_access.cpp
    src/windows/process/set_worker_private_desktop.cpp
    src/windows/process/diagnostic.cpp
    src/windows/process/local_token_probe.spawn.support_public.cpp
    src/windows/provisioning/valid_local_name.cpp
    src/windows/provisioning/account_exists_operation.cpp
    src/windows/provisioning/verify_local_user.cpp
    src/windows/provisioning/require_elevated_operation.cpp
    src/windows/provisioning/generate_password_operation.cpp
    src/windows/provisioning/add_local_account.cpp
    src/windows/provisioning/set_local_account_password.cpp
    src/windows/provisioning/ensure_sandbox_users_group_operation.cpp
    src/windows/provisioning/ensure_sandbox_user_membership_operation.cpp
    src/windows/provisioning/lookup_group_sid_operation.cpp
    src/windows/provisioning/ensure_read_execute_root_operation.cpp
    src/windows/provisioning/require_elevated.public.cpp
    src/windows/provisioning/account_exists.public.cpp
    src/windows/provisioning/generate_password.public.cpp
    src/windows/provisioning/ensure_local_account.public.cpp
    src/windows/provisioning/reset_local_account_password.public.cpp
    src/windows/provisioning/ensure_sandbox_users_group.public.cpp
    src/windows/provisioning/ensure_sandbox_user_membership.public.cpp
    src/windows/provisioning/lookup_group_sid.public.cpp
    src/windows/provisioning/ensure_read_execute_root.public.cpp
    src/windows/token/token.cpp
    src/error/error.shared_leaf.cpp
    src/windows/policy/specification.cpp
    src/windows/policy/native_policy.cpp
    src/windows/process/startup.cpp
    src/windows/process/create_psec_process.cpp
    src/windows/process/wait_psec_process.cpp
    src/windows/process/psec_process_exit_code.cpp
    src/windows/process/native_terminal_launcher_main.public.cpp
    src/windows/process/run_native.terminal.support_public.cpp
    src/windows/process/worker_main.terminal.support_public.cpp
    src/windows/process/native_terminal_probe.terminal.support_public.cpp
    src/windows/process/native_terminal_frame.cpp
    src/windows/process/native_terminal_text.cpp
    src/windows/process/runner_policy.cpp
    src/windows/process/environment.cpp
    src/windows/process/executable.cpp
    src/windows/access/path.cpp
    src/windows/access/contains_path.cpp
    src/windows/process/stdio_io.cpp
    src/windows/process/stdio_bridge.cpp
    src/windows/process/child_stdio.cpp
    src/windows/process/pseudo_console.cpp
)
add_library(account_sandbox::account_sandbox ALIAS account_sandbox)
target_include_directories(account_sandbox PUBLIC include PRIVATE src)
if(NOT TARGET nlohmann_json::nlohmann_json)
    find_package(nlohmann_json CONFIG REQUIRED)
endif()
target_link_libraries(account_sandbox PUBLIC nlohmann_json::nlohmann_json)
target_link_libraries(account_sandbox PRIVATE Advapi32 Secur32 Userenv Bcrypt Netapi32 Fwpuclnt Rpcrt4)
target_compile_definitions(account_sandbox PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
target_compile_options(account_sandbox PRIVATE $<$<CXX_COMPILER_ID:MSVC>:/MP4>)

add_executable(account_sandbox_runner executable/runner.cpp)
target_link_libraries(account_sandbox_runner PRIVATE account_sandbox)
add_executable(account_sandbox_native_terminal_launcher executable/native_terminal_launcher.cpp)
target_include_directories(account_sandbox_native_terminal_launcher PRIVATE src)
target_link_libraries(account_sandbox_native_terminal_launcher PRIVATE account_sandbox)
set_target_properties(account_sandbox_native_terminal_launcher PROPERTIES
    OUTPUT_NAME "hh_native_terminal_launcher_v1")
if(DEFINED HH_EXECUTABLE_DIR)
    add_custom_target(account_sandbox_native_terminal_deploy
        DEPENDS account_sandbox_native_terminal_launcher)
endif()
# Keep the runner's on-disk name aligned with its protected bootstrap
# protocol. Windows may keep an earlier runner image mapped after its owner
# exits; changing the protocol in place would otherwise strand new Session V2
# instances against a locked, incompatible executable.
set_target_properties(account_sandbox_runner PROPERTIES
    OUTPUT_NAME "account_sandbox_runner_v4")
add_executable(account_sandbox_terminal_probe tests/terminal_probe.cpp)
target_link_libraries(account_sandbox_terminal_probe PRIVATE account_sandbox)
add_executable(account_sandbox_gui_terminal_probe tests/native_gui_terminal_probe.cpp)
target_include_directories(account_sandbox_gui_terminal_probe PRIVATE src)
target_link_libraries(account_sandbox_gui_terminal_probe PRIVATE account_sandbox User32)
add_dependencies(account_sandbox_gui_terminal_probe account_sandbox_native_terminal_launcher)
add_executable(account_sandbox_terminal_kill_test tests/terminal_kill_test.cpp)
target_link_libraries(account_sandbox_terminal_kill_test PRIVATE account_sandbox)
foreach(terminal_test IN ITEMS account_sandbox_terminal_probe account_sandbox_terminal_kill_test)
    add_dependencies(${terminal_test} account_sandbox_native_terminal_launcher)
endforeach()
add_executable(account_sandbox_probe tests/probe.cpp)
set_property(TARGET account_sandbox_probe PROPERTY
    MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
add_executable(account_sandbox_tests tests/tests.cpp)
target_link_libraries(account_sandbox_tests PRIVATE account_sandbox)
add_executable(account_sandbox_resource_lifetime_test tests/resource_lifetime_test.cpp)
target_include_directories(account_sandbox_resource_lifetime_test PRIVATE src)
target_link_libraries(account_sandbox_resource_lifetime_test PRIVATE account_sandbox)
add_executable(account_sandbox_policy_tests tests/filesystem_policy_test.cpp)
target_link_libraries(account_sandbox_policy_tests PRIVATE account_sandbox::account_sandbox)
add_executable(account_sandbox_create_semantics_tests tests/windows_create_semantics_test.cpp)
target_include_directories(account_sandbox_create_semantics_tests PRIVATE src)
target_include_directories(account_sandbox_policy_tests PRIVATE src)
add_executable(account_sandbox_psec_probe tests/psec_probe.cpp)
add_executable(account_sandbox_cpis_launch_test tests/cpis_launch_test.cpp)
target_link_libraries(account_sandbox_cpis_launch_test PRIVATE Advapi32)
add_executable(account_sandbox_account_acl_test tests/account_acl_fixture_test.cpp)
target_link_libraries(account_sandbox_account_acl_test PRIVATE Advapi32 Authz)
add_executable(account_sandbox_root_inherited_acl_test tests/root_inherited_acl_test.cpp)
target_link_libraries(account_sandbox_root_inherited_acl_test PRIVATE Advapi32 Bcrypt)
add_executable(account_sandbox_root_only_acl_test tests/root_only_acl_test.cpp)
target_link_libraries(account_sandbox_root_only_acl_test PRIVATE Advapi32)
add_executable(account_sandbox_real_drive_runtime_test tests/real_drive_runtime_test.cpp)
target_link_libraries(account_sandbox_real_drive_runtime_test PRIVATE Advapi32 Bcrypt)
add_executable(account_sandbox_full_account_runtime_test tests/full_account_runtime_test.cpp tests/full_account_controls.cpp)
target_include_directories(account_sandbox_full_account_runtime_test PRIVATE src)
target_link_libraries(account_sandbox_full_account_runtime_test PRIVATE account_sandbox Netapi32 Bcrypt Advapi32)
add_executable(account_sandbox_cancel_sync_io tests/cancel_sync_io.cpp)
add_executable(account_sandbox_codex_token_test tests/codex_token_test.cpp)
target_link_libraries(account_sandbox_codex_token_test PRIVATE account_sandbox)
add_executable(account_sandbox_cap_store_test tests/cap_store_test.cpp)
target_include_directories(account_sandbox_cap_store_test PRIVATE src)
target_link_libraries(account_sandbox_cap_store_test PRIVATE account_sandbox)
add_executable(account_sandbox_separate_account_test tests/separate_account_test.cpp)
target_link_libraries(account_sandbox_separate_account_test PRIVATE account_sandbox)
add_executable(account_sandbox_ephemeral_account_test tests/ephemeral_account_test.cpp)
target_link_libraries(account_sandbox_ephemeral_account_test PRIVATE account_sandbox Netapi32 Bcrypt)
add_executable(account_sandbox_account_sid_lookup_test tests/account_sid_lookup_test.cpp)
target_link_libraries(account_sandbox_account_sid_lookup_test PRIVATE account_sandbox)
add_executable(account_sandbox_runner_diagnostic_test tests/runner_diagnostic_test.cpp)
target_link_libraries(account_sandbox_runner_diagnostic_test PRIVATE account_sandbox)
add_executable(account_sandbox_runner_arguments_test tests/runner_arguments_test.cpp)
target_include_directories(account_sandbox_runner_arguments_test PRIVATE src)
target_link_libraries(account_sandbox_runner_arguments_test PRIVATE account_sandbox)
add_executable(account_sandbox_error_mode_inheritance_test tests/error_mode_inheritance_test.cpp)
target_link_libraries(account_sandbox_error_mode_inheritance_test PRIVATE account_sandbox)
add_executable(account_sandbox_provisioning_acl_test tests/provisioning_acl_test.cpp)
target_link_libraries(account_sandbox_provisioning_acl_test PRIVATE account_sandbox Advapi32)
add_executable(account_sandbox_setup_primitives_test tests/setup_primitives_test.cpp)
target_link_libraries(account_sandbox_setup_primitives_test PRIVATE account_sandbox)
add_executable(account_sandbox_network_policy_test tests/network_policy_test.cpp)
target_link_libraries(account_sandbox_network_policy_test PRIVATE account_sandbox)
add_executable(account_sandbox_native_network_test tests/native_network_test.cpp)
target_include_directories(account_sandbox_native_network_test PRIVATE src)
target_link_libraries(account_sandbox_native_network_test PRIVATE account_sandbox Ws2_32)
add_executable(account_sandbox_write_grant_test tests/grant_write_test.cpp)
target_link_libraries(account_sandbox_write_grant_test PRIVATE account_sandbox)

# Opt-in Node suite matrix executed under native PSEC, independently of Session V2.
add_executable(account_sandbox_node_matrix_case tests/node_test_matrix_case.cpp)
target_include_directories(account_sandbox_node_matrix_case PRIVATE src)
target_link_libraries(account_sandbox_node_matrix_case PRIVATE account_sandbox)

enable_testing()
add_test(NAME account_sandbox_resource_lifetime COMMAND account_sandbox_resource_lifetime_test)
add_test(NAME account_sandbox_flat_leaf_includes
    COMMAND ${CMAKE_COMMAND} -P ${CMAKE_CURRENT_SOURCE_DIR}/tests/flat_leaf_includes.cmake)
add_test(NAME account_sandbox_write_grant COMMAND account_sandbox_write_grant_test)
set_tests_properties(account_sandbox_write_grant PROPERTIES TIMEOUT 20)
add_test(NAME account_sandbox_terminal_kill COMMAND account_sandbox_terminal_kill_test)
set_tests_properties(account_sandbox_terminal_kill PROPERTIES TIMEOUT 25)
add_executable(account_sandbox_error_schema_test tests/error_schema_test.cpp)
target_include_directories(account_sandbox_error_schema_test PRIVATE src)
target_link_libraries(account_sandbox_error_schema_test PRIVATE account_sandbox)
add_test(NAME account_sandbox_error_schema COMMAND account_sandbox_error_schema_test)
set_tests_properties(account_sandbox_error_schema PROPERTIES TIMEOUT 10)
add_executable(account_sandbox_native_policy_test tests/native_policy_test.cpp tests/native_launch_fixture.cpp)
target_include_directories(account_sandbox_native_policy_test PRIVATE src)
target_link_libraries(account_sandbox_native_policy_test PRIVATE account_sandbox)
add_test(NAME account_sandbox_native_filesystem COMMAND account_sandbox_native_policy_test)
set_tests_properties(account_sandbox_native_filesystem PROPERTIES TIMEOUT 45)
add_test(NAME account_sandbox_local_contract COMMAND account_sandbox_tests
    "$<TARGET_FILE:account_sandbox_runner>" "$<TARGET_FILE:account_sandbox_probe>")
set_tests_properties(account_sandbox_local_contract PROPERTIES TIMEOUT 45)
add_test(NAME account_sandbox_fs_policy_matrix COMMAND account_sandbox_policy_tests)
set_tests_properties(account_sandbox_fs_policy_matrix PROPERTIES TIMEOUT 10)
add_test(NAME account_sandbox_windows_irp_create COMMAND account_sandbox_create_semantics_tests)
set_tests_properties(account_sandbox_windows_irp_create PROPERTIES TIMEOUT 10)
add_test(NAME account_sandbox_psec_feature_probe COMMAND account_sandbox_psec_probe)
set_tests_properties(account_sandbox_psec_feature_probe PROPERTIES TIMEOUT 10)
add_test(NAME account_sandbox_account_acl_fixture COMMAND account_sandbox_account_acl_test)
set_tests_properties(account_sandbox_account_acl_fixture PROPERTIES TIMEOUT 15)
add_test(NAME account_sandbox_root_inherited_acl COMMAND account_sandbox_root_inherited_acl_test)
set_tests_properties(account_sandbox_root_inherited_acl PROPERTIES TIMEOUT 20)
add_test(NAME account_sandbox_root_only_acl COMMAND account_sandbox_root_only_acl_test)
set_tests_properties(account_sandbox_root_only_acl PROPERTIES TIMEOUT 20)
add_test(NAME account_sandbox_cap_store COMMAND account_sandbox_cap_store_test)
set_tests_properties(account_sandbox_cap_store PROPERTIES TIMEOUT 20)
add_test(NAME account_sandbox_sid_lookup COMMAND account_sandbox_account_sid_lookup_test)
set_tests_properties(account_sandbox_sid_lookup PROPERTIES TIMEOUT 10)
add_test(NAME account_sandbox_runner_diagnostic COMMAND account_sandbox_runner_diagnostic_test)
set_tests_properties(account_sandbox_runner_diagnostic PROPERTIES TIMEOUT 10)
add_test(NAME account_sandbox_runner_arguments COMMAND account_sandbox_runner_arguments_test)
set_tests_properties(account_sandbox_runner_arguments PROPERTIES TIMEOUT 10)
add_test(NAME account_sandbox_error_mode_inheritance COMMAND account_sandbox_error_mode_inheritance_test)
set_tests_properties(account_sandbox_error_mode_inheritance PROPERTIES TIMEOUT 20)
add_test(NAME account_sandbox_provisioning_acl COMMAND account_sandbox_provisioning_acl_test)
set_tests_properties(account_sandbox_provisioning_acl PROPERTIES TIMEOUT 20)
add_test(NAME account_sandbox_setup_primitives COMMAND account_sandbox_setup_primitives_test)
set_tests_properties(account_sandbox_setup_primitives PROPERTIES TIMEOUT 10)
add_test(NAME account_sandbox_network_policy_contract COMMAND account_sandbox_network_policy_test)
set_tests_properties(account_sandbox_network_policy_contract PROPERTIES TIMEOUT 10)
add_test(NAME account_sandbox_native_network_wire COMMAND account_sandbox_native_network_test)
set_tests_properties(account_sandbox_native_network_wire PROPERTIES TIMEOUT 10)
add_test(NAME account_sandbox_native_network_live
    COMMAND account_sandbox_native_network_test --live)
set_tests_properties(account_sandbox_native_network_live PROPERTIES TIMEOUT 90 LABELS "native;network")

add_executable(account_sandbox_command_discovery_test tests/command_discovery_test.cpp)
target_include_directories(account_sandbox_command_discovery_test PRIVATE src)
target_link_libraries(account_sandbox_command_discovery_test PRIVATE account_sandbox)
add_test(NAME account_sandbox_command_discovery COMMAND account_sandbox_command_discovery_test)
