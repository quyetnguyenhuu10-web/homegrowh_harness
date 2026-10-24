#pragma once

#include <nlohmann/json.hpp>
#include <string_view>

namespace sessions_v2::detail
{
    // Keep the complete native status as the canonical event/UI result.
    // Only its model-context projection unwraps modelText, just as read
    // unwraps output. Formatting must never replace the raw output field.
    void format_terminal_result_for_model(std::string_view tool, nlohmann::json& value);
}
