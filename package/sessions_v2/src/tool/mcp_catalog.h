#pragma once
#include <session_v2>
#include <string>
namespace sessions_v2::detail {
Result<nlohmann::json> selected_mcp_ids(const nlohmann::json& call);
Result<nlohmann::json> import_mcp_tools(const nlohmann::json& snapshots,
    const nlohmann::json& existing, const nlohmann::json& reserved_definitions);
nlohmann::json mcp_definitions(const nlohmann::json& routes);
nlohmann::json mcp_event_origins(const nlohmann::json& routes);
nlohmann::json mcp_event_origin(const nlohmann::json& routes, const std::string& name);
}
