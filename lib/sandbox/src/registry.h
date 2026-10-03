#pragma once

#include <sandbox>

#include <filesystem>
#include <optional>
#include <string>
#include <vector>

namespace sandbox
{
    enum class permission
    {
        read_only,
        read_write,
    };

    struct registry_request
    {
        std::filesystem::path path;
        permission access = permission::read_only;
    };

    struct registered_permission
    {
        std::filesystem::path path;
        permission access = permission::read_only;
        std::wstring capability_name;
        std::wstring sid;
        std::size_t updated_objects = 0;
    };

    struct registry_path_error
    {
        std::filesystem::path path;
        Error error;
    };

    struct registry_result
    {
        std::vector<registered_permission> permissions;

        // One registry-wide failure that is not attributable to one path,
        // e.g. lock/final platform initialization failure.
        std::optional<Error> final_error;

        // Every path-specific abnormality discovered while processing the
        // requested filesystem tree, including failures reached through links.
        std::vector<registry_path_error> path_errors;
    };

    struct release_result
    {
        // One registry-wide failure that is not attributable to one path,
        // e.g. lock failure.
        std::optional<Error> final_error;

        // Final path-specific failure for each entry that could not complete.
        // Processing of that entry stops at the first failure; release does not
        // retry it internally. No registration state is persisted.
        std::vector<registry_path_error> path_errors;
    };

    /**
     * Apply a deterministic filesystem capability to each requested directory tree.
     * refresh applies the requested ACL to every supported object.
     * reconcile reads native metadata/ACLs and changes only objects whose policy
     * is not exact. Neither mode reads or writes registration state.
     * Symbolic links, reparse points and hard links are rejected at their path.
     * Neither traversal nor ACL operations follow their targets.
     * Linux validates the tree; Landlock enforcement belongs to process creation.
     */
    registry_result registry(
        const std::vector<registry_request>& requests,
        registry_mode mode);

    /** Revoke both permission identities for this explicit root on Windows.
     * Linux does not mutate host ACLs and cannot undo a running Landlock domain.
     */
    release_result release(const std::filesystem::path& path);

    /** Release all explicitly supplied roots; no persistent inventory is consulted. */
    release_result release_all(const std::vector<std::filesystem::path>& paths);
}


