#include <sandbox>

#include "../error/error_schema.h"

#include <algorithm>

#if defined(_WIN32)
#include "../windows/process/detached.h"
#elif defined(__linux__)
#include "../linux/process/detached.h"
#endif

namespace sandbox
{
    Result<detached_process_info> launch_detached(const detached_process_request& request)
    {
        if (request.runtime_config.error())
            return Result<detached_process_info>::failure(Error(*request.runtime_config.error()));
        if (request.config.error())
            return Result<detached_process_info>::failure(Error(*request.config.error()));
        if (request.network != network_access::none && request.network != network_access::internet_client)
            return Result<detached_process_info>::failure(detail::make_error(
                "launch_detached", "invalid_argument", "sandbox network policy is invalid",
                {{"requested_access", static_cast<std::uint32_t>(request.network)}}));
        if (request.executable.empty() || request.working_directory.empty())
            return Result<detached_process_info>::failure(detail::make_error(
                "launch_detached", "invalid_argument", "executable and working_directory are required"));
        for (const auto* path : {&request.executable, &request.working_directory})
        {
            const auto& native = path->native();
            if (std::find(native.begin(), native.end(), std::filesystem::path::value_type{}) != native.end())
                return Result<detached_process_info>::failure(detail::make_error(
                    "launch_detached", "invalid_argument", "process path contains NUL"));
        }
        for (const auto& argument : request.arguments)
        {
            if (argument.find('\0') != std::string::npos)
                return Result<detached_process_info>::failure(detail::make_error(
                    "launch_detached", "invalid_argument", "process argument contains NUL"));
        }
#if defined(_WIN32)
        return detail::process::windows::launch_detached(request);
#elif defined(__linux__)
        return detail::process::linux::launch_detached(request);
#endif
    }
}
