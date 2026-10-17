#pragma once
#include <string>
#include <nlohmann/json.hpp>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail {
    struct ToolCall {
        std::string id;
        std::string name;
        nlohmann::json arguments;
        nlohmann::json normalized;
    };
    Result<ToolCall> parse_tool_call(const nlohmann::json& source);
}
