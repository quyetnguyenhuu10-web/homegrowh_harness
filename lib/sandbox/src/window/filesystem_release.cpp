#include "filesystem_operations.h"

#include "acl.h"
#include "acl_tree.h"
#include "registry_transaction.h"

#include <sddl.h>

#include <algorithm>
#include <memory>

namespace sandbox::detail::filesystem::windows
{
    namespace
    {
        auto find_entry(registry_state& state, const registry_entry& snapshot)
        {
            auto entry = std::find_if(state.entries.begin(), state.entries.end(),
                [&](const registry_entry& candidate)
                {
                    return candidate.access == snapshot.access
                        && _wcsicmp(candidate.canonical_path.c_str(),
                                    snapshot.canonical_path.c_str()) == 0;
                });
            if (entry != state.entries.end()
                && (entry->sid != snapshot.sid
                    || entry->capability_name != snapshot.capability_name))
                sandbox::detail::throw_error(sandbox::detail::make_error(
                    "release_filesystem_capability", "identity_mismatch",
                    "sandbox registry state capability identity changed before release",
                    {{"path", sandbox::detail::error_path_text(snapshot.canonical_path)}}));
            return entry;
        }
    }

    void release_one(
        const registry_entry& snapshot, const std::filesystem::path& state_path,
        release_result& result)
    {
        const std::filesystem::path root(snapshot.canonical_path);
        with_registry_lock(root, result, snapshot.sid, [&]
        {
            bool missing = false;
            if (!with_registry_state(root, state_path, result, [&](registry_state& state)
            {
                const auto entry = find_entry(state, snapshot);
                if (entry == state.entries.end())
                {
                    missing = true;
                    return true;
                }
                if (!entry->acl_ready)
                    return true;
                entry->acl_ready = false;
                return commit_state(state_path, state, result.final_error);
            }))
                return false;
            if (missing)
                return true;

            PSID sid = nullptr;
            if (!ConvertStringSidToSidW(snapshot.sid.c_str(), &sid))
            {
                result.path_errors.push_back({root, sandbox::detail::make_native_error(
                    "ConvertStringSidToSidW", GetLastError(), root)});
                return false;
            }
            const auto free_sid = [](void* pointer) { if (pointer) LocalFree(pointer); };
            std::unique_ptr<void, decltype(free_sid)> sid_memory(sid, free_sid);
            acl_tree_cursor cursor(root, acl_tree_operation::revoke);
            for (;;)
            {
                const auto error_begin = result.path_errors.size();
                auto batch = cursor.next(result.path_errors);
                // Each entry stops on its first exact path failure. Its pending
                // durable marker survives so a later explicit release can retry.
                if (!cursor.valid() || result.path_errors.size() != error_begin)
                    return false;
                if (!with_registry_state(root, state_path, result, [&](registry_state& state)
                {
                    const auto entry = find_entry(state, snapshot);
                    if (entry == state.entries.end())
                        sandbox::detail::throw_error(sandbox::detail::make_error(
                            "release_filesystem_capability", "registration_changed",
                            "sandbox registry entry disappeared during release",
                            {{"path", sandbox::detail::error_path_text(root)}}));
                    for (const auto& path : batch.paths)
                    {
                        try
                        {
                            revoke_acl(path, sid);
                        }
                        catch (...)
                        {
                            result.path_errors.push_back({path,
                                sandbox::detail::capture_exception(
                                    "filesystem", std::current_exception())});
                            return false;
                        }
                    }
                    if (batch.finished)
                    {
                        state.entries.erase(entry);
                        return commit_state(state_path, state, result.final_error);
                    }
                    return true;
                }))
                    return false;
                if (batch.finished)
                    return true;
            }
        });
    }
}
