#pragma once

// Request execution and Session streaming exchange a value snapshot, not
// Request's provider operation. No Public implementation is imported here.
#include <session_v2>
#include <nlohmann/json.hpp>
#include <string>

namespace sessions_v2::detail
{
struct TurnResult
{
    struct RequestValues
    {
        nlohmann::json messages;
        sessions_v2::RequestUsage usage = {{"state", "unavailable"}};
    } request;
    nlohmann::json tool_calls = nlohmann::json::array();
    nlohmann::json response_output = nlohmann::json::array();
    std::string response_content;
};
} // namespace sessions_v2::detail
