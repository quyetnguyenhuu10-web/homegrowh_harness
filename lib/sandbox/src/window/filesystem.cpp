#include "filesystem.h"

#include "acl.h"
#include "filesystem_operations.h"
#include "identity.h"
#include "registry_transaction.h"

#include <algorithm>
#include <system_error>

namespace sandbox::detail::filesystem::windows
{
    namespace
    {
        std::optional<registered_permission> reuse_one(
            const registry_request& request, registry_state& state,
            std::vector<registry_path_error>& path_errors)
        {
            if (!inspect_registry_path(request.path, path_errors))
                return std::nullopt;
            const auto root = canonical_existing_path(request.path);
            const auto identity = derive_capability_identity(root, request.access);
            const auto* entry = find_registry_entry(state, root, request.access);
            if (entry == nullptr)
                sandbox::detail::throw_error(sandbox::detail::make_error(
                    "reuse_filesystem_capability", "not_registered",
                    "sandbox filesystem capability is not registered",
                    {{"path", sandbox::detail::error_path_text(root)},
                     {"code", static_cast<int>(ERROR_FILE_NOT_FOUND)},
                     {"category", std::system_category().name()}}));
            if (entry->capability_name != identity.name || entry->sid != identity.sid_string)
                sandbox::detail::throw_error(sandbox::detail::make_error(
                    "reuse_filesystem_capability", "identity_mismatch",
                    "sandbox registry state capability identity mismatch",
                    {{"path", sandbox::detail::error_path_text(root)}}));
            if (!entry->acl_ready)
                sandbox::detail::throw_error(sandbox::detail::make_error(
                    "reuse_filesystem_capability", "incomplete_registration",
                    "sandbox filesystem capability transaction is incomplete",
                    {{"path", sandbox::detail::error_path_text(root)}}));
            if (entry->tree_version != tree_acl_version)
                sandbox::detail::throw_error(sandbox::detail::make_error(
                    "reuse_filesystem_capability", "stale_registration",
                    "sandbox filesystem capability ACL version requires refresh",
                    {{"path", sandbox::detail::error_path_text(root)},
                     {"stored_tree_version", entry->tree_version},
                     {"supported_tree_version", tree_acl_version}}));
            // Reuse never probes/repairs ACLs or changes the durable registry.
            return registered_permission{
                root, request.access, entry->capability_name, entry->sid, true};
        }

        bool same_path(const registry_entry& entry, const std::filesystem::path& path)
        {
            return _wcsicmp(entry.canonical_path.c_str(), path.c_str()) == 0;
        }

        bool same_key(const registry_entry& left, const registry_entry& right)
        {
            return left.access == right.access
                && _wcsicmp(left.canonical_path.c_str(), right.canonical_path.c_str()) == 0;
        }
    }

    registry_result refresh_permissions(const std::vector<registry_request>& requests)
    {
        if (requests.empty())
            return {};
        const auto state_path = registry_state_path();
        registry_result result;
        result.permissions.reserve(requests.size());
        for (const auto& request : requests)
        {
            try
            {
                refresh_one(request, state_path, result);
            }
            catch (...)
            {
                result.path_errors.push_back({request.path,
                    sandbox::detail::capture_exception("filesystem", std::current_exception())});
            }
            if (result.final_error)
                break;
        }
        return result;
    }

    registry_result reuse_permissions(const std::vector<registry_request>& requests)
    {
        if (requests.empty())
            return {};
        const auto state_path = registry_state_path();
        registry_result result;
        result.permissions.reserve(requests.size());
        for (const auto& request : requests)
        {
            with_registry_state(request.path, state_path, result, [&](registry_state& state)
            {
                if (auto permission = reuse_one(request, state, result.path_errors))
                    result.permissions.push_back(std::move(*permission));
                return true;
            });
            if (result.final_error)
                break;
        }
        return result;
    }

    release_result release_permissions(const std::filesystem::path& path)
    {
        release_result result;
        std::filesystem::path root;
        try
        {
            root = canonical_existing_path(path);
        }
        catch (...)
        {
            result.path_errors.push_back({path,
                sandbox::detail::capture_exception("filesystem", std::current_exception())});
            return result;
        }
        const auto state_path = registry_state_path();
        for (;;)
        {
            std::optional<registry_entry> snapshot;
            if (!with_registry_state(root, state_path, result, [&](registry_state& state)
            {
                const auto entry = std::find_if(state.entries.begin(), state.entries.end(),
                    [&](const registry_entry& candidate) { return same_path(candidate, root); });
                if (entry != state.entries.end())
                    snapshot = *entry;
                return true;
            }) || !snapshot)
                break;

            const auto error_begin = result.path_errors.size();
            // Never wait for the capability lock while holding the shared one.
            release_one(*snapshot, state_path, result);
            if (result.final_error || result.path_errors.size() != error_begin)
                break;
        }
        return result;
    }

    release_result release_all_permissions()
    {
        const auto state_path = registry_state_path();
        release_result result;
        std::vector<registry_entry> failed;
        for (;;)
        {
            std::optional<registry_entry> snapshot;
            const auto selection_error_begin = result.path_errors.size();
            if (!with_registry_state(state_path, state_path, result, [&](registry_state& state)
            {
                const auto entry = std::find_if(state.entries.begin(), state.entries.end(),
                    [&](const registry_entry& candidate)
                    {
                        return std::none_of(failed.begin(), failed.end(),
                            [&](const registry_entry& previous) { return same_key(candidate, previous); });
                    });
                if (entry != state.entries.end())
                    snapshot = *entry;
                return true;
            }))
            {
                // State/lock failures during release-all are registry-wide.
                while (result.path_errors.size() != selection_error_begin)
                {
                    merge_final_error(result.final_error, std::move(result.path_errors.back().error));
                    result.path_errors.pop_back();
                }
                break;
            }
            if (!snapshot)
                break;
            const auto error_begin = result.path_errors.size();
            release_one(*snapshot, state_path, result);
            if (result.final_error)
                break;
            if (result.path_errors.size() != error_begin)
                failed.push_back(std::move(*snapshot));
        }
        return result;
    }
}
