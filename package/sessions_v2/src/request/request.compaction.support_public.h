#pragma once

#include <session_request.contract.h>
#include "wire_request.h"

// This group belongs to request.public.cpp; it owns the compaction and
// model-request sequence, rather than exposing a leaf-level orchestration.

namespace sessions_v2::detail
{
sessions_v2::Result<CompactionResult> compact_history_with_key(
    sessions_v2::TransportProvider selected_provider, WireRequestPort port, const std::string& endpoint,
    const std::string& model_id, std::string_view api_key, std::string_view compaction_prompt,
    const nlohmann::json& history, sessions_v2::EventSink summary_sink,
    const nlohmann::json& request_options = nlohmann::json::object(),
    const nlohmann::json& request_protocol = nlohmann::json::object(), bool image_enabled = false,
    std::string_view loop_id = {}, bool transcript = true,
    const nlohmann::json& tool_definitions = nlohmann::json::array(), std::string_view context_prompt = {},
    const std::filesystem::path& workspace_path = {}, RequestDispatch* dispatch = nullptr);

sessions_v2::Result<CompactionResult>
request_with_key(sessions_v2::TransportProvider selected_provider, WireRequestPort port, const std::string& endpoint,
                 const std::string& model_id, std::string_view api_key, std::string_view compaction_prompt,
                 const nlohmann::json& session_current, const nlohmann::json& tool_definitions,
                 const nlohmann::json& history, sessions_v2::EventSink response_sink, bool compact,
                 sessions_v2::EventSink summary_sink, CompactionResponse* compaction_response,
                 const std::function<void(const nlohmann::json&)>& on_messages = {},
                 std::string_view context_prompt = {},
                 const nlohmann::json& request_options = nlohmann::json::object(),
                 const nlohmann::json& request_protocol = nlohmann::json::object(),
                 const std::filesystem::path& workspace_path = {}, bool image_enabled = false,
                 std::string_view loop_id = {}, bool transcript = true, RequestDispatch* dispatch = nullptr);
} // namespace sessions_v2::detail
