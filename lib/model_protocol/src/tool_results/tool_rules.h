#pragma once

#include <model_protocol>

namespace model_protocol::tool_results::detail
{
    struct RuleFailure
    {
        Error error;
    };
    void validate_rules(const nlohmann::json& configuration);
    Result<std::string> project_validated(
        const nlohmann::json& configuration, std::string_view content);
}
