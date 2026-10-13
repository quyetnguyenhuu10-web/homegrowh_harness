#pragma once

#include <cstdint>
#include <optional>

#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
    // Produces a snapshot-only OpenAI-compatible tool call.
    //
    // The returned call is never used for execution. It is projected only
    // after function.name matches a configured tool definition, and its
    // arguments are materialized against that definition so the emitted
    // snapshot always has syntactically valid JSON with the expected shape.
    std::optional<nlohmann::json> parse_tool_snapshot(
        const nlohmann::json& streamed_call,
        const nlohmann::json& tool_definitions,
        std::uint64_t tool_index);
}
