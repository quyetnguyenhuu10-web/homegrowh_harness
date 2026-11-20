# Scope: independently refactored context, history and ToolWorker packet leaves.
# Legacy orchestration files are audited separately until their ownership and
# cancellation contracts can be migrated without changing wire semantics.
get_filename_component(root "${CMAKE_CURRENT_LIST_DIR}/.." ABSOLUTE)
set(leaves
    context/checked_add
    context/fixed_context_estimate
    context/exact_context_usage
    context/load_result_text
    context/tool_result_projection
    util/append_messages
    util/reset_current_messages
    util/append_tool_call
    util/append_tool_result
    util/build_protocol_request
    tool/tool_worker.packet
    request/emit_request_payload
)
foreach(leaf IN LISTS leaves)
    set(source "${root}/src/${leaf}.cpp")
    set(header "${root}/src/${leaf}.h")
    if(NOT EXISTS "${source}" OR NOT EXISTS "${header}")
        message(FATAL_ERROR "Missing Sessions V2 leaf pair: ${leaf}")
    endif()
    get_filename_component(filename "${source}" NAME)
    string(REGEX REPLACE "\\.cpp$" "" stem "${filename}")
    foreach(file IN ITEMS "${source}" "${header}")
        file(STRINGS "${file}" includes REGEX "^[ \t]*#include[ \t]+\"")
        foreach(line IN LISTS includes)
            string(REGEX REPLACE ".*#include[ \t]+\"([^\"]+)\".*" "\\1" dependency "${line}")
            if(file STREQUAL source AND dependency STREQUAL "${stem}.h")
                continue()
            endif()
            if(dependency MATCHES "\\.shared_leaf\\.h$")
                continue()
            endif()
            message(FATAL_ERROR "Sessions V2 leaf ${file} imports ${dependency}")
        endforeach()
    endforeach()
endforeach()
message(STATUS "Sessions V2 refactored leaf include boundaries passed")
