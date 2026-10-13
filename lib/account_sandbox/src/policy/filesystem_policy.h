#pragma once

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
        if (mutation &&
            (req.target != location::inside_workspace ||
             (req.has_destination && req.destination != location::inside_workspace)))
            return {false, reason::outside_workspace_mutation};
        if (mutation && !req.allow_workspace_write)
            return {false, reason::read_execute_only};
        return {true, reason::allowed};
    }
}
