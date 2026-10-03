#pragma once

#include <session>

#include <nlohmann/json.hpp>

namespace sessions_runtime
{
    sessions::SessionConfig parse_session_config(
        nlohmann::json&& input);
    sessions::SessionRuntimeConfig parse_runtime_config(nlohmann::json&& input);
}
