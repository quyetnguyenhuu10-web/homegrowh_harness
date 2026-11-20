#pragma once
#include <session_v2>
#include <nlohmann/json.hpp>
#include <set>
#include <string>

namespace sessions_v2::detail
{
inline bool advertised_tool(const nlohmann::json& definitions, const std::string& name)
{
    if (!definitions.is_array())
        return false;
    for (const auto& definition : definitions)
        if (definition.is_object() && definition.contains("function") &&
            definition.at("function").is_object() &&
            definition.at("function").value("name", std::string()) == name)
            return true;
    return false;
}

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
Result<GroupChange> prepare_group_change(const nlohmann::json& call, const nlohmann::json& base,
                                         const nlohmann::json& groups, const std::set<std::string>& enabled);

nlohmann::json active_group_definitions(const nlohmann::json& base, const nlohmann::json& groups,
                                        const std::set<std::string>& enabled);
// Provider definitions are fixed; registered native groups are dispatched
// through Execute without changing the provider-visible schema.
nlohmann::json provider_group_definitions(const nlohmann::json& base, const nlohmann::json& groups);

void validate_tool_groups(const nlohmann::json& base, const nlohmann::json& groups);
} // namespace sessions_v2::detail
