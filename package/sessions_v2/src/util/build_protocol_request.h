#pragma once

#include <nlohmann/json.hpp>
#include <filesystem>
#include <string>
#include <string_view>

namespace sessions_v2::detail
{
    // Fail fast if an outgoing provider request/compaction history contains
    // function calls without corresponding tool outputs. Orphan tool outputs
    // are preserved so the owner can inspect/reconcile stored history.
    void require_complete_tool_results(const nlohmann::json& messages);
    nlohmann::json build_protocol_request(
        const nlohmann::json& protocol,
        const std::string& model_id,
        const nlohmann::json& transcript,
        const nlohmann::json& tools,
        std::string_view context_prompt,
        const nlohmann::json& request_options,
        const std::filesystem::path& workspace_path = {},
        bool image_enabled = false);
}
