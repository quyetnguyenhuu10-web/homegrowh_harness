# Static contract for the new independent leaf files. A leaf may depend on
# its own declarations and the HHError schema, never a sibling implementation.
set(leaf_files
    src/windows/access/fixture_deny_write.cpp
    src/windows/access/path.cpp
    src/windows/access/contains_path.cpp
    src/windows/desktop/desktop.cpp
    src/windows/token/token.cpp
    src/windows/policy/specification.cpp
    src/windows/policy/native_policy.cpp
    src/windows/process/native_terminal_frame.cpp
    src/windows/process/native_terminal_text.cpp
    src/windows/process/pseudo_console.cpp
    src/windows/process/stdio_bridge.cpp
    src/windows/network/filter.cpp
    src/windows/process/command_line.cpp
    src/windows/process/executable.cpp
)

# All the new provisioning and process operations are strict, individually
# named leaves. A newly added include/call between them is a contract break.
set(provisioning_leaves
    valid_local_name
    account_exists_operation
    verify_local_user
    require_elevated_operation
    generate_password_operation
    add_local_account
    set_local_account_password
    ensure_sandbox_users_group_operation
    ensure_sandbox_user_membership_operation
    lookup_group_sid_operation
    ensure_read_execute_root_operation
)
set(process_leaves
    validate_account_run_request
    validate_native_run_request
    clear_runner_diagnostic
    read_runner_environment
    create_account_runner_process
    wait_account_runner
    account_runner_exit_code
    validate_worker_arguments
    open_worker_executable_access
    set_worker_private_desktop
    create_psec_process
    wait_psec_process
    psec_process_exit_code
)
set(identity_leaves
    parse_sid
    sid_text
    token_information
    token_user_sid
    current_token
    enabled_admin
    lookup_account_sid
    new_restriction_sid
)
foreach(name IN LISTS provisioning_leaves)
    list(APPEND leaf_files "src/windows/provisioning/${name}.cpp")
endforeach()
foreach(name IN LISTS process_leaves)
    list(APPEND leaf_files "src/windows/process/${name}.cpp")
endforeach()
foreach(name IN LISTS identity_leaves)
    list(APPEND leaf_files "src/windows/identity/${name}.cpp")
endforeach()

get_filename_component(root "${CMAKE_CURRENT_LIST_DIR}/.." ABSOLUTE)
# Discover every ordinary leaf source, including older files not yet in the
# named lists above. Do not allow a new pair to escape dependency enforcement.
file(GLOB_RECURSE all_sources RELATIVE "${root}" "${root}/src/*.cpp")
foreach(relative_path IN LISTS all_sources)
    if(NOT relative_path MATCHES "\\.(public|support_public|shared_leaf)\\.cpp$")
        list(APPEND leaf_files "${relative_path}")
    endif()
endforeach()
list(REMOVE_DUPLICATES leaf_files)

# Error is a deliberately named Shared Leaf: it must remain independent of
# every leaf, Public group and other shared primitive.
foreach(relative_path IN ITEMS "src/error/error.shared_leaf.h" "src/error/error.shared_leaf.cpp")
    set(shared_file "${root}/${relative_path}")
    file(STRINGS "${shared_file}" shared_includes REGEX "^[ \t]*#include[ \t]+\"")
    foreach(line IN LISTS shared_includes)
        string(REGEX REPLACE ".*#include[ \t]+\"([^\"]+)\".*" "\\1" dependency "${line}")
        if(NOT dependency STREQUAL "error.shared_leaf.h")
            message(FATAL_ERROR "Shared leaf '${relative_path}' has internal dependency '${dependency}'")
        endif()
    endforeach()
endforeach()

set(all_leaf_names ${provisioning_leaves} ${process_leaves} ${identity_leaves})
foreach(relative_path IN LISTS leaf_files)
    set(file "${root}/${relative_path}")
    get_filename_component(stem "${file}" NAME_WE)
    get_filename_component(folder "${file}" DIRECTORY)
    set(header "${folder}/${stem}.h")
    if(NOT EXISTS "${header}")
        message(FATAL_ERROR "Leaf '${relative_path}' is missing its own header '${stem}.h'")
    endif()
    file(STRINGS "${file}" includes REGEX "^[ \t]*#include[ \t]+\"")
    foreach(line IN LISTS includes)
        string(REGEX REPLACE ".*#include[ \t]+\"([^\"]+)\".*" "\\1" dependency "${line}")
        if(NOT dependency STREQUAL "${stem}.h" AND NOT dependency STREQUAL "error/error.shared_leaf.h")
            message(FATAL_ERROR "Leaf '${relative_path}' includes another implementation: '${dependency}'")
        endif()
    endforeach()
    file(STRINGS "${header}" includes REGEX "^[ \t]*#include[ \t]+\"")
    foreach(line IN LISTS includes)
        string(REGEX REPLACE ".*#include[ \t]+\"([^\"]+)\".*" "\\1" dependency "${line}")
        if(NOT dependency STREQUAL "error/error.shared_leaf.h")
            message(FATAL_ERROR "Leaf header '${header}' imports internal '${dependency}'")
        endif()
    endforeach()
    file(READ "${file}" body)
    foreach(other IN LISTS all_leaf_names)
        if(NOT other STREQUAL "${stem}")
            if(body MATCHES "(^|[^_a-zA-Z0-9])${other}[ \t\r\n]*\\(")
                message(FATAL_ERROR "Leaf '${relative_path}' calls another leaf '${other}'")
            endif()
        endif()
    endforeach()
endforeach()
message(STATUS "All leaf include contracts, named leaf call isolation and error Shared Leaf identity passed")
