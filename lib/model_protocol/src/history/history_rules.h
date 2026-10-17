#pragma once

#include <model_protocol>

namespace model_protocol::history::detail
{
    struct RuleFailure
    {
        std::string message;
        nlohmann::json data;
    };
    const nlohmann::json& rules_for_endpoint(
        const nlohmann::json& configuration, std::string_view endpoint);
    void execute_action(const nlohmann::json& action, const nlohmann::json& row,
        const std::string& location, nlohmann::json& output);
}
