#pragma once
#include <filesystem>
#include <chrono>
#include <cstddef>
#include <string>
#include <vector>
#include "process_types.shared_leaf.h"
namespace tool_runtime::detail::process {
    result run(const std::filesystem::path& executable,
        const std::vector<std::string>& arguments,
        const std::filesystem::path& working_directory,
        const std::string& stdin_data,
        std::chrono::milliseconds timeout = std::chrono::milliseconds::zero(),
        std::size_t max_output_bytes = 0);
}
