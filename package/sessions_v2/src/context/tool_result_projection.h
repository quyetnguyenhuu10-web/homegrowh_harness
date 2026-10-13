#pragma once

#include <nlohmann/json_fwd.hpp>

namespace sessions_v2::detail
{
    // The emitted tool event keeps its full JSON payload. Provider context,
    // including restored DB history, uses the explicitly supplied JSON rules.
    // Payload paths and presentation-field names are never inferred here.
    void project_tool_result_for_model(
        nlohmann::json& message, const nlohmann::json& rules);
    void project_tool_messages_for_model(
        nlohmann::json& messages, const nlohmann::json& rules);
}
