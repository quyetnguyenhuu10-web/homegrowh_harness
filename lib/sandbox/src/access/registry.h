#pragma once

#include <sandbox>

#include <filesystem>
#include <optional>
#include <string>
#include <vector>

namespace sandbox
{
    struct registry_request
    {
        std::filesystem::path path;
        filesystem_access access = filesystem_access::read_only;
        // Windows opt-in: grant only non-inheriting FILE_TRAVERSE to the
        // requested tree's capability SID on its existing parent directories.
        // Does not grant LIST_DIRECTORY, read, write, or descendant access.
        bool traverse_ancestors = false;
    };

    struct registered_permission
    {
        std::filesystem::path path;
        filesystem_access access = filesystem_access::read_only;
        std::wstring capability_name;
        std::wstring sid;
        std::size_t updated_objects = 0;
        // Opaque, shared native registration resource; no hidden inventory.
        std::shared_ptr<const detail::permission_resource> resource;
        std::filesystem::path requested_path;
    };

    struct registry_path_error
    {
        std::filesystem::path path;
        Error error;
    };

    struct registry_result
    {
        std::optional<registered_permission> registered;

        // One registry-wide failure that is not attributable to one path,
        // e.g. lock/final platform initialization failure.
        std::optional<Error> final_error;

        // Every path-specific abnormality discovered while processing the
        // requested filesystem tree, including failures reached through links.
        std::vector<registry_path_error> path_errors;
    };

    /**
     * Register one deterministic filesystem capability for one directory tree.
     * refresh applies the requested ACL to every supported object.
     * reconcile reads native metadata/ACLs and changes only objects whose policy
     * is not exact. Neither mode reads or writes registration state.
     * Symbolic links, reparse points and hard links are rejected at their path.
     * Neither traversal nor ACL operations follow their targets.
     * Linux validates the tree and retains directory handles for child Landlock.
     */
    registry_result registry(
        const registry_request& request,
        registry_mode mode);
}


