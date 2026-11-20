#pragma once

#include <cstdint>
#include <string_view>
#include <nlohmann/json_fwd.hpp>

namespace sessions_v2::detail
{
    // Independent leaf builds a model-facing request fragment without
    // invoking another capability's Public estimation operation.
    nlohmann::json build_fixed_context(const nlohmann::json& tool_definitions,
        std::string_view context_prompt);
    std::uint64_t fixed_context_estimate(const nlohmann::json& tool_definitions,
        std::string_view context_prompt);
}
