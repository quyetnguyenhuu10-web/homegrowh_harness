#pragma once

#include <nlohmann/json.hpp>
#include <optional>
#include <string>
#include <unordered_set>
#include <vector>
#include "execute_extensions.shared_leaf.h"

namespace sessions_v2::detail
{
struct ExecuteItem
{
    std::string id;
    std::string tool;
    nlohmann::json call;
};
bool execute_has_extensions(const std::vector<ExecuteItem>& calls);
// Pure validation + routing against the trusted native/MCP catalog.
// Only the caller's data subtree becomes the native tool arguments.
std::optional<std::vector<ExecuteItem>> resolve_execute(const nlohmann::json& provider_call,
                                                        const nlohmann::json& groups,
                                                        const nlohmann::json& mcp, std::string& reason);
} // namespace sessions_v2::detail
