#pragma once
#include "runtime_types.shared_leaf.h"
namespace tool_runtime::detail {
    Result<process_plan> dispatch_native(
        const std::string& id, const std::string& name, const nlohmann::json& arguments,
        const std::filesystem::path& workspace, const executable_command& executable);
}
