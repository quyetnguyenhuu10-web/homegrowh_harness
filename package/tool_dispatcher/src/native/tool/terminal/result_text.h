#pragma once

#include <nlohmann/json.hpp>
#include <string_view>

namespace tool_dispatcher::native
{
// Model-only ANSI cleanup. Never modify the raw terminal event or DB
// content: this belongs to model-facing result formatting, not the
// independent incremental log parser.
std::string strip_terminal_ansi(std::string_view text);

// Keep the complete native status as the canonical event/UI result.
// Only its model-context projection unwraps modelText, just as read
// unwraps output. Formatting must never replace the raw output field.
void format_terminal_result_for_model(std::string_view tool, nlohmann::json& value);
} // namespace tool_dispatcher::native
