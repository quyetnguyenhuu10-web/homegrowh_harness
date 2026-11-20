#pragma once
#include "runtime/runtime_types.shared_leaf.h"

namespace tool_runtime::detail
{
Result<normalized_result> normalize_tool(const nlohmann::json& input, const process_result_view& result);
}
