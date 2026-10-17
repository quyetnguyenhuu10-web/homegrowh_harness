#include <sandbox>

#include "../error/error_schema.h"

#include <algorithm>

#if defined(_WIN32)
#include "windows/process/process.h"
#elif defined(__linux__)
#include "linux/process/process.h"
#else
#error "Unsupported operating system"
#endif

namespace sandbox
{
    Result<void> process(process_request& request)
    {
        for (const auto& argument : request.arguments)
            if (argument.find('\0') != std::string::npos)
                return Result<void>::failure(detail::make_error(
                    "run_process", "invalid_argument",
                    "Process argument contains NUL"));
        if (request.stop_token.stop_requested())
            return Result<void>::failure(detail::make_error("run_process", "cancelled", "Process was cancelled before startup"));
        if (request.runtime_config.error())
            return Result<void>::failure(Error(*request.runtime_config.error()));
        if (request.config.error())
            return Result<void>::failure(Error(*request.config.error()));
        if (request.network != network_access::none
            && request.network != network_access::internet_client)
        {
            return Result<void>::failure(detail::make_error(
                "run_process",
                "invalid_argument",
                "sandbox network policy is invalid",
                {{"requested_access", static_cast<std::uint32_t>(request.network)}}));
        }
#if defined(_WIN32)
        request.results = detail::process::windows::run(request);
#elif defined(__linux__)
        request.results = detail::process::linux::run(request);
#endif

        const auto& state = request.results.state;
        std::vector<Error> errors;
        if (state.final_error)
            errors.push_back(*state.final_error);
        if (state.os_error_before_termination)
            errors.push_back(*state.os_error_before_termination);
        if (state.timed_out)
        {
            return Result<void>::failure(detail::make_error(
                "run_process", "timeout", "Sandbox process exceeded its timeout",
                {{"timeout_ms", request.timeout.count()}}, std::move(errors)));
        }
        if (state.cancelled)
            return Result<void>::failure(detail::make_error(
                "run_process", "cancelled", "Sandbox process was cancelled", nullptr, std::move(errors)));
        if (errors.empty())
            return Result<void>::success();
        if (errors.size() == 1)
            return Result<void>::failure(std::move(errors.front()));
        return Result<void>::failure(detail::make_error(
            "run_process", "dependency_error", "Sandbox process encountered multiple errors",
            nullptr, std::move(errors)));
    }
}
