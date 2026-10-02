#include <registry.h>

#include "error_schema.h"
#include "filesystem_access.h"

namespace sandbox
{
    registry_result registry(
        const std::vector<registry_request>& requests,
        bool refresh)
    {
        try
        {
            std::vector<registry_request> directories;
            registry_result rejected;
            directories.reserve(requests.size());
            for (const registry_request& request : requests)
            {
                std::error_code code;
                const auto status = std::filesystem::symlink_status(request.path, code);
                if (code)
                {
                    rejected.path_errors.push_back({request.path, detail::make_system_error(
                        "std::filesystem::symlink_status", code, request.path)});
                }
                else if (!std::filesystem::is_directory(status) && !std::filesystem::is_symlink(status))
                {
                    rejected.path_errors.push_back({request.path, detail::make_error(
                        "registry", "unsupported_path",
                        "sandbox filesystem permissions require a directory",
                        {{"path", detail::error_path_text(request.path)},
                         {"reason", "not_directory"}})});
                }
                else
                {
                    // The backend retains original filesystem failures and
                    // existing link validation for all other path types.
                    directories.push_back(request);
                }
            }
            registry_result result = refresh
                ? detail::filesystem::refresh_permissions(directories)
                : detail::filesystem::reuse_permissions(directories);
            for (registry_path_error& error : rejected.path_errors)
                result.path_errors.push_back(std::move(error));
            return result;
        }
        catch (...)
        {
            registry_result result;
            result.final_error = detail::capture_exception(
                "registry", std::current_exception());
            return result;
        }
    }

    release_result release(const std::filesystem::path& path)
    {
        try
        {
            return detail::filesystem::release_permissions(path);
        }
        catch (...)
        {
            release_result result;
            result.final_error = detail::capture_exception(
                "release", std::current_exception(),
                {{"path", detail::error_path_text(path)}});
            return result;
        }
    }

    release_result release_all()
    {
        try
        {
            return detail::filesystem::release_all_permissions();
        }
        catch (...)
        {
            release_result result;
            result.final_error = detail::capture_exception(
                "release_all", std::current_exception());
            return result;
        }
    }
}
