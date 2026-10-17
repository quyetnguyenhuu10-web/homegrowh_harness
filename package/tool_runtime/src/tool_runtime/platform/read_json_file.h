#pragma once
#include <filesystem>
#include <string>
#include <string_view>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail
{
    Result<nlohmann::json> read_json_file(const std::filesystem::path& path, std::string_view operation);
}
