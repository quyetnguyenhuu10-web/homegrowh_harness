#pragma once

#include <cstdint>
#include <string_view>

#include <nlohmann/json_fwd.hpp>
#include <session_v2>

namespace sessions_v2::detail
{
    std::uint64_t checked_add(
        std::uint64_t left,
        std::uint64_t right);

    std::uint64_t fixed_context_estimate(
        const nlohmann::json& tool_definitions,
        std::string_view context_prompt);

    std::uint64_t exact_context_usage(
        const sessions_v2::RequestUsage& usage);

    bool should_compact(
        std::uint64_t usage_checkpoint,
        std::uint64_t current_estimate,
        std::uint64_t compact_threshold);
}
