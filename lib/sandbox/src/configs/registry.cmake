include_guard()

# Defaults stay in this file. A parent CMake project or explicit -D override
# takes precedence; ordinary builds pick up edits here when CMake reconfigures.
if(NOT DEFINED SANDBOX_ACL_BATCH_LIMIT)
    set(SANDBOX_ACL_BATCH_LIMIT "1000")
endif()
if(NOT DEFINED SANDBOX_REGISTRY_LOCK_TIMEOUT_MS)
    set(SANDBOX_REGISTRY_LOCK_TIMEOUT_MS "5000")
endif()

function(sandbox_registry_configuration_error setting description)
    # Preserve the exact invalid bytes without relying on JSON string escaping.
    string(HEX "${${setting}}" value_hex)
    string(REGEX MATCHALL ".." value_pairs "${value_hex}")
    set(value_bytes)
    foreach(pair IN LISTS value_pairs)
        math(EXPR byte "0x${pair}")
        list(APPEND value_bytes "${byte}")
    endforeach()
    list(JOIN value_bytes ", " value_bytes_json)
    message(FATAL_ERROR "{\n  \"source\": \"sandbox\",\n  \"operation\": \"configure_registry\",\n  \"type\": \"configuration_error\",\n  \"message\": \"${description}\",\n  \"data\": [{\"setting\": \"${setting}\", \"value_bytes\": [${value_bytes_json}]}],\n  \"causes\": []\n}")
endfunction()

foreach(setting IN ITEMS SANDBOX_ACL_BATCH_LIMIT SANDBOX_REGISTRY_LOCK_TIMEOUT_MS)
    if(NOT "${${setting}}" MATCHES "^[1-9][0-9]*$")
        sandbox_registry_configuration_error("${setting}"
            "Registry setting must be a positive decimal integer")
    endif()
    # Keep values representable on 32-bit targets; UINT32_MAX is the Windows
    # INFINITE sentinel and must not silently disable a configured lock timeout.
    if("${${setting}}" GREATER 4294967294)
        sandbox_registry_configuration_error("${setting}"
            "Registry setting must be at most 4294967294")
    endif()
endforeach()
