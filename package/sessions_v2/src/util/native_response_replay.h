#pragma once
#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
    // For a Responses tool loop preserve original opaque provider output while
    // ensuring every executed canonical call survives partial SSE transcripts.
    nlohmann::json native_response_replay(const nlohmann::json& output,
        const nlohmann::json& approved_messages);
}
