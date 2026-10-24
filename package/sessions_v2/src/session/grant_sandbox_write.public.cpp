#include <session_v2>
#include "session_internal.h"
#include <error/error.shared_leaf.h>

#include <filesystem>
#include <utility>

namespace sessions_v2
{
    void grant_sandbox_write(Session& session, const std::filesystem::path& path)
    {
        auto* data = session.data_.get();
        if (!data)
            throw ErrorException(Error{"sessions_v2", "grant_sandbox_write",
                "state_error", "Session is closed", {}, {}});
        detail::require_not_cancelled(*data, "grant_sandbox_write");
        if (data->state != SessionState::request && data->state != SessionState::streaming)
            throw ErrorException(Error{"sessions_v2", "grant_sandbox_write",
                "state_error", "Session is not accepting sandbox grants", {}, {}});

        // Authoritative path validation belongs to Account Sandbox, not to
        // the model, a particular tool name, or an approve_tool index.
        account_sandbox::native_request proposed;
        proposed.workspace = data->workspace_path;
        proposed.read_only_paths = data->runtime.read_execute_roots;
        proposed.write_paths = data->runtime.write_paths;
        proposed.deny_write_paths.push_back(data->runtime.runtime_path);
        auto granted = account_sandbox::grant_write(proposed, path);
        if (granted.error)
            throw ErrorException(detail::convert_error<Error>(std::move(*granted.error)));

        // An already spawned PSEC process cannot be elevated in place.
        // Finish the ordinary ToolWorker before committing the next-launch
        // policy. Existing Terminal/ComputerUse PIDs keep their own policies.
        if (proposed.write_paths != data->runtime.write_paths)
        {
            data->tool_handler.finish_worker();
            data->runtime.write_paths = std::move(proposed.write_paths);
        }
    }
}
