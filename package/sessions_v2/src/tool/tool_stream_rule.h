#pragma once

#include <filesystem>
#include <string_view>

#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
    struct ToolStreamRule final
    {
        std::string endpoint;
        nlohmann::json stream;
    };

    // Resolve provider and endpoint solely from the URL and declarative JSON
    // routing rules. Unsupported URLs fail; no provider enum fallback.
    ToolStreamRule load_tool_stream_rule(
        std::string_view endpoint_url,
        const std::filesystem::path& rule_directory);

    // Selectors use strings for object fields and unsigned integers for array
    // indexes. Absence returns null; malformed rule syntax fails explicitly.
    nlohmann::json rule_select(
        const nlohmann::json& input, const nlohmann::json& path);

    bool rule_matches(
        const nlohmann::json& input, const nlohmann::json& predicate);
}
