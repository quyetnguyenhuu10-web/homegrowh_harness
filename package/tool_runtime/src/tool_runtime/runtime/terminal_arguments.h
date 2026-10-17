#pragma once
#include <string_view>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail {
    bool is_terminal_tool(std::string_view name);
    Result<nlohmann::json> terminal_arguments(std::string_view name, const nlohmann::json& arguments);
}
