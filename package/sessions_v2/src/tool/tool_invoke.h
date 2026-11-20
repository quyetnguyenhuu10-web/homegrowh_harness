#pragma once
#include <nlohmann/json.hpp>
#include <optional>
#include <set>
#include <string>

namespace sessions_v2::detail
{
// ToolInvoke is a stable provider-facing envelope. Only the original
// data subtree becomes the target tool's arguments. Tool schemas and
// permission policies remain owned by the trusted Session catalog.
std::optional<nlohmann::json> resolve_tool_invoke(const nlohmann::json& call, const nlohmann::json& groups,
                                                  const std::set<std::string>& enabled,
                                                  const nlohmann::json& mcp, std::string& reason);
std::string effective_tool_name(const nlohmann::json& call);
} // namespace sessions_v2::detail
