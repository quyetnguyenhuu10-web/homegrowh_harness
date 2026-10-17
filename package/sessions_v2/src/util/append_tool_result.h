#pragma once

#include <nlohmann/json_fwd.hpp>

namespace sessions_v2::detail
{
    void append_tool_result(nlohmann::json& current, nlohmann::json&& tool_result);
}
