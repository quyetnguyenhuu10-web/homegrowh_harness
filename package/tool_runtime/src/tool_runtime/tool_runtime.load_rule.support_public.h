#pragma once

#include <filesystem>
#include <tool_runtime/tool_runtime.h>

namespace tool_runtime::detail
{
Result<nlohmann::json> load_tool_rule(const std::filesystem::path& path);
}
