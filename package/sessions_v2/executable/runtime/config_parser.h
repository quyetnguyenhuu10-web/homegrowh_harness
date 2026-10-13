#pragma once

#include <session_v2>

#include <nlohmann/json.hpp>

namespace sessions_v2_runtime
{
    sessions_v2::SessionConfig parse_session_config(
        nlohmann::json&& input);
}
