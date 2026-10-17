#pragma once
#include <session_v2>
#include <nlohmann/json.hpp>
#include <set>
#include <string>

namespace sessions_v2::detail
{
    struct GroupChange
    {
        nlohmann::json definitions;
        std::set<std::string> enabled;
        std::string group;
        std::string status;
        bool changed = false;
    };

    // Independent preparation: no state changes, filesystem reads or tool execution.
    // Source schemas must be supplied by trusted Session config, not model input.
    Result<GroupChange> prepare_group_change(
        const nlohmann::json& call, const nlohmann::json& base,
        const nlohmann::json& groups, const std::set<std::string>& enabled);

    nlohmann::json active_group_definitions(
        const nlohmann::json& base, const nlohmann::json& groups,
        const std::set<std::string>& enabled);

    void validate_tool_groups(const nlohmann::json& base, const nlohmann::json& groups);
}
