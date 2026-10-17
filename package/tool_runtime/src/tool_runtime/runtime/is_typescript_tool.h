#pragma once
#include <string_view>
namespace tool_runtime::detail {
    bool is_typescript_tool(std::string_view name);
}
