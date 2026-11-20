#pragma once
#include "../process_types.shared_leaf.h"
#include <filesystem>
#include <chrono>
#include <string>
#include <vector>
namespace tool_runtime::detail::process
{
result run_platform_windows(const std::filesystem::path& executable,
                            const std::vector<std::string>& arguments,
                            const std::filesystem::path& working_directory, const std::string& stdin_data,
                            std::chrono::milliseconds timeout, std::size_t max_output_bytes);
}
