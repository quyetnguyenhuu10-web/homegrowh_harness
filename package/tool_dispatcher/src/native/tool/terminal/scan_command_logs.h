#pragma once
#include <nlohmann/json.hpp>
#include <filesystem>

namespace tool_dispatcher::native
{
    // Read only command metadata from an owner-selected terminal directory.
    nlohmann::json scan_command_logs(const std::filesystem::path& directory);
}
