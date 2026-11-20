#pragma once

#include <nlohmann/json_fwd.hpp>
#include <model_protocol>

namespace sessions_v2::detail
{
    // The Session Public owner injects its canonical text projector; this
    // declaration belongs to the one context projection operation.
    using ToolResultProjector = model_protocol::Result<std::string> (*)(
        const nlohmann::json&, std::string_view);
    bool is_projectable_tool_result(const nlohmann::json& message);
    // The emitted tool event keeps its full JSON payload. Provider context,
    // including restored DB history, uses the explicitly supplied JSON rules.
    // Payload paths and presentation-field names are never inferred here.
    void project_tool_result_for_model(
        nlohmann::json& message, const nlohmann::json& rules, ToolResultProjector project);
    void project_tool_messages_for_model(
        nlohmann::json& messages, const nlohmann::json& rules);
}
