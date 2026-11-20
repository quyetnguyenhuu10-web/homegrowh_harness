#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/access/path.h"

namespace account_sandbox
{
Result<void> grant_write(native_request& request, const std::filesystem::path& existing_path)
{
    try
    {
        // Validate both roots before touching the caller-owned request.
        // inspected_path opens/pins each path component and rejects
        // reparse points and multiply-linked files before canonicalizing.
        if (!existing_path.is_absolute())
            detail::invalid("Write grants must be absolute", existing_path);
        detail::inspected_path workspace(request.workspace, true);
        const auto& work = workspace.canonical;
        if (work.empty() || work == work.root_path())
            detail::invalid("Writable workspace must be below the volume root", work);

        detail::inspected_path grant(existing_path, std::filesystem::is_directory(existing_path));
        if (grant.canonical == grant.canonical.root_path())
            detail::invalid("Write grant cannot cover an entire volume", existing_path);
        for (const auto& existing : request.write_paths)
        {
            detail::inspected_path checked(existing, std::filesystem::is_directory(existing));
            if (std::filesystem::equivalent(checked.canonical, grant.canonical))
                return Result<void>::success();
        }

        // Commit only after all validation has succeeded. The stored
        // canonical name is inspected again by the next launch.
        request.write_paths.push_back(grant.canonical);
        return Result<void>::success();
    }
    catch (const std::exception& error)
    {
        return Result<void>::failure(detail::capture_error(error));
    }
}
} // namespace account_sandbox
