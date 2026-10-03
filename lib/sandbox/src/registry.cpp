#include <registry.h>

#include "error_schema.h"
#include "filesystem_access.h"

namespace sandbox
{
    registry_result registry(
        const std::vector<registry_request>& requests,
        registry_mode mode)
    {
        try
        {
            if (mode != registry_mode::refresh && mode != registry_mode::reconcile)
                detail::throw_error(detail::make_error("registry", "invalid_argument",
                    "unknown filesystem registration mode",
                    {{"mode", static_cast<unsigned int>(mode)}}));
            return detail::filesystem::apply_permissions(requests, mode);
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

    release_result release_all(const std::vector<std::filesystem::path>& paths)
    {
        release_result result;
        for (const auto& path : paths)
        {
            auto current = release(path);
            for (auto& error : current.path_errors)
                result.path_errors.push_back(std::move(error));
            if (current.final_error)
            {
                if (!result.final_error)
                    result.final_error = std::move(current.final_error);
                else
                    result.final_error->causes.push_back(std::move(*current.final_error));
            }
        }
        return result;
    }
}

