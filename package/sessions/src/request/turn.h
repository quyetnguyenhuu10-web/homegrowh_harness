#pragma once

#include <session/session_failure.h>

#include <string>
#include <string_view>
#include <functional>
#include <stop_token>

#include <nlohmann/json.hpp>
#include <provider>

namespace sessions::detail
{
    struct TurnResult
    {
        provider::CompactionResult request;
        nlohmann::json tool_calls = nlohmann::json::array();
    };

    TurnResult run_turn(
        const std::string& credential_signature,
        const std::string& endpoint,
        const std::string& model_id,
        provider::Provider selected_provider,
        std::string_view compaction_prompt,
        const nlohmann::json& session_current,
        const nlohmann::json& tool_definitions,
        bool compact,
        const nlohmann::json& history,
        const std::function<void(const nlohmann::json&)>& on_tools = {},
        const std::function<void(const nlohmann::json&)>& on_messages = {},
        std::stop_token stop = {});

    provider::CompactionResult compact_turn_history(
        const std::string& credential_signature,
        const std::string& endpoint,
        const std::string& model_id,
        provider::Provider selected_provider,
        std::string_view compaction_prompt,
        const nlohmann::json& history,
        std::stop_token stop = {});

    void emit_session_failure(const SessionFailure& failure) noexcept;
}
