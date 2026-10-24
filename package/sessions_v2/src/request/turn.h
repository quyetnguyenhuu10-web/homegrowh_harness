#pragma once

#include <session/session_failure.h>

#include <string>
#include <string_view>
#include <filesystem>
#include <functional>
#include <stop_token>

#include <nlohmann/json.hpp>
#include <session_v2>
#include <request/request.h>

namespace sessions_v2::detail
{
    struct TurnResult
    {
        CompactionResult request;
        nlohmann::json tool_calls = nlohmann::json::array();
        // Exact stateless Responses output, including commentary phase and opaque reasoning.
        nlohmann::json response_output = nlohmann::json::array();
        // Provider-normalized visible assistant text. Used only when a
        // non-tool Request must continue because a user message was queued.
        std::string response_content;
    };

    TurnResult run_turn(
        const std::string& credential_signature,
        const std::string& endpoint,
        const std::string& model_id,
        sessions_v2::TransportProvider selected_provider,
        std::string_view compaction_prompt,
        std::string_view context_prompt,
        const nlohmann::json& session_current,
        const nlohmann::json& tool_definitions,
        bool compact,
        const nlohmann::json& history,
        const std::function<void(const nlohmann::json&)>& on_tools = {},
        const std::function<void(const nlohmann::json&)>& on_messages = {},
        std::stop_token stop = {},
        const nlohmann::json& request_options = nlohmann::json::object(),
        const nlohmann::json& request_protocol = nlohmann::json::object(),
        const std::filesystem::path& workspace_path = {},
        bool image_enabled = false,
        const std::function<void()>& on_provider_response = {});

    CompactionResult compact_turn_history(
        const std::string& credential_signature,
        const std::string& endpoint,
        const std::string& model_id,
        sessions_v2::TransportProvider selected_provider,
        std::string_view compaction_prompt,
        const nlohmann::json& history,
        std::stop_token stop = {},
        const nlohmann::json& request_options = nlohmann::json::object(),
        const nlohmann::json& request_protocol = nlohmann::json::object());

    void emit_session_failure(const SessionFailure& failure) noexcept;
}
