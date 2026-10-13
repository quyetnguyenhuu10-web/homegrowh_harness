#pragma once

#include <nlohmann/json.hpp>
#include <string_view>

namespace sessions_v2::detail
{
    // Session-owned canonical assembly; V2 protocol rules encode the wire body.
    void append_messages(nlohmann::json& destination, const nlohmann::json& source);
    // Data-driven V2 request envelope and canonical history conversion.
    nlohmann::json build_protocol_request(
        const nlohmann::json& protocol,
        const std::string& model_id,
        const nlohmann::json& transcript,
        const nlohmann::json& tools,
        std::string_view context_prompt,
        const nlohmann::json& request_options);
    void reset_current_messages(nlohmann::json& current);
    void append_tool_call(nlohmann::json& current, nlohmann::json&& tool_call);
    void append_tool_result(nlohmann::json& current, nlohmann::json&& tool_result);
}
