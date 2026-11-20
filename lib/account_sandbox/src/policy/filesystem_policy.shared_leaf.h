#pragma once

// @shared-leaf-reason: The Windows create/open adapter and independent native
// policy tests consume one immutable enum/constexpr policy decision primitive.
// This header has no I/O, process lifecycle, mutable state or kernel handles.
// @shared-leaf-alternatives: Keeping these pure facts in a private policy leaf
// forces peer Windows adapter leaves to import that implementation; duplicating
// policy decisions could diverge on reparse/link and workspace-write safety.

#include <cstdint>

namespace account_sandbox::filesystem_policy
{
// This is the pure decision contract for a FUTURE kernel minifilter.
// It cannot by itself enforce a policy on arbitrary Python/Node/NT calls.
// Actual IRP_MJ_* callbacks must obtain these values from trusted kernel
// object/file metadata, never from process-supplied path strings.
enum class location : std::uint8_t
{
    outside_workspace,
    inside_workspace,
    unresolved
};

enum class operation : std::uint8_t
{
    open_read,
    open_execute,
    open_with_write_access,
    create_or_overwrite,
    delete_on_close,
    write_data,
    append_data,
    rename,
    replace,
    delete_file,
    delete_directory,
    link_hard,
    link_reparse,
    remove_or_change_reparse,
    open_through_link,
    file_system_control,
    raw_volume_access,
    set_security,
    set_metadata,
    unknown_mutation
};

enum class reason : std::uint8_t
{
    allowed,
    not_a_sandbox_request,
    link_prohibited,
    unresolved_path,
    outside_workspace_mutation,
    read_execute_only
};

struct request
{
    bool sandbox_identity_verified = false;
    bool allow_workspace_write = true;
    // True only for an OS-verified link/reparse/hardlink, not user input.
    bool any_link_in_resolved_path = false;
    location target = location::unresolved;
    // For operations with two names (rename, hard link, replace) both
    // source and destination MUST be checked. This is the destination.
    location destination = location::unresolved;
    bool has_destination = false;
    operation kind = operation::unknown_mutation;
};

struct decision
{
    bool allow;
    reason why;
};

[[nodiscard]] constexpr bool is_link_action(operation op) noexcept
{
    switch (op)
    {
    case operation::link_hard:
    case operation::link_reparse:
    case operation::remove_or_change_reparse:
    case operation::open_through_link:
        return true;
    default:
        return false;
    }
}

[[nodiscard]] constexpr bool is_mutation(operation op) noexcept
{
    switch (op)
    {
    case operation::open_read:
    case operation::open_execute:
        return false;
    default:
        return true;
    }
}

[[nodiscard]] constexpr decision decide(const request& req) noexcept
{
    if (!req.sandbox_identity_verified)
        return {false, reason::unresolved_path};
    if (is_link_action(req.kind) || req.any_link_in_resolved_path)
        return {false, reason::link_prohibited};
    if (req.target == location::unresolved ||
        (req.has_destination && req.destination == location::unresolved))
        return {false, reason::unresolved_path};
    const bool mutation = is_mutation(req.kind);
    if (mutation && (req.target != location::inside_workspace ||
                     (req.has_destination && req.destination != location::inside_workspace)))
        return {false, reason::outside_workspace_mutation};
    if (mutation && !req.allow_workspace_write)
        return {false, reason::read_execute_only};
    return {true, reason::allowed};
}
} // namespace account_sandbox::filesystem_policy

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

[[nodiscard]] constexpr filesystem_policy::operation classify(std::uint32_t desired_access,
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
} // namespace account_sandbox::windows_create
