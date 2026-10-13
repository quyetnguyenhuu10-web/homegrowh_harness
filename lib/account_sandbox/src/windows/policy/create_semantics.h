#pragma once

#include "policy/filesystem_policy.h"
#include <cstdint>

// Windows NT IRP_MJ_CREATE wire semantics, *independent* of a shell/tool name.
// This adapter is testable with the Windows SDK; a WDK minifilter must supply
// Options, DesiredAccess and normalized kernel object identity (not strings).
namespace account_sandbox::windows_create
{
    inline constexpr std::uint32_t file_delete_on_close = 0x00001000u;
    inline constexpr std::uint32_t file_open_by_file_id = 0x00002000u;
    inline constexpr std::uint32_t file_open_reparse_point = 0x00200000u;

    inline constexpr std::uint32_t disposition_supersede = 0u;
    inline constexpr std::uint32_t disposition_open = 1u;
    inline constexpr std::uint32_t disposition_create = 2u;
    inline constexpr std::uint32_t disposition_open_if = 3u;
    inline constexpr std::uint32_t disposition_overwrite = 4u;
    inline constexpr std::uint32_t disposition_overwrite_if = 5u;

    // FILE_WRITE_DATA/FILE_ADD_FILE and FILE_APPEND_DATA/FILE_ADD_SUBDIRECTORY
    // share bits depending on whether the handle targets a file or directory.
    inline constexpr std::uint32_t potentially_mutating_access =
        0x00000002u | // FILE_WRITE_DATA / FILE_ADD_FILE
        0x00000004u | // FILE_APPEND_DATA / FILE_ADD_SUBDIRECTORY
        0x00000010u | // FILE_WRITE_EA
        0x00000040u | // FILE_DELETE_CHILD
        0x00000100u | // FILE_WRITE_ATTRIBUTES
        0x00010000u | // DELETE
        0x00040000u | // WRITE_DAC
        0x00080000u | // WRITE_OWNER
        0x01000000u | // ACCESS_SYSTEM_SECURITY (SACL)
        0x02000000u | // MAXIMUM_ALLOWED
        0x10000000u | // GENERIC_ALL
        0x40000000u;  // GENERIC_WRITE

    [[nodiscard]] constexpr filesystem_policy::operation classify(
        std::uint32_t desired_access,
        std::uint32_t create_options,
        std::uint32_t create_disposition) noexcept
    {
        using filesystem_policy::operation;
        if ((create_options & (file_open_by_file_id | file_open_reparse_point)) != 0)
            return operation::open_through_link; // prevent alias/file-ID bypass
        if ((create_options & file_delete_on_close) != 0)
            return operation::delete_on_close;
        if (create_disposition > disposition_overwrite_if)
            return operation::unknown_mutation;
        if (create_disposition != disposition_open)
            return operation::create_or_overwrite;
        if ((desired_access & potentially_mutating_access) != 0)
            return operation::open_with_write_access;
        return operation::open_read;
    }
}
