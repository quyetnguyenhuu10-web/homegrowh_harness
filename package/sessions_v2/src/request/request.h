#pragma once

#include <cstdint>
#include <filesystem>
#include <functional>
#include <string>
#include <string_view>

#include <nlohmann/json.hpp>
#include <session_v2>

namespace sessions_v2
{
    struct CompactionResponse
    {
        sessions_v2::RequestUsage usage = {{"state", "unavailable"}};
    };

    struct CompactionResult
    {
        nlohmann::json messages;
        sessions_v2::RequestUsage usage = {{"state", "unavailable"}};
    };

    CompactionResult compact_history(
        const std::string& credential_signature,
        sessions_v2::TransportProvider selected_provider,
        const std::string& endpoint,
        const std::string& model_id,
        std::string_view compaction_prompt,
        const nlohmann::json& history,
        sessions_v2::EventSink summary_sink = {},
        const nlohmann::json& request_options = nlohmann::json::object(),
        const nlohmann::json& request_protocol = nlohmann::json::object());

    CompactionResult request(
        const std::string& credential_signature,
        sessions_v2::TransportProvider selected_provider,
        const std::string& endpoint,
        const std::string& model_id,
        std::string_view compaction_prompt,
        std::string_view context_prompt,
        const nlohmann::json& session_current,
        const nlohmann::json& tool_definitions,
        bool compact,
        const nlohmann::json& history = {},
        sessions_v2::EventSink response_sink = {},
        sessions_v2::EventSink summary_sink = {},
        CompactionResponse* compaction_response = nullptr,
        const std::function<void(const nlohmann::json&)>& on_messages = {},
        const nlohmann::json& request_options = nlohmann::json::object(),
        const nlohmann::json& request_protocol = nlohmann::json::object(),
        const std::filesystem::path& workspace_path = {},
        bool image_enabled = false);
}
