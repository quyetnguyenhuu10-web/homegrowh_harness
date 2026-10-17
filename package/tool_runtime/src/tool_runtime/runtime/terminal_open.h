#pragma once
#include <filesystem>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail {
    Result<nlohmann::json> prepare_terminal_open(
        const nlohmann::json& arguments, const std::filesystem::path& workspace);
}
