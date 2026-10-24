#include <account_sandbox>
#include "error/error.shared_leaf.h"
#include "windows/access/path.h"
#include "windows/access/contains_path.h"

namespace account_sandbox
{
    Result<void> grant_write(native_request& request,
        const std::filesystem::path& existing_path)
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

            detail::inspected_path grant(existing_path,
                std::filesystem::is_directory(existing_path));
            if (grant.canonical == grant.canonical.root_path())
                detail::invalid("Write grant cannot cover an entire volume", existing_path);
            // Both directions matter: approving a workspace ancestor broadens
            // write access outside the workspace without an independent root.
            if (detail::contains_path(work, grant.canonical)
                || detail::contains_path(grant.canonical, work))
                detail::invalid("Write grant must not overlap the workspace", existing_path);

            for (const auto& denied : request.deny_write_paths)
            {
                detail::inspected_path checked(denied, std::filesystem::is_directory(denied));
                if (detail::contains_path(checked.canonical, grant.canonical)
                    || detail::contains_path(grant.canonical, checked.canonical))
                    detail::invalid("Write grant overlaps a deny-write carveout", existing_path);
            }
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
}
