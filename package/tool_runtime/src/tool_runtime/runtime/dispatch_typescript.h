#pragma once
#include "runtime_types.shared_leaf.h"
namespace tool_runtime::detail {
    Result<process_plan> dispatch_typescript(
        const std::string& name, const nlohmann::json& normalized,
        const std::filesystem::path& workspace,
        const runtime_requirements& requirements,
        const std::vector<std::string>& files);
}
