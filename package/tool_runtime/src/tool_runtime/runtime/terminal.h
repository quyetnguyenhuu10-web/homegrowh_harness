#pragma once

#include <filesystem>
#include <string_view>
#include <nlohmann/json.hpp>
#include <tool_runtime/tool_runtime.h>

namespace tool_runtime::detail
{
    // Terminal actions are separate model-facing tools; only the legacy
    // combined Terminal function carries an explicit `action` argument.
    [[nodiscard]] bool is_terminal_tool(std::string_view name);
    [[nodiscard]] Result<nlohmann::json> terminal_arguments(
        std::string_view name, const nlohmann::json& arguments);

    // Prepare a detached launch request. The sandbox action is performed by
    // Session, which alone owns its bound permission capabilities.
    Result<nlohmann::json> prepare_terminal_open(
        const nlohmann::json& arguments,
        const std::filesystem::path& workspace);
}
