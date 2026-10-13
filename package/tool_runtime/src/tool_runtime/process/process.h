#pragma once

#include <filesystem>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

#include <tool_runtime/tool_runtime.h>

namespace tool_runtime::detail::process
{
    struct result
    {
        bool started = false;
        bool timed_out = false;
        bool stdout_truncated = false;
        bool stderr_truncated = false;
        std::int64_t exit_code = -1;
        std::optional<Error> error;
        std::string stdout_text;
        std::string stderr_text;
    };

    result run(
        const std::filesystem::path& executable,
        const std::vector<std::string>& arguments,
        const std::filesystem::path& working_directory,
        const std::string& stdin_data,
        std::chrono::milliseconds timeout = std::chrono::milliseconds::zero(),
        std::size_t max_output_bytes = 0);

    result run_platform(
        const std::filesystem::path& executable,
        const std::vector<std::string>& arguments,
        const std::filesystem::path& working_directory,
        const std::string& stdin_data,
        std::chrono::milliseconds timeout,
        std::size_t max_output_bytes);
}
