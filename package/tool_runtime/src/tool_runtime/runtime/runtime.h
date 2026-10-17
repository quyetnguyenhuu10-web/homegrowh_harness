#pragma once
#include "runtime_types.shared_leaf.h"

namespace tool_runtime::detail
{
    Result<runtime_requirements> load_runtime_requirements(
        const std::filesystem::path& settings_path);
    Result<process_plan> dispatch_tool(
        const nlohmann::json& input,
        const runtime_requirements& requirements);
    Result<normalized_result> normalize_tool(
        const nlohmann::json& input,
        const process_result_view& result);

    execution_result execute_tool(
        const nlohmann::json& input,
        const std::filesystem::path& settings_path,
        const nlohmann::json& tool_definitions);
    execution_result execute_error(const nlohmann::json& input, Error&& error);
}
