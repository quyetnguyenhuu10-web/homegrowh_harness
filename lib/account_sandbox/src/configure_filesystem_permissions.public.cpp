#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/access/path.h"
#include <cwchar>
#include <utility>

namespace account_sandbox
{
Result<void> configure_filesystem_permissions(native_request& request,
                                              const std::vector<filesystem_permission>& permissions)
{
    try
    {
        detail::inspected_path workspace(request.workspace, true);
        const auto& work = workspace.canonical;
        if (work.empty() || work == work.root_path())
            detail::invalid("Workspace must be a directory below a volume root", work);

        // Stage every rule locally. Failure must never partially change
        // a request or apply an OS policy.
        auto reads = request.read_only_paths;
        auto writes = request.write_paths;
        std::vector<std::filesystem::path> seen;
        bool has_workspace = false;
        bool workspace_read_only = false;
        for (const auto& permission : permissions)
        {
            if (!permission.path.is_absolute())
                detail::invalid("Directory permission path must be absolute", permission.path);
            detail::inspected_path pinned(permission.path, true);
            const auto& path = pinned.canonical;
            for (const auto& prior : seen)
                if (_wcsicmp(path.c_str(), prior.c_str()) == 0)
                    detail::invalid("Duplicate directory permission", permission.path);
            seen.push_back(path);
            const bool is_workspace = _wcsicmp(path.c_str(), work.c_str()) == 0;
            switch (permission.access)
            {
            case filesystem_access::read_only:
                if (is_workspace)
                {
                    has_workspace = true;
                    workspace_read_only = true;
                }
                else
                    reads.push_back(path);
                break;
            case filesystem_access::read_write:
                if (is_workspace)
                {
                    has_workspace = true;
                    workspace_read_only = false;
                }
                else
                {
                    if (path == path.root_path())
                        detail::invalid("Writable directory permission cannot cover a volume root", path);
                    writes.push_back(path);
                }
                break;
            default:
                detail::invalid("Unknown directory access mode", path);
            }
        }
        if (!has_workspace)
            detail::invalid("Filesystem permissions must include the workspace", work);
        request.read_only_paths = std::move(reads);
        request.write_paths = std::move(writes);
        request.workspace_read_only = workspace_read_only;
        return Result<void>::success();
    }
    catch (const std::exception& error)
    {
        return Result<void>::failure(detail::capture_error(error));
    }
}
} // namespace account_sandbox
