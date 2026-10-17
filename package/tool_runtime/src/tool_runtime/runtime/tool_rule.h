#pragma once
#include <filesystem>
#include <optional>
#include <string_view>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail {
    Result<nlohmann::json> load_tool_rule(const std::filesystem::path& path);
    Result<nlohmann::json> extract_tool_call(
        const nlohmann::json& response, const nlohmann::json& rules,
        std::string_view endpoint, const std::optional<std::size_t>& tool_index);
}
