#include "filesystem.h"
#include "filesystem_operations.h"
#include "identity.h"
#include "acl_lock.h"

namespace sandbox::detail::filesystem::windows
{
    registry_result apply_permissions(const std::vector<registry_request>& requests, registry_mode mode)
    {
        registry_result result;
        result.permissions.reserve(requests.size());
        for (const auto& request : requests)
        {
            try { apply_one(request, mode, result); }
            catch (...) { result.path_errors.push_back({request.path,
                sandbox::detail::capture_exception("filesystem", std::current_exception())}); }
            if (result.final_error) break;
        }
        return result;
    }

    release_result release_permissions(const std::filesystem::path& path)
    {
        release_result result;
        try
        {
            for (const auto access : {permission::read_only, permission::read_write})
            {
                release_one(path, access, result);
                if (result.final_error) break;
            }
        }
        catch (...) { result.path_errors.push_back({path,
            sandbox::detail::capture_exception("filesystem", std::current_exception())}); }
        return result;
    }
}


