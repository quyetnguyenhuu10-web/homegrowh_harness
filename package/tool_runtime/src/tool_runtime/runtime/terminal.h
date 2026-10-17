#pragma once
// Compatibility declarations only: use specific operation headers in implementations.
#include <filesystem>
#include <string_view>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail {
    bool is_terminal_tool(std::string_view name);
    Result<nlohmann::json> terminal_arguments(
        std::string_view name, const nlohmann::json& arguments);
    Result<nlohmann::json> prepare_terminal_open(
        const nlohmann::json& arguments, const std::filesystem::path& workspace);
}
