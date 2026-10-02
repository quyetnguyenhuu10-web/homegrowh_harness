#include "filesystem_operations.h"

#include "acl.h"
#include "acl_tree.h"
#include "identity.h"
#include "registry_transaction.h"

namespace sandbox::detail::filesystem::windows
{
    namespace
    {
        bool has_fatal_path_error(
            const std::vector<registry_path_error>& errors, std::size_t begin)
        {
            for (std::size_t index = begin; index < errors.size(); ++index)
                if (errors[index].error.type != "unsupported_path")
                    return true;
            return false;
        }

        void validate_identity(
            const registry_entry& entry, const capability_identity& identity,
            const std::filesystem::path& path)
        {
            if (entry.capability_name != identity.name || entry.sid != identity.sid_string)
                sandbox::detail::throw_error(sandbox::detail::make_error(
                    "refresh_filesystem_capability", "identity_mismatch",
                    "sandbox registry state capability identity mismatch",
                    {{"path", sandbox::detail::error_path_text(path)}}));
            if (entry.tree_version > tree_acl_version)
                sandbox::detail::throw_error(sandbox::detail::make_error(
                    "refresh_filesystem_capability", "unsupported_state_version",
                    "sandbox registry state tree ACL version is newer than this build",
                    {{"path", sandbox::detail::error_path_text(path)},
                     {"stored_tree_version", entry.tree_version},
                     {"supported_tree_version", tree_acl_version}}));
        }
    }

    void refresh_one(
        const registry_request& request, const std::filesystem::path& state_path,
        registry_result& result)
    {
        if (!inspect_registry_path(request.path, result.path_errors))
            return;
        const auto root = canonical_existing_path(request.path);
        auto identity = derive_capability_identity(root, request.access);
        // Acquire the capability lock before the shared lock. Refresh/release
        // of one SID stay serialized without blocking unrelated trees throughout.
        with_registry_lock(root, result, identity.sid_string, [&]
        {
            if (!with_registry_state(root, state_path, result, [&](registry_state& state)
            {
                auto* entry = find_registry_entry(state, root, request.access);
                if (entry != nullptr)
                    validate_identity(*entry, identity, root);
                registry_entry pending{
                    root.native(), std::string(permission_name(request.access)),
                    identity.name, identity.sid_string, false, tree_acl_version};
                if (entry != nullptr)
                    *entry = std::move(pending);
                else
                    state.entries.push_back(std::move(pending));
                // Durable crash recovery marker precedes every ACL mutation.
                return commit_state(state_path, state, result.final_error);
            }))
                return false;

            const std::size_t error_begin = result.path_errors.size();
            acl_tree_cursor cursor(root, acl_tree_operation::grant);
            for (;;)
            {
                auto batch = cursor.next(result.path_errors);
                if (!cursor.valid())
                    return false;
                bool ready = false;
                if (!with_registry_state(root, state_path, result, [&](registry_state& state)
                {
                    auto* entry = find_registry_entry(state, root, request.access);
                    if (entry == nullptr)
                        sandbox::detail::throw_error(sandbox::detail::make_error(
                            "refresh_filesystem_capability", "registration_changed",
                            "sandbox registry entry disappeared during refresh",
                            {{"path", sandbox::detail::error_path_text(root)}}));
                    validate_identity(*entry, identity, root);
                    for (const auto& path : batch.paths)
                    {
                        try
                        {
                            reconcile_acl(path, identity.sid(), request.access);
                        }
                        catch (...)
                        {
                            result.path_errors.push_back({path,
                                sandbox::detail::capture_exception(
                                    "filesystem", std::current_exception())});
                        }
                    }
                    if (batch.finished && !has_fatal_path_error(result.path_errors, error_begin))
                    {
                        entry->acl_ready = true;
                        ready = commit_state(state_path, state, result.final_error);
                        return ready;
                    }
                    return true;
                }))
                    return false;
                // The shared mutex has been closed here; traversal of the next
                // configured batch of objects happens before acquiring it again.
                if (batch.finished)
                {
                    if (ready)
                        result.permissions.push_back({root, request.access,
                            std::move(identity.name), std::move(identity.sid_string), false});
                    return ready;
                }
            }
        });
    }
}
