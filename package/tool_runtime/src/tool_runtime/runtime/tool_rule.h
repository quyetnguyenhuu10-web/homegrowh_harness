#pragma once

#include "runtime.h"

namespace tool_runtime::detail
{
    // The path is explicit input from stdin, never derived from provider/model.
    Result<nlohmann::json> load_tool_rule(const std::filesystem::path& path);

    // Interpret a completed provider response or an ordered array of decoded
    // stream events, and select EXACTLY one explicitly approved tool index.
    // This operation only constructs a canonical call; it never executes it.
    Result<nlohmann::json> extract_tool_call(
        const nlohmann::json& response,
        const nlohmann::json& rules,
        std::string_view endpoint,
        const std::optional<std::size_t>& tool_index);
}
