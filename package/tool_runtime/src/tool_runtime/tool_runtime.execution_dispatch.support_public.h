#pragma once
#include "runtime/runtime_types.shared_leaf.h"

namespace tool_runtime::detail
{
Result<process_plan> dispatch_tool(const nlohmann::json& input, const runtime_requirements& requirements);
}
