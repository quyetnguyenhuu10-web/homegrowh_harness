#include <session_v2>
#include "session_internal.h"
#include <tool/tool_call.h>
#include <error/error.shared_leaf.h>

#include <filesystem>
#include <algorithm>
#include <system_error>
#include <utility>

namespace sessions_v2
{
void grant_sandbox_write(Session& session, const std::filesystem::path& path)
{
    auto* data = session.data_.get();
    if (!data)
        throw ErrorException(
            Error{"sessions_v2", "grant_sandbox_write", "state_error", "Session is closed", {}, {}});
    detail::require_not_cancelled(*data, "grant_sandbox_write");
    if (data->state != SessionState::request && data->state != SessionState::streaming)
        throw ErrorException(Error{"sessions_v2",
                                   "grant_sandbox_write",
                                   "state_error",
                                   "Session is not accepting sandbox grants",
                                   {},
                                   {}});

    // Authoritative path validation belongs to Account Sandbox, not to
    // the model, a particular tool name, or an approve_tool index.
    account_sandbox::native_request proposed;
    proposed.workspace = data->workspace_path;
    proposed.read_only_paths = data->runtime.read_execute_roots;
    proposed.write_paths = data->runtime.write_paths;
    proposed.deny_write_paths.push_back(data->runtime.runtime_path);
    std::vector<account_sandbox::filesystem_permission> permissions;
    permissions.push_back({data->workspace_path, data->runtime.workspace_read_only
                                                     ? account_sandbox::filesystem_access::read_only
                                                     : account_sandbox::filesystem_access::read_write});
    permissions.insert(permissions.end(), data->runtime.filesystem_permissions.begin(),
                       data->runtime.filesystem_permissions.end());
    auto configured = account_sandbox::configure_filesystem_permissions(proposed, permissions);
    if (configured.error)
        throw ErrorException(detail::convert_error<Error>(std::move(*configured.error)));

    // A redundant explicit request is still an approval: record its exact
    // path for the pending RequestWorkspaceAccess tool result.
    for (const auto& granted : data->approved_workspace_write_paths)
    {
        std::error_code code;
        if (std::filesystem::equivalent(path, granted, code) && !code)
            return;
    }

    const auto selected = std::filesystem::canonical(path);
    const auto workspace = std::filesystem::canonical(data->workspace_path);
    const bool workspace_root = selected == workspace;
    const auto previous_write_count = proposed.write_paths.size();
    if (!workspace_root)
    {
        auto granted = account_sandbox::grant_write(proposed, selected);
        if (granted.error)
            throw ErrorException(detail::convert_error<Error>(std::move(*granted.error)));
    }

    // An already spawned PSEC process cannot be elevated in place.
    // Finish the ordinary ToolWorker before committing the next-launch
    // policy. Existing Terminal/ComputerUse PIDs keep their own policies.
    data->tool_handler.finish_worker();
    if (workspace_root)
        data->runtime.workspace_read_only = false;
    // Remove only the exact read-only rule that the user explicitly
    // approved for writing. A read-only ancestor continues protecting its
    // other children; a writable child is a separate PSEC grant.
    auto& rules = data->runtime.filesystem_permissions;
    rules.erase(std::remove_if(rules.begin(), rules.end(),
                               [&](const auto& permission)
                               {
                                   if (permission.access != account_sandbox::filesystem_access::read_only)
                                       return false;
                                   std::error_code code;
                                   return std::filesystem::equivalent(selected, permission.path, code) &&
                                          !code;
                               }),
                rules.end());
    if (proposed.write_paths.size() != previous_write_count)
        data->runtime.write_paths.push_back(std::move(proposed.write_paths.back()));
    data->approved_workspace_write_paths.push_back(selected);
}
} // namespace sessions_v2
