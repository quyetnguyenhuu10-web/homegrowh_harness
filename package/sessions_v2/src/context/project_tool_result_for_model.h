#pragma once

#include <nlohmann/json_fwd.hpp>

namespace sessions_v2::detail
{
    void project_tool_result_for_model(
        nlohmann::json& message, const nlohmann::json& rules);
}
