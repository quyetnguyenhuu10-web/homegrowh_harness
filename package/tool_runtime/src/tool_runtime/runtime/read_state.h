#pragma once
#include <string>
#include <vector>
#include <optional>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail {
    std::vector<std::string> read_files(const std::string& workspace_key);
    std::optional<Error> merge_read_files(const std::string& workspace_key, const nlohmann::json& files);
}
